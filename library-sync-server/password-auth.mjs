import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { LibraryError } from './errors.mjs';

const derive = promisify(scrypt);
// OWASP's 32 MiB scrypt profile. Keep parameters fixed so an invalid stored
// value cannot request unbounded CPU or memory during a login attempt.
const SCRYPT_OPTIONS = Object.freeze({ N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
const HASH_PREFIX = 'scrypt-v1$32768$8$3$';
const HASH_PATTERN = /^scrypt-v1\$32768\$8\$3\$([a-f0-9]{32})\$([a-f0-9]{64})$/;
const SESSION_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const peerWindowMs = 15 * 60 * 1000;
const globalWindowMs = 60 * 1000;
const maximumSessions = 128;
const maximumPeers = 2048;
const digestToken = value => createHash('sha256').update(value).digest('hex');

function supportedPassword(value) {
  return typeof value === 'string' && Array.from(value).length <= 128
    && Buffer.byteLength(value, 'utf8') <= 512 && !/[\uD800-\uDFFF]/u.test(value);
}

export async function hashLibraryPassword(password) {
  if (!supportedPassword(password) || Array.from(password).length < 12 || !password.trim()) {
    throw new Error('入藏密码请使用 12–128 个字符，且不能全部为空白。');
  }
  const salt = randomBytes(16);
  const digest = await derive(password, salt, 32, SCRYPT_OPTIONS);
  return `${HASH_PREFIX}${salt.toString('hex')}$${digest.toString('hex')}`;
}

export function parsePasswordHash(value) {
  const match = typeof value === 'string' && HASH_PATTERN.exec(value);
  if (!match) throw new Error('LIBRARY_PASSWORD_HASH 格式无效，请用本地密码设置脚本重新生成。');
  return { salt: Buffer.from(match[1], 'hex'), digest: Buffer.from(match[2], 'hex') };
}

export async function verifyLibraryPassword(password, value) {
  const { salt, digest } = parsePasswordHash(value);
  if (!supportedPassword(password) || !password.length) return false;
  const actual = await derive(password, salt, digest.length, SCRYPT_OPTIONS);
  return timingSafeEqual(actual, digest);
}

function retryError(code, message, seconds) {
  const error = new LibraryError(429, code, message, true);
  error.retryAfterSeconds = Math.max(1, Math.ceil(seconds));
  return error;
}

function bearer(request) {
  const header = request.headers.authorization;
  return typeof header === 'string' && header.startsWith('Bearer ') ? header.slice(7) : '';
}

/** One process owns its sessions and login limits. Restarting revokes sessions.
 *  Tests may inject a clock/verifier; requests cannot choose either dependency.
 *  Deliberately use the socket peer, never an untrusted X-Forwarded-For header.
 */
export function createLibraryAuthorization(config, { now = Date.now, verify = verifyLibraryPassword } = {}) {
  const passwordMode = Boolean(config.passwordHash);
  if (passwordMode) parsePasswordHash(config.passwordHash);
  const sessions = new Map();
  const peers = new Map();
  let global = { attempts: 0, resetAt: 0 };
  let inFlight = 0;

  function prune(timestamp) {
    for (const [key, expiresAt] of sessions) if (expiresAt <= timestamp) sessions.delete(key);
    for (const [key, limit] of peers) if (limit.resetAt <= timestamp) peers.delete(key);
    if (global.resetAt <= timestamp) global = { attempts: 0, resetAt: timestamp + globalWindowMs };
  }

  function reserve(peer, timestamp) {
    prune(timestamp);
    const current = peers.get(peer);
    if (global.attempts >= 20) {
      throw retryError('LOGIN_RATE_LIMIT', '密码尝试次数较多，请稍后再试。', (global.resetAt - timestamp) / 1000);
    }
    if (current?.attempts >= 5) {
      throw retryError('LOGIN_RATE_LIMIT', '密码尝试次数较多，请稍后再试。', (current.resetAt - timestamp) / 1000);
    }
    if (!current && peers.size >= maximumPeers) {
      throw retryError('LOGIN_RATE_LIMIT', '登录暂时繁忙，请稍后再试。', peerWindowMs / 1000);
    }
    if (inFlight >= 2) throw retryError('LOGIN_BUSY', '正在核对其他登录，请稍后再试。', 1);
    const limit = current || { attempts: 0, resetAt: timestamp + peerWindowMs };
    limit.attempts += 1;
    peers.set(peer, limit);
    global.attempts += 1;
    inFlight += 1;
  }

  return {
    authentication: passwordMode ? 'password' : 'bearer',
    async login(password, peer = 'unknown') {
      if (!config.enabled) throw new LibraryError(503, 'NOT_CONFIGURED', '书库服务尚未配置完整。');
      if (!passwordMode) throw new LibraryError(400, 'PASSWORD_NOT_CONFIGURED', '此服务尚未启用入藏密码。');
      reserve(peer, now());
      try {
        if (!supportedPassword(password) || !password.length || !(await verify(password, config.passwordHash))) {
          throw new LibraryError(401, 'INVALID_PASSWORD', '入藏密码不正确，请重新输入。');
        }
        const timestamp = now();
        prune(timestamp);
        peers.delete(peer);
        if (sessions.size >= maximumSessions) {
          const nearest = Math.min(...sessions.values());
          throw retryError('LOGIN_RATE_LIMIT', '登录会话较多，请退出闲置页面后再试。', (nearest - timestamp) / 1000);
        }
        const token = randomBytes(32).toString('base64url');
        const expiresAt = timestamp + config.sessionHours * 60 * 60 * 1000;
        sessions.set(digestToken(token), expiresAt);
        return { authenticated: true, token, expiresAt };
      } finally {
        inFlight -= 1;
      }
    },
    authorized(request) {
      if (!config.enabled) return false;
      const token = bearer(request);
      if (!token) return false;
      if (passwordMode) {
        if (!SESSION_PATTERN.test(token)) return false;
        prune(now());
        return sessions.has(digestToken(token));
      }
      // Legacy deployments stay usable until a password hash is configured.
      // Once passwordMode is true this key is never consulted.
      return timingSafeEqual(Buffer.from(digestToken(token), 'hex'), Buffer.from(digestToken(config.uploadKey), 'hex'));
    },
    revoke(request) {
      if (!passwordMode) return false;
      const token = bearer(request);
      return SESSION_PATTERN.test(token) && sessions.delete(digestToken(token));
    },
  };
}
