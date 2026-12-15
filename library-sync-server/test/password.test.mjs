import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { configuration, createLibraryServer } from '../server.mjs';
import { hashLibraryPassword, parsePasswordHash, verifyLibraryPassword, createLibraryAuthorization } from '../password-auth.mjs';

// These synthetic values are test fixtures, not credentials for any service.
const PASSWORD = ' paper-theatre-test-password ';
const GITHUB = 'mock-github-credential-with-no-remote-access';
const LEGACY = 'old-upload-key-for-compatibility-tests-00000000';
const HASH = await hashLibraryPassword(PASSWORD);
const ORIGIN = 'https://paper.example';
const config = extra => configuration({ GITHUB_TOKEN: GITHUB, LIBRARY_UPLOAD_KEY: LEGACY,
  LIBRARY_PASSWORD_HASH: HASH, ALLOWED_ORIGINS: ORIGIN, PORT: '0', ...extra });
const request = token => ({ headers: { ...(token ? { authorization: `Bearer ${token}` } : {}) } });

async function serve(t, options = {}) {
  let remoteCalls = 0;
  const c = options.config || config();
  const server = createLibraryServer(c, { ...options,
    fetchImpl: async () => {
      remoteCalls += 1;
      return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}/api/library/`;
  return { base, server, get remoteCalls() { return remoteCalls; } };
}

function login(base, password = PASSWORD, additional = {}) {
  return fetch(`${base}session`, { method: 'POST',
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...additional },
    body: JSON.stringify({ password }) });
}

test('passwords use independent salts and exact UTF-8 values without trimming', async () => {
  const second = await hashLibraryPassword(PASSWORD);
  assert.notEqual(HASH, second);
  assert.match(HASH, /^scrypt-v1\$32768\$8\$3\$[a-f0-9]{32}\$[a-f0-9]{64}$/);
  assert.equal(parsePasswordHash(HASH).digest.length, 32);
  assert.equal(await verifyLibraryPassword(PASSWORD, HASH), true);
  assert.equal(await verifyLibraryPassword(PASSWORD.trim(), HASH), false);
  assert.equal(await verifyLibraryPassword('a-different-test-password', HASH), false);
  assert.equal(await verifyLibraryPassword('x'.repeat(129), HASH), false);
  for (const value of ['', 'short', ' '.repeat(12), 'x'.repeat(129), '\ud800'.repeat(12)]) {
    await assert.rejects(() => hashLibraryPassword(value), /12–128/);
  }
});

test('invalid stored hashes fail startup instead of falling back to a legacy key', () => {
  assert.throws(() => config({ LIBRARY_PASSWORD_HASH: 'not-a-hash' }), /LIBRARY_PASSWORD_HASH/);
  assert.throws(() => config({ LIBRARY_PASSWORD_HASH: HASH.replace('$32768$', '$1$') }), /LIBRARY_PASSWORD_HASH/);
  assert.throws(() => config({ LIBRARY_SESSION_HOURS: '0' }), /LIBRARY_SESSION_HOURS/);
  assert.throws(() => config({ LIBRARY_SESSION_HOURS: '25' }), /LIBRARY_SESSION_HOURS/);
  assert.equal(config({ LIBRARY_UPLOAD_KEY: '' }).enabled, true);
  assert.equal(config({ GITHUB_TOKEN: '' }).enabled, false);
  const legacy = config({ LIBRARY_PASSWORD_HASH: '' });
  assert.equal(createLibraryAuthorization(legacy).authentication, 'bearer');
  assert.equal(createLibraryAuthorization(legacy).authorized(request(LEGACY)), true);
});

test('password status advertises its mode without leaking credentials or calling GitHub', async t => {
  const running = await serve(t, { config: config({ LIBRARY_UPLOAD_KEY: '' }) });
  const response = await fetch(`${running.base}status`, { headers: { Origin: ORIGIN } });
  const text = await response.text(), value = JSON.parse(text);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(value.authentication, 'password');
  assert.equal(value.sessionTtlHours, 4);
  assert.equal(value.configured, true);
  for (const secret of [PASSWORD, HASH, GITHUB, LEGACY]) assert(!text.includes(secret));
  assert.equal(running.remoteCalls, 0);
});

test('unauthorized writes, raw passwords and old upload keys never reach GitHub', async t => {
  const running = await serve(t);
  for (const token of [null, PASSWORD, LEGACY, 'x'.repeat(43)]) {
    const response = await fetch(`${running.base}books`, { method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/epub+zip',
        ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: 'not-read-without-a-session' });
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error.code, 'AUTH_REQUIRED');
  }
  assert.equal(running.remoteCalls, 0);
});

test('wrong passwords fail on the server without returning a session or credential', async t => {
  const running = await serve(t);
  const response = await login(running.base, 'wrong-password-for-test');
  const text = await response.text(), value = JSON.parse(text);
  assert.equal(response.status, 401);
  assert.equal(value.error.code, 'INVALID_PASSWORD');
  assert.equal(value.token, undefined);
  assert(!text.includes(HASH)); assert(!text.includes(GITHUB)); assert(!text.includes(PASSWORD));
  assert.equal(running.remoteCalls, 0);
});

test('valid passwords receive time-limited opaque sessions that logout really revokes', async t => {
  let clock = Date.now();
  const running = await serve(t, { now: () => clock });
  const response = await login(running.base);
  const session = await response.json();
  assert.equal(response.status, 201);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(session.token, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(session.token, PASSWORD);
  assert.notEqual(session.token, LEGACY);
  assert.equal(session.authenticated, true);
  assert.equal(session.expiresAt, clock + 4 * 60 * 60 * 1000);
  assert.equal(running.remoteCalls, 0, 'Password validation must not impersonate a GitHub write check.');
  const headers = { Origin: ORIGIN, Authorization: `Bearer ${session.token}` };
  assert.equal((await fetch(`${running.base}books`, { headers })).status, 200);
  assert.equal(running.remoteCalls, 1);
  const revoked = await fetch(`${running.base}session`, { method: 'DELETE', headers });
  assert.equal(revoked.status, 200);
  assert.deepEqual(await revoked.json(), { authenticated: false });
  assert.equal((await fetch(`${running.base}books`, { headers })).status, 401);
  assert.equal(running.remoteCalls, 1);
  const another = await (await login(running.base)).json();
  clock = another.expiresAt;
  assert.equal((await fetch(`${running.base}books`, { headers: { Origin: ORIGIN, Authorization: `Bearer ${another.token}` } })).status, 401);
  assert.equal(running.remoteCalls, 1);
});

test('five failed attempts block more guesses even with spoofed forwarding headers', async t => {
  let clock = Date.now();
  const running = await serve(t, { now: () => clock, passwordVerifier: async password => password === PASSWORD });
  for (let index = 0; index < 5; index++) {
    const response = await login(running.base, 'wrong-password', { 'X-Forwarded-For': `192.0.2.${index}` });
    assert.equal(response.status, 401);
  }
  const denied = await login(running.base, PASSWORD, { 'X-Forwarded-For': '192.0.2.200' });
  assert.equal(denied.status, 429);
  assert.equal(denied.headers.get('retry-after'), '900');
  assert.equal((await denied.json()).error.code, 'LOGIN_RATE_LIMIT');
  clock += 15 * 60 * 1000 + 1;
  assert.equal((await login(running.base)).status, 201);
  assert.equal(running.remoteCalls, 0);
});

test('global guess budget also limits rotating peers', async () => {
  let clock = Date.now();
  const auth = createLibraryAuthorization(config(), { now: () => clock, verify: async () => false });
  for (let index = 0; index < 20; index++) {
    await assert.rejects(() => auth.login('wrong-password', `peer-${index}`), error => error.code === 'INVALID_PASSWORD');
  }
  await assert.rejects(() => auth.login(PASSWORD, 'new-peer'), error => error.code === 'LOGIN_RATE_LIMIT' && error.retryAfterSeconds === 60);
  clock += 60001;
  await assert.rejects(() => auth.login('wrong-password', 'new-peer'), error => error.code === 'INVALID_PASSWORD');
});

test('expensive verification concurrency is bounded and slots are released after failure', async () => {
  const pending = [];
  const auth = createLibraryAuthorization(config(), { verify: () => new Promise(resolve => pending.push(resolve)) });
  const a = auth.login('wrong-password', 'peer-a');
  const b = auth.login('wrong-password', 'peer-b');
  const aRejected = assert.rejects(a, error => error.code === 'INVALID_PASSWORD');
  const bRejected = assert.rejects(b, error => error.code === 'INVALID_PASSWORD');
  await assert.rejects(() => auth.login(PASSWORD, 'peer-c'), error => error.code === 'LOGIN_BUSY');
  assert.equal(pending.length, 2);
  pending.shift()(false); pending.shift()(false);
  await Promise.all([aRejected, bRejected]);
  const c = auth.login(PASSWORD, 'peer-c');
  pending.shift()(true);
  assert.equal((await c).authenticated, true);
});

test('session storage is bounded and expired sessions are reclaimed', async () => {
  let clock = Date.now();
  const auth = createLibraryAuthorization(config({ LIBRARY_SESSION_HOURS: '24' }), { now: () => clock, verify: async () => true });
  for (let index = 0; index < 128; index++) {
    clock += 60001;
    const session = await auth.login(PASSWORD, 'owner');
    assert.equal(auth.authorized(request(session.token)), true);
  }
  clock += 60001;
  await assert.rejects(() => auth.login(PASSWORD, 'owner'), error => error.code === 'LOGIN_RATE_LIMIT');
  clock += 24 * 60 * 60 * 1000 + 1;
  assert.equal((await auth.login(PASSWORD, 'owner')).authenticated, true);
});

test('malformed and oversized login bodies fail before expensive work or GitHub calls', async t => {
  let verifications = 0;
  const running = await serve(t, { passwordVerifier: async () => { verifications += 1; return false; } });
  const cases = [
    { mime: 'text/plain', body: 'password', status: 415, code: 'LOGIN_CONTENT_TYPE' },
    { mime: 'application/json', body: '{', status: 400, code: 'INVALID_LOGIN' },
    { mime: 'application/json', body: 'null', status: 400, code: 'INVALID_LOGIN' },
    { mime: 'application/json', body: '[]', status: 400, code: 'INVALID_LOGIN' },
    { mime: 'application/json', body: '{"password":42}', status: 400, code: 'INVALID_LOGIN' },
    { mime: 'application/json', body: JSON.stringify({ password: 'x'.repeat(2048) }), status: 413, code: 'LOGIN_TOO_LARGE' },
  ];
  for (const entry of cases) {
    const response = await fetch(`${running.base}session`, { method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': entry.mime }, body: entry.body });
    assert.equal(response.status, entry.status);
    assert.equal((await response.json()).error.code, entry.code);
  }
  assert.equal(verifications, 0);
  assert.equal(running.remoteCalls, 0);
});

test('chunked login requests cannot bypass the byte limit', async t => {
  const running = await serve(t);
  const result = await new Promise((resolve, reject) => {
    const outgoing = http.request(`${running.base}session`, { method: 'POST',
      headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }));
      response.on('error', reject);
    });
    outgoing.on('error', reject);
    outgoing.write('{"password":"');
    outgoing.write('x'.repeat(1100));
    outgoing.end('x'.repeat(1100) + '"}');
  });
  assert.equal(result.status, 413);
  assert.equal(result.body.error.code, 'LOGIN_TOO_LARGE');
  assert.equal(running.remoteCalls, 0);
  assert.equal((await fetch(`${running.base}status`)).status, 200, 'A rejected body must not crash the service.');
});

test('password sessions retain explicit origin checks including logout preflight', async t => {
  const running = await serve(t);
  assert.equal((await login(running.base, PASSWORD, { Origin: 'https://foreign.example' })).status, 403);
  const options = await fetch(`${running.base}session`, { method: 'OPTIONS', headers: {
    Origin: ORIGIN, 'Access-Control-Request-Method': 'DELETE', 'Access-Control-Request-Headers': 'authorization' } });
  assert.equal(options.status, 204);
  assert(options.headers.get('access-control-allow-methods').includes('DELETE'));
  assert.equal(options.headers.get('access-control-allow-origin'), ORIGIN);
  assert.equal(running.remoteCalls, 0);
});

test('a password hash without GitHub configuration cannot open a session', async t => {
  const running = await serve(t, { config: config({ GITHUB_TOKEN: '' }) });
  const status = await (await fetch(`${running.base}status`)).json();
  assert.equal(status.configured, false);
  assert.equal(status.authentication, 'password');
  const response = await login(running.base);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'NOT_CONFIGURED');
  assert.equal(running.remoteCalls, 0);
});
