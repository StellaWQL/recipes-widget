import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const code = await readFile(new URL('../../reader-room/library-sync.js', import.meta.url), 'utf8');
const { createRepositoryLibrary } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
const endpoint = 'https://books.example/api/library/';
const token = 'S'.repeat(43);
const password = '  一册书的 入藏密码 2026!  ';
const id = 'a'.repeat(64);
const sha = 'b'.repeat(40);
const book = { id, sha, filename: '新书--123.epub', title: '新书' };
const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
});
const statusBody = { enabled: true, configured: true, authentication: 'password', maxBytes: 26214400 };
const responseBody = () => ({ authenticated: true, token, expiresAt: Date.now() + 14400000 });

function fixture({ status = statusBody, login, books, upload, logout, memory = new Map() } = {}) {
  const calls = [];
  const writes = [];
  const storage = {
    getItem: key => memory.get(key) ?? null,
    setItem: (key, value) => { writes.push([key, value]); memory.set(key, value); },
    removeItem: key => memory.delete(key),
  };
  const request = async (url, options) => {
    calls.push({ url, ...options });
    const path = new URL(url).pathname;
    if (path.endsWith('/status')) return typeof status === 'function' ? status() : json(status);
    if (path.endsWith('/session') && options.method === 'POST') {
      return login ? login(options) : json(responseBody(), 201);
    }
    if (path.endsWith('/session') && options.method === 'DELETE') {
      return logout ? logout(options) : json({ authenticated: false });
    }
    if (path.endsWith('/books') && options.method === 'POST') {
      return upload ? upload(options) : json({ synced: true, book, alreadyPresent: false, commit: { sha: 'c'.repeat(40) } }, 201);
    }
    if (path.endsWith('/books')) return books ? books(options) : json({ books: [book] });
    if (path.endsWith('/content')) return new Response(new Blob(['PK-fixture']));
    throw new Error('Unexpected fixture request ' + path);
  };
  const api = createRepositoryLibrary({ endpoint, storage, fetch: request });
  return { api, calls, memory, writes, storage, request };
}

function sessions(calls) {
  return calls.filter(call => call.url.endsWith('/session') && call.method === 'POST');
}

