import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { resolve, sep, extname } from 'node:path';
import { realpath, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { GitHubLibrary } from './github-repository.mjs';
import { LibraryError } from './errors.mjs';
import { createLibraryAuthorization, parsePasswordHash } from './password-auth.mjs';

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff',
  '.epub': 'application/epub+zip', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };

export function configuration(env = process.env) {
  const booksPath = (env.GITHUB_BOOKS_PATH || 'data/books').replace(/^\/+|\/+$/g, '');
  const config = {
    owner: env.GITHUB_OWNER || 'StellaWQL', repo: env.GITHUB_REPO || 'recipes-widget',
    branch: env.GITHUB_BRANCH || 'practice', booksPath,
    githubToken: env.GITHUB_TOKEN || '', uploadKey: env.LIBRARY_UPLOAD_KEY || '',
    passwordHash: String(env.LIBRARY_PASSWORD_HASH || '').trim(),
    sessionHours: Number(env.LIBRARY_SESSION_HOURS || 4),
    host: env.HOST || '127.0.0.1', port: Number(env.PORT || 8787),
    maxBytes: Number(env.MAX_BYTES || 25 * 1024 * 1024),
    staticRoot: env.STATIC_ROOT ? resolve(env.STATIC_ROOT) : null,
    allowedOrigins: new Set(),
  };
  if (!/^[a-z\d][a-z\d-]*$/i.test(config.owner) || !/^[a-z\d_.-]+$/i.test(config.repo)
      || !config.branch || /[\s\x00-\x1f?#[\]~^:*\\]|\.\./.test(config.branch)
      || !booksPath || booksPath.split('/').some(part => !part || part === '.' || part === '..' || /[\\\x00-\x1f]/.test(part))) {
    throw new Error('书库服务配置的仓库、分支或目录格式不正确。');
  }
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535
      || !Number.isInteger(config.maxBytes) || config.maxBytes < 1024 || config.maxBytes > 100 * 1024 * 1024) {
    throw new Error('PORT 或 MAX_BYTES 配置不正确。');
  }
  if (!Number.isInteger(config.sessionHours) || config.sessionHours < 1 || config.sessionHours > 24) {
    throw new Error('LIBRARY_SESSION_HOURS 必须是 1–24 之间的整数。');
  }
  if (config.passwordHash) parsePasswordHash(config.passwordHash);
  for (const item of String(env.ALLOWED_ORIGINS || '').split(',').map(item => item.trim()).filter(Boolean)) {
    let url;
    try { url = new URL(item); } catch { throw new Error('ALLOWED_ORIGINS 必须使用完整的网站来源地址。'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.origin !== item) {
      throw new Error('ALLOWED_ORIGINS 只接受明确的网站来源，不接受通配符或带路径的地址。');
    }
    config.allowedOrigins.add(item);
  }
  // The browser receives a short-lived session after password verification.
  // An existing upload key remains a fallback only until a password is set.
  const legacyKeyValid = config.uploadKey.length >= 32
    && !/^(?:gh[pousr]_|github_pat_)/.test(config.uploadKey) && config.uploadKey !== config.githubToken;
  config.enabled = !!config.githubToken && (!!config.passwordHash || legacyKeyValid);
  return config;
}

function sendJson(response, code, data) {
  const body = JSON.stringify(data);
  response.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  response.end(body);
}

async function receiveUpload(request, limit) {
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw new LibraryError(413, 'TOO_LARGE', '这本书超过同步服务允许的大小。');
  let length = 0; const chunks = [];
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) throw new LibraryError(413, 'TOO_LARGE', '这本书超过同步服务允许的大小。');
    chunks.push(chunk);
  }
  if (!length) throw new LibraryError(400, 'EMPTY_FILE', '这本书是空的，请重新选择。');
  return Buffer.concat(chunks, length);
}

