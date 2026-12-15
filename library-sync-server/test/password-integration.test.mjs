import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { configuration, createLibraryServer } from '../server.mjs';
import { hashLibraryPassword } from '../password-auth.mjs';
import { createRepositoryLibrary } from '../../reader-room/library-sync.js';

const require = createRequire(import.meta.url);
const JSZip = require('../../reader-room/vendor/jszip.min.js');
const PASSWORD = '本地集成用密码 paper-shelf 2026!';
const GITHUB_FIXTURE_TOKEN = 'test-github-token-never-sent-outside-this-process';
const ORIGIN = 'https://shelf.example';
const json = (value, status = 200) => new Response(JSON.stringify(value), {
  status, headers: { 'Content-Type': 'application/json' },
});
const blobSha = bytes => createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');

async function smallEpub() {
  const zip = new JSZip();
  zip.file('mimetype', 'application/epub+zip', { compression: 'STORE' });
  zip.file('META-INF/container.xml',
    '<?xml version="1.0" encoding="UTF-8"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  zip.file('OEBPS/content.opf',
    '<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>密码入藏集成测试</dc:title><dc:creator>本地测试</dc:creator></metadata><manifest><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="chapter"/></spine></package>');
  zip.file('OEBPS/chapter.xhtml',
    '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>这是一份仅在测试中生成的小书。</p></body></html>');
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

function fakeGitHub() {
  const files = new Map();
  const calls = [];
  const commits = [];
  const metadata = (path, bytes) => ({
    type: 'file', path, name: path.split('/').pop(), size: bytes.length, sha: blobSha(bytes),
    download_url: 'https://not-contacted.invalid/book.epub',
  });
  const fetchImpl = async (address, options) => {
    const url = new URL(address);
    assert.equal(url.origin, 'https://api.github.com');
    assert.equal(options.headers.Authorization, 'Bearer ' + GITHUB_FIXTURE_TOKEN);
    const prefix = '/repos/StellaWQL/recipes-widget';
    assert(url.pathname.startsWith(prefix));
    const method = options.method || 'GET';
    const path = decodeURIComponent(url.pathname.slice((prefix + '/contents/').length));
    calls.push({ method, path });
    if (url.pathname.includes('/branches/')) return json({ name: 'practice' });
    if (method === 'GET' && path === 'data/books') return json([...files].map(([name, bytes]) => metadata(name, bytes)));
    if (method === 'GET') {
      const bytes = files.get(path);
      if (!bytes) return json({}, 404);
      return options.headers.Accept.includes('raw') ? new Response(bytes) : json(metadata(path, bytes));
    }
    assert.equal(method, 'PUT');
    const body = JSON.parse(options.body);
    assert.equal(body.branch, 'practice');
    assert(!Object.hasOwn(body, 'sha'), 'Uploads must not overwrite another file.');
    if (files.has(path)) return json({}, 422);
    const bytes = Buffer.from(body.content, 'base64');
    files.set(path, bytes);
    const sha = createHash('sha1').update('fixture-commit-' + (commits.length + 1)).digest('hex');
    commits.push(sha);
    return json({ content: metadata(path, bytes), commit: {
      sha, html_url: 'https://github.com/StellaWQL/recipes-widget/commit/' + sha,
    } }, 201);
  };
  return { files, calls, commits, fetchImpl };
}

test('password client and actual local HTTP server gate writes, store and read one EPUB, then revoke login', async t => {
  const bytes = await smallEpub();
  const github = fakeGitHub();
  const server = createLibraryServer(configuration({
    GITHUB_TOKEN: GITHUB_FIXTURE_TOKEN,
    LIBRARY_PASSWORD_HASH: await hashLibraryPassword(PASSWORD),
    ALLOWED_ORIGINS: ORIGIN,
    PORT: '0',
  }), { fetchImpl: github.fetchImpl });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const base = 'http://127.0.0.1:' + server.address().port;
  const endpoint = base + '/api/library/';
  const fileHeaders = {
    Origin: ORIGIN, 'Content-Type': 'application/epub+zip',
    'X-Book-Filename': encodeURIComponent('一册小书.epub'),
  };
  const rejected = await fetch(endpoint + 'books', { method: 'POST', headers: fileHeaders, body: bytes });
  assert.equal(rejected.status, 401);
  assert.equal((await rejected.json()).error.code, 'AUTH_REQUIRED');
  assert.equal(github.calls.length, 0, 'Anonymous upload must not contact the remote repository.');

  let firstToken;
  let logins = 0;
  const localFetch = async (url, options) => {
    assert.equal(new URL(url).origin, base, 'The client may only contact this ephemeral local server.');
    const response = await fetch(url, { ...options, headers: { ...options.headers, Origin: ORIGIN } });
    assert.equal(response.headers.get('access-control-allow-origin'), ORIGIN);
    if (url.endsWith('/session') && options.method === 'POST' && response.ok) {
      const login = await response.clone().json();
      assert.equal(login.authenticated, true);
      assert.match(login.token, /^[A-Za-z0-9_-]{43}$/);
      if (!logins++) firstToken = login.token;
    }
    return response;
  };
  const first = createRepositoryLibrary({ endpoint, storage: null, fetch: localFetch });
  await assert.rejects(() => first.connect('a wrong password for this book'), error => error.code === 'INVALID_PASSWORD');
  assert.equal(first.authenticated, false);
  assert.equal(github.calls.length, 0, 'Wrong password must not perform repository requests.');
  assert.equal(github.commits.length, 0);

  const initialBooks = await first.connect(PASSWORD);
  assert.deepEqual(initialBooks, []);
  assert.equal(first.authenticated, true);
  assert(github.calls.some(call => call.method === 'GET' && call.path === 'data/books'));
  const receipt = await first.upload(new Blob([bytes], { type: 'application/epub+zip' }), '一册小书.epub');
  assert.equal(receipt.commitSha, github.commits[0]);
  assert.match(receipt.commitSha, /^[a-f0-9]{40}$/);
  assert.equal(receipt.alreadyPresent, false);
  assert.equal(receipt.book.title, '密码入藏集成测试');
  assert.equal(github.commits.length, 1);
  assert.deepEqual([...github.files.values()], [bytes]);

  const second = createRepositoryLibrary({ endpoint, storage: null, fetch: localFetch });
  const catalogue = await second.connect(PASSWORD);
  assert.equal(catalogue.length, 1);
  assert.equal(catalogue[0].repositoryId, receipt.book.repositoryId);
  const copy = await second.content(catalogue[0].repositoryId);
  assert.deepEqual(Buffer.from(await copy.arrayBuffer()), bytes, 'A separate client must read the repository copy.');

  await first.disconnect();
  assert.equal(first.authenticated, false);
  assert.equal(first.hasCredentials, false);
  const before = github.calls.length;
  const revoked = await fetch(endpoint + 'books', {
    method: 'POST', headers: { ...fileHeaders, Authorization: 'Bearer ' + firstToken }, body: bytes,
  });
  assert.equal(revoked.status, 401);
  assert.equal((await revoked.json()).error.code, 'AUTH_REQUIRED');
  assert.equal(github.calls.length, before, 'A revoked token must be denied before any repository access.');
  assert.equal(github.commits.length, 1);
  assert.equal(second.authenticated, true);
  await second.disconnect();
});