function assertNoPasswordPersisted(writes, candidate = password) {
  for (const [key, value] of writes) {
    assert(!key.includes(candidate), 'The password must not be part of a storage key.');
    assert(!value.includes(candidate), 'The password must not be persisted.');
    try {
      const decoded = JSON.parse(value);
      assert.notEqual(decoded.password, candidate);
      assert(!Object.hasOwn(decoded, 'password'), 'Session storage must not have a password field.');
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
}

test('unknown mode is probed and the password goes only to POST session', async () => {
  const { api, calls, writes } = fixture();
  const received = await api.connect(password);
  assert.equal(received[0].key, 'repo:' + id);
  assert.equal(calls[0].url, endpoint + 'status');
  assert.equal(calls[0].headers.Authorization, undefined);
  const login = sessions(calls);
  assert.equal(login.length, 1);
  assert.equal(login[0].headers.Authorization, undefined);
  assert.equal(login[0].headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(login[0].body), { password });
  assert.equal(new URL(login[0].url).search, '');
  const catalogue = calls.find(call => call.url.endsWith('/books'));
  assert.equal(catalogue.headers.Authorization, 'Bearer ' + token);
  assert(calls.every(call => call.redirect === 'error'));
  assert(calls.every(call => !String(call.headers.Authorization).includes(password)));
  assertNoPasswordPersisted(writes);
  assert.equal(api.authenticated, true);
});

test('leading and trailing spaces in an ordinary password are preserved', async () => {
  let submitted;
  const { api } = fixture({ login: options => {
    submitted = JSON.parse(options.body).password;
    return json(responseBody(), 201);
  } });
  await api.connect(password);
  assert.equal(submitted, password);
});

test('only the returned token and expiry are stored as a temporary session', async () => {
  const { api, memory, writes } = fixture();
  await api.connect(password);
  const saved = memory.get('raven.library.session:' + endpoint);
  assert.equal(typeof saved, 'string');
  const session = JSON.parse(saved);
  assert.equal(session.token, token);
  assert(Number.isFinite(session.expiresAt) && session.expiresAt > Date.now());
  assert.deepEqual(Object.keys(session).sort(), ['expiresAt', 'token']);
  assert.equal(memory.has('raven.library.auth:' + endpoint), false);
  assertNoPasswordPersisted(writes);
});

test('an invalid password never reads the catalogue, writes a book, or creates a session', async () => {
  const { api, calls, memory, writes } = fixture({
    login: () => json({ error: { code: 'INVALID_PASSWORD', message: '入藏密码不正确。' } }, 401),
  });
  await assert.rejects(() => api.connect(password), error => error.code === 'INVALID_PASSWORD');
  assert.equal(api.authenticated, false);
  assert.equal(api.hasCredentials, false);
  assert(!calls.some(call => call.url.endsWith('/books')));
  assert.equal(memory.size, 0);
  assertNoPasswordPersisted(writes);
});

test('rate limited login is surfaced without automatically retrying the password', async () => {
  const { api, calls, memory } = fixture({
    login: () => json({ error: { code: 'LOGIN_RATE_LIMIT', message: '请稍后再试。', retryable: true } }, 429),
  });
  await assert.rejects(() => api.connect(password), error => error.code === 'LOGIN_RATE_LIMIT');
  assert.equal(sessions(calls).length, 1);
  assert.equal(api.authenticated, false);
  assert.equal(memory.size, 0);
});

test('an explicitly unconfigured service receives no password or bearer', async () => {
  const { api, calls, memory } = fixture({ status: { ...statusBody, enabled: false, configured: false } });
  await assert.rejects(() => api.connect(password));
  assert.equal(sessions(calls).length, 0);
  assert(!calls.some(call => call.headers.Authorization));
  assert(!calls.some(call => typeof call.body === 'string' && call.body.includes(password)));
  assert.equal(memory.size, 0);
});

test('a static 404 does not cause a fallback that sends the password as a legacy key', async () => {
  const { api, calls, memory } = fixture({
    status: () => new Response('<!doctype html>File not found', { status: 404, headers: { 'Content-Type': 'text/html' } }),
  });
  await assert.rejects(() => api.connect(password));
  assert(calls.every(call => call.url.endsWith('/status')));
  assert(calls.every(call => !call.headers.Authorization && !call.body));
  assert.equal(memory.size, 0);
});

test('an unknown authentication mode fails closed before credentials are transmitted', async () => {
  const { api, calls, memory } = fixture({ status: { ...statusBody, authentication: 'unexpected-mode' } });
  await assert.rejects(() => api.connect(password));
  assert.equal(sessions(calls).length, 0);
  assert(calls.every(call => !call.headers.Authorization && !call.body));
  assert.equal(memory.size, 0);
});

test('malformed or expired login receipts never grant an authenticated session', async () => {
  const cases = [
    { authenticated: true, expiresAt: Date.now() + 60000 },
    { authenticated: false, token, expiresAt: Date.now() + 60000 },
    { authenticated: true, token: 'github_pat_not_a_session', expiresAt: Date.now() + 60000 },
    { authenticated: true, token, expiresAt: Date.now() - 1000 },
    { authenticated: true, token, expiresAt: 'tomorrow' },
  ];
  for (const receipt of cases) {
    const { api, calls, memory } = fixture({ login: () => json(receipt, 201) });
    await assert.rejects(() => api.connect(password));
    assert.equal(api.authenticated, false);
    assert.equal(api.hasCredentials, false);
    assert(!calls.some(call => call.url.endsWith('/books')));
    assert.equal(memory.size, 0);
  }
});

test('expired or revoked server sessions are cleared on an authenticated 401', async () => {
  const { api, calls, memory } = fixture({
    upload: () => json({ error: { code: 'AUTH_REQUIRED', message: '请重新输入入藏密码。' } }, 401),
  });
  await api.connect(password);
  await assert.rejects(() => api.upload(new Blob(['PK-fixture']), '新书.epub'), error => error.code === 'AUTH_REQUIRED');
  assert.equal(api.authenticated, false);
  assert.equal(api.hasCredentials, false);
  assert.equal(memory.size, 0);
  const before = calls.length;
  await assert.rejects(() => api.upload(new Blob(['PK-fixture']), '新书.epub'), error => error.code === 'AUTH_REQUIRED');
  assert.equal(calls.length, before, 'An invalidated session must not be sent again.');
});

test('a valid remembered token is reverified without storing or requesting the password again', async () => {
  const first = fixture();
  await first.api.connect(password);
  const memory = new Map(first.memory);
  const second = fixture({ memory });
  assert.equal(second.api.authenticated, false);
  await second.api.probe();
  assert.equal(second.api.hasCredentials, true);
  await second.api.listBooks();
  assert.equal(second.api.authenticated, true);
  assert.equal(sessions(second.calls).length, 0);
  const catalogue = second.calls.find(call => call.url.endsWith('/books'));
  assert.equal(catalogue.headers.Authorization, 'Bearer ' + token);
  assertNoPasswordPersisted(second.writes);
});

test('expired browser session storage cannot authorize a request', async () => {
  const memory = new Map([['raven.library.session:' + endpoint, JSON.stringify({ token, expiresAt: Date.now() - 1000 })]]);
  const { api, calls } = fixture({ memory });
  await api.probe();
  assert.equal(api.hasCredentials, false);
  assert.equal(api.authenticated, false);
  await assert.rejects(() => api.listBooks(), error => error.code === 'AUTH_REQUIRED');
  assert(!calls.some(call => call.url.endsWith('/books')));
  assert.equal(memory.has('raven.library.session:' + endpoint), false);
});

test('an authorized upload uses the session token and requires a genuine commit receipt', async () => {
  const { api, calls } = fixture();
  await api.connect(password);
  const file = new Blob(['PK-fixture']);
  const receipt = await api.upload(file, '新 书.epub');
  assert.equal(receipt.commitSha, 'c'.repeat(40));
  const sent = calls.find(call => call.url.endsWith('/books') && call.method === 'POST');
  assert.equal(sent.headers.Authorization, 'Bearer ' + token);
  assert.equal(sent.headers['Content-Type'], 'application/epub+zip');
  assert.equal(sent.headers['X-Book-Filename'], encodeURIComponent('新 书.epub'));
  assert.equal(sent.body, file);
});

test('disconnect revokes the remote session and clears browser session storage', async () => {
  const { api, calls, memory } = fixture();
  await api.connect(password);
  await api.disconnect();
  const logout = calls.find(call => call.url.endsWith('/session') && call.method === 'DELETE');
  assert(logout, 'Password mode logout must revoke the server session.');
  assert.equal(logout.headers.Authorization, 'Bearer ' + token);
  assert.equal(logout.body, undefined);
  assert.equal(api.authenticated, false);
  assert.equal(api.hasCredentials, false);
  assert.equal(memory.size, 0);
});

test('disconnect clears local session even if remote revocation fails', async () => {
  const { api, memory } = fixture({ logout: () => { throw new TypeError('offline'); } });
  await api.connect(password);
  try { await api.disconnect(); } catch (error) {
    assert.equal(error.code, 'NETWORK_ERROR');
  }
  assert.equal(api.authenticated, false);
  assert.equal(api.hasCredentials, false);
  assert.equal(memory.size, 0);
});

test('pasted GitHub credentials are rejected before any password transmission', async () => {
  const { api, calls, memory } = fixture();
  for (const value of ['github_pat_example', 'ghp_example']) {
    await assert.rejects(() => api.connect(value), error => error.code === 'WRONG_CREDENTIAL_TYPE');
  }
  assert.equal(sessions(calls).length, 0);
  assert(!calls.some(call => call.headers.Authorization || call.body));
  assert.equal(memory.size, 0);
});

test('a remote HTTP endpoint cannot receive either a password or a session', () => {
  assert.throws(() => createRepositoryLibrary({ endpoint: 'http://remote.example/api/library/', storage: null }),
    error => error.code === 'INVALID_ENDPOINT');
});