async function receiveLogin(request) {
  if ((request.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new LibraryError(415, 'LOGIN_CONTENT_TYPE', '请使用密码登录表单。');
  }
  const limit = 2048;
  const tooLarge = () => new LibraryError(413, 'LOGIN_TOO_LARGE', '登录请求内容过长。');
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) throw tooLarge();
  const body = await new Promise((resolveBody, rejectBody) => {
    let length = 0, settled = false;
    const chunks = [];
    const timer = setTimeout(() => finish(new LibraryError(408, 'LOGIN_TIMEOUT', '登录请求超时，请重新输入。', true)), 10000);
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.off('data', onData); request.off('end', onEnd);
      request.off('error', onError); request.off('aborted', onAborted);
      if (error) {
        // The error response may close the connection while unread bytes remain.
        request.once('error', () => {});
        request.resume(); rejectBody(error);
      }
      else resolveBody(value);
    };
    const onData = chunk => {
      length += chunk.length;
      if (length > limit) finish(tooLarge());
      else chunks.push(chunk);
    };
    const onEnd = () => finish(null, Buffer.concat(chunks).toString('utf8'));
    const onError = () => finish(new LibraryError(400, 'INVALID_LOGIN', '登录请求未能完成。'));
    const onAborted = onError;
    request.on('data', onData); request.on('end', onEnd);
    request.on('error', onError); request.on('aborted', onAborted);
  });
  let value;
  try { value = JSON.parse(body); } catch { throw new LibraryError(400, 'INVALID_LOGIN', '登录请求格式不正确。'); }
  if (!value || Array.isArray(value) || typeof value.password !== 'string') {
    throw new LibraryError(400, 'INVALID_LOGIN', '请输入入藏密码。');
  }
  return value.password;
}

async function staticFile(request, response, url, root) {
  if (!root || !['GET', 'HEAD'].includes(request.method)) return false;
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch { return false; }
  const parts = pathname.split(/[\\/]/).filter(Boolean);
  if (parts.some(part => part.startsWith('.') || part === 'library-sync-server')) return false;
  let actualRoot, candidate;
  try {
    actualRoot = await realpath(root);
    candidate = await realpath(resolve(actualRoot, `.${pathname.endsWith('/') ? `${pathname}index.html` : pathname}`));
  } catch { return false; }
  if (!candidate.startsWith(`${actualRoot}${sep}`)) return false;
  const info = await stat(candidate);
  if (!info.isFile()) return false;
  response.writeHead(200, { 'Content-Type': MIME[extname(candidate).toLowerCase()] || 'application/octet-stream',
    'Content-Length': info.size, 'Cache-Control': 'no-cache' });
  if (request.method === 'HEAD') response.end();
  else await pipeline(createReadStream(candidate), response);
  return true;
}

