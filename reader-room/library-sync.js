/** Password login and authenticated repository storage. GitHub credentials stay on the server. */
export class LibrarySyncError extends Error {
  constructor(message, code = 'SYNC_UNAVAILABLE', retryable = false) {
    super(message); this.name = 'LibrarySyncError'; this.code = code; this.retryable = retryable;
  }
}

export function createRepositoryLibrary({ endpoint, fetch: requestFetch = globalThis.fetch.bind(globalThis),
  storage, signal, timeout = 45000 } = {}) {
  if (storage === undefined) {
    try { storage = globalThis.sessionStorage; } catch { storage = null; }
  }
  const base = new URL(endpoint || '../api/library/', import.meta.url);
  if (!base.pathname.endsWith('/')) base.pathname += '/';
  base.search = ''; base.hash = '';
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))) {
    throw new LibrarySyncError('书库同步地址需要使用 HTTPS。', 'INVALID_ENDPOINT');
  }
  const legacyKey = `raven.library.auth:${base.origin}${base.pathname}`;
  const sessionKey = `raven.library.session:${base.origin}${base.pathname}`;
  let accessKey = '', accessKind = '', expiresAt = 0, verified = false;
  let capability = { configured: false, enabled: false };
  let probed = false;
  const validSession = value => value && typeof value.token === 'string'
    && /^[A-Za-z0-9_-]{43}$/.test(value.token)
    && Number.isFinite(value.expiresAt) && value.expiresAt > Date.now()
    && value.expiresAt <= Date.now() + 24 * 60 * 60 * 1000 + 60000;

  function forget() {
    accessKey = ''; accessKind = ''; expiresAt = 0; verified = false;
    try { storage?.removeItem(sessionKey); storage?.removeItem(legacyKey); } catch {}
  }
  function remember(value, kind, until = 0) {
    forget(); accessKey = value; accessKind = kind; expiresAt = until;
    try {
      if (kind === 'password') storage?.setItem(sessionKey, JSON.stringify({ token: value, expiresAt: until }));
      else if (kind === 'bearer') storage?.setItem(legacyKey, value);
    } catch { /* A session can work in memory when browser storage is unavailable. */ }
  }
  try {
    let session = null;
    try { session = JSON.parse(storage?.getItem(sessionKey) || 'null'); } catch {}
    if (validSession(session)) {
      accessKey = session.token; accessKind = 'password'; expiresAt = session.expiresAt;
      storage?.removeItem(legacyKey);
    } else {
      storage?.removeItem(sessionKey);
      accessKey = storage?.getItem(legacyKey) || '';
      if (accessKey) accessKind = 'bearer';
    }
  } catch { /* Browser storage is optional. */ }
  function hasCredentials() {
    if (accessKind === 'password' && expiresAt <= Date.now()) forget();
    return !!accessKey;
  }
  async function request(path, { auth = true, bytes = false, deadline = timeout, ...options } = {}) {
    if (auth && !hasCredentials()) throw new LibrarySyncError('请先输入入藏密码。', 'AUTH_REQUIRED');
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const timer = setTimeout(abort, deadline);
    try {
      const response = await requestFetch(new URL(path, base).href, {
        ...options, credentials: 'omit', cache: 'no-store', redirect: 'error', signal: controller.signal,
        headers: { Accept: bytes ? 'application/epub+zip' : 'application/json',
          ...(auth ? { Authorization: `Bearer ${accessKey}` } : {}), ...options.headers },
      });
      if (!response.ok) {
        let body;
        try { body = await response.json(); } catch {}
        const code = body?.error?.code || (response.status === 401 ? 'AUTH_REQUIRED' : response.status === 404 ? 'API_NOT_FOUND' : 'SYNC_UNAVAILABLE');
        if (auth && code === 'AUTH_REQUIRED') forget();
        const message = body?.error?.message || (code === 'API_NOT_FOUND'
          ? '没有找到书库服务，书已保留在本机。'
          : code === 'NOT_CONFIGURED' ? '书库服务尚未配置完整，书已保留在本机。'
            : '书库暂时无法同步，书已保留在本机。');
        throw new LibrarySyncError(message, code, body?.error?.retryable ?? response.status >= 500);
      }
      if (bytes) return await response.blob();
      try { return await response.json(); }
      catch { throw new LibrarySyncError('书库地址返回了网页，尚未接到上传服务。', 'SERVICE_NOT_JSON'); }
    } catch (error) {
      if (error instanceof LibrarySyncError) throw error;
      if (signal?.aborted) throw error;
      const timedOut = controller.signal.aborted;
      throw new LibrarySyncError(timedOut ? '连接书库超时，书已保留在本机。' : '未能连上书库，书已保留在本机，稍后可以继续入藏。',
        timedOut ? 'NETWORK_TIMEOUT' : 'NETWORK_ERROR', true);
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }
  function entry(book) {
    if (!book || !/^[a-f0-9]{64}$/i.test(book.id || '') || !/\.epub$/i.test(book.filename || '') || !/^[a-f0-9]{40,64}$/i.test(book.sha || '')) {
      throw new LibrarySyncError('书库返回的藏书信息不完整。', 'INVALID_RESPONSE');
    }
    return { key: `repo:${book.id}`, repositoryId: book.id, kind: 'repository',
      filename: String(book.filename), title: String(book.title || book.filename.replace(/\.epub$/i, '')),
      author: String(book.author || ''), size: Number(book.size) || 0, sha: book.sha,
      contentUrl: new URL(`books/${encodeURIComponent(book.id)}/content`, base).href };
  }
  async function listBooks() {
    const result = await request('books');
    if (!Array.isArray(result.books)) throw new LibrarySyncError('书库返回的书目无法读取。', 'INVALID_RESPONSE');
    const books = result.books.map(entry); verified = true; return books;
  }
  async function probe() {
    probed = true;
    try {
      const value = await request('status', { auth: false, deadline: 6000 });
      if (!value || typeof value.configured !== 'boolean' || typeof value.enabled !== 'boolean'
          || !['password', 'bearer'].includes(value.authentication)) {
        throw new LibrarySyncError('书库服务返回的状态无法识别，请检查服务版本。', 'INVALID_SERVICE_RESPONSE');
      }
      capability = value;
      if (accessKey && accessKind !== capability.authentication) forget();
    } catch (error) {
      capability = { enabled: false, configured: false, message: error.message, code: error.code };
    }
    return { ...capability };
  }
  return {
    get authenticated() { return hasCredentials() && verified; },
    get hasCredentials() { return hasCredentials(); },
    get configured() { return capability.configured === true && capability.enabled === true; },
    get authentication() { return capability.authentication || 'password'; },
    get maxBytes() { return capability.maxBytes || 25 * 1024 * 1024; },
    probe,
    async connect(value) {
      const raw = String(value ?? '');
      if (/^(?:gh[pousr]_|github_pat_)/i.test(raw.trim())) {
        throw new LibrarySyncError('这里填写入藏密码，请不要填写 GitHub 令牌。', 'WRONG_CREDENTIAL_TYPE');
      }
      if (!raw) throw new LibrarySyncError('请填写入藏密码。', 'AUTH_REQUIRED');
      if (!probed || !this.configured) await probe();
      if (!this.configured) throw new LibrarySyncError(capability.message || '书库服务尚未配置完整，书已保留在本机。', capability.code || 'NOT_CONFIGURED');
      const previous = { token: accessKey, kind: accessKind, expiresAt, verified };
      try {
        if (capability.authentication === 'password') {
          const result = await request('session', { auth: false, method: 'POST',
            headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: raw }) });
          if (result?.authenticated !== true || !validSession(result)) {
            throw new LibrarySyncError('尚未收到有效的登录确认，请重新输入密码。', 'INVALID_LOGIN_RESPONSE');
          }
          remember(result.token, 'password', result.expiresAt);
        } else {
          // Compatibility only with an explicitly advertised legacy bearer service.
          const candidate = raw.trim();
          if (!candidate) throw new LibrarySyncError('请填写书库钥印。', 'AUTH_REQUIRED');
          remember(candidate, 'bearer');
        }
        return await listBooks();
      } catch (error) {
        forget();
        if (error.code !== 'AUTH_REQUIRED' && previous.token && (previous.kind !== 'password' || previous.expiresAt > Date.now())) {
          remember(previous.token, previous.kind, previous.expiresAt); verified = previous.verified;
        }
        throw error;
      }
    },
    async disconnect() {
      try {
        if (hasCredentials() && accessKind === 'password') await request('session', { method: 'DELETE' });
      } catch { /* Local sign-out must still complete when the service is offline. */ }
      finally { forget(); }
    },
    listBooks,
    async upload(blob, filename) {
      if (!(blob instanceof Blob)) throw new LibrarySyncError('本机的书籍文件暂时无法读取。', 'LOCAL_FILE_MISSING');
      if (blob.size > (capability.maxBytes || 25 * 1024 * 1024)) throw new LibrarySyncError('这本书超过当前书库服务的单册大小上限。', 'TOO_LARGE');
      const result = await request('books', { method: 'POST', body: blob,
        headers: { 'Content-Type': 'application/epub+zip', 'X-Book-Filename': encodeURIComponent(filename || blob.name || '新书.epub') } });
      const book = entry(result.book);
      const actualCommit = /^[a-f0-9]{40,64}$/i.test(result.commit?.sha || '');
      const verifiedExisting = result.alreadyPresent === true && result.commit === null;
      if (result.synced !== true || (!actualCommit && !verifiedExisting)) {
        throw new LibrarySyncError('尚未收到仓库保存成功的回执，这本书仍会保留在待同步中。', 'UNCONFIRMED_WRITE', true);
      }
      return { book, commitSha: actualCommit ? result.commit.sha : null, alreadyPresent: verifiedExisting };
    },
    async content(id) {
      if (!/^[a-f0-9]{64}$/i.test(id || '')) throw new LibrarySyncError('藏书编号无效。', 'INVALID_BOOK');
      return await request(`books/${encodeURIComponent(id)}/content`, { bytes: true });
    },
  };
}