export function createLibraryServer(config, { fetchImpl = fetch, now = Date.now, passwordVerifier } = {}) {
  const library = new GitHubLibrary(config, { fetchImpl });
  const auth = createLibraryAuthorization(config, { now, ...(passwordVerifier ? { verify: passwordVerifier } : {}) });
  let receiving = 0;
  const server = http.createServer({ maxHeaderSize: 16384, requestTimeout: 60000 }, async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Vary', 'Origin');
    try {
      const url = new URL(request.url || '/', 'http://library.invalid');
      const origin = request.headers.origin;
      if (origin) {
        if (!config.allowedOrigins.has(origin)) throw new LibraryError(403, 'ORIGIN_NOT_ALLOWED', '这个网页尚未被同步服务允许连接。');
        response.setHeader('Access-Control-Allow-Origin', origin);
        response.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
        response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Book-Filename');
        response.setHeader('Access-Control-Expose-Headers', 'Retry-After');
        response.setHeader('Access-Control-Max-Age', '600');
      }
      if (request.method === 'OPTIONS' && url.pathname.startsWith('/api/library/')) {
        response.writeHead(204); response.end(); return;
      }
      if (request.method === 'GET' && ['/api/library/status', '/health/status'].includes(url.pathname)) {
        sendJson(response, 200, { enabled: config.enabled, configured: config.enabled,
          maxBytes: config.maxBytes, authentication: auth.authentication,
          ...(auth.authentication === 'password' ? { sessionTtlHours: config.sessionHours } : {}),
          message: config.enabled ? '书库同步服务已配置。' : '书库同步服务尚未配置完整，当前没有远程上传。' });
        return;
      }
      if (url.pathname.startsWith('/api/library/')) {
        if (!config.enabled) throw new LibraryError(503, 'NOT_CONFIGURED', '书库同步服务尚未配置完整，这本书还没有写入远程仓库。');
        if (request.method === 'POST' && url.pathname === '/api/library/session') {
          const password = await receiveLogin(request);
          sendJson(response, 201, await auth.login(password, request.socket.remoteAddress || 'unknown'));
          return;
        }
        if (!auth.authorized(request)) throw new LibraryError(401, 'AUTH_REQUIRED', auth.authentication === 'password'
          ? '请先输入入藏密码，或重新登录已过期的会话。' : '请先连接你的书库同步服务。');
        if (request.method === 'DELETE' && url.pathname === '/api/library/session') {
          if (auth.authentication !== 'password') throw new LibraryError(400, 'PASSWORD_NOT_CONFIGURED', '此服务尚未启用入藏密码。');
          auth.revoke(request);
          sendJson(response, 200, { authenticated: false });
          return;
        }
        if (request.method === 'GET' && url.pathname === '/api/library/books') {
          sendJson(response, 200, { books: await library.books() }); return;
        }
        const match = /^\/api\/library\/books\/([a-f0-9]{64})\/content$/.exec(url.pathname);
        if (request.method === 'GET' && match) {
          const { response: upstream, filename } = await library.content(match[1]);
          response.writeHead(200, { 'Content-Type': 'application/epub+zip', 'Cache-Control': 'private, no-store',
            'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}` });
          if (upstream.body) await pipeline(upstream.body, response);
          else response.end();
          return;
        }
        if (request.method === 'POST' && url.pathname === '/api/library/books') {
          if ((request.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/epub+zip') {
            throw new LibraryError(415, 'CONTENT_TYPE', '请发送标准化后的 EPUB 文件。');
          }
          if (receiving >= 4) throw new LibraryError(429, 'UPLOAD_BUSY', '书库正在接收其他文件，请稍后重试。', true);
          let filename;
          try { filename = decodeURIComponent(request.headers['x-book-filename'] || ''); }
          catch { throw new LibraryError(400, 'INVALID_FILENAME', '书籍文件名无法读取。'); }
          receiving += 1;
          try {
            const bytes = await receiveUpload(request, config.maxBytes);
            const receipt = await library.upload(bytes, filename);
            sendJson(response, receipt.alreadyPresent ? 200 : 201, receipt);
          } finally { receiving -= 1; }
          return;
        }
        throw new LibraryError(404, 'NOT_FOUND', '没有这个书库接口。');
      }
      if (await staticFile(request, response, url, config.staticRoot)) return;
      throw new LibraryError(404, 'NOT_FOUND', '没有这个页面。');
    } catch (error) {
      if (response.headersSent) { response.destroy(); return; }
      const known = error instanceof LibraryError;
      if (known && Number.isInteger(error.retryAfterSeconds)) response.setHeader('Retry-After', String(error.retryAfterSeconds));
      if (known && ['LOGIN_TOO_LARGE', 'LOGIN_TIMEOUT'].includes(error.code)) response.setHeader('Connection', 'close');
      sendJson(response, known ? error.status : 500, { error: {
        code: known ? error.code : 'INTERNAL_ERROR',
        message: known ? error.message : '同步服务暂时无法完成请求，请稍后重试。',
        retryable: known ? error.retryable : true,
        ...(known && Number.isInteger(error.retryAfterSeconds) ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
      } });
    }
  });
  server.keepAliveTimeout = 5000;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const config = configuration();
    const server = createLibraryServer(config);
    server.listen(config.port, config.host, () => {
      console.log(`Library sync listening on ${config.host}:${server.address().port}`);
      console.log(config.enabled ? 'Repository sync configured; remote writes require authenticated requests.' : 'Repository sync not configured; uploads remain disabled.');
    });
    server.on('error', () => { console.error('Library sync could not start. Check the bind address and port.'); process.exitCode = 1; });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
