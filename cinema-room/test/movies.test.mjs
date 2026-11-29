import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { parseCSV } from '../../js/data.js';
import { loadMovies, normalizeMovie, posterCandidates, safeHttpURL, createShuffleBag } from '../movies.js';

const csv = await readFile(new URL('../../data/movies.csv', import.meta.url), 'utf8');
const snapshot = JSON.parse(await readFile(new URL('../../data/movies.json', import.meta.url), 'utf8'));
const rows = parseCSV(csv);
const response = (text, ok = true) => ({ ok, status: ok ? 200 : 503, text: async () => text, json: async () => JSON.parse(text) });

test('the existing 977-film CSV and JSON snapshot agree', () => {
  assert.equal(rows.length, 977);
  assert.deepEqual(rows, snapshot);
  assert.equal(rows.map(normalizeMovie).filter(Boolean).length, 977);
  assert.equal(new Set(rows.map(movie => movie.url)).size, 977);
});

test('CSV quoting preserves film titles, commas, escaped quotes and multiline fields', () => {
  assert.deepEqual(parseCSV('\uFEFFtitle,metascore\r\n"A, \"\"B\"\"\nC",0\r\n'), [{ title: 'A, "B"\nC', metascore: '0' }]);
  assert.throws(() => parseCSV('title,metascore\n"Unfinished,89'), /Unclosed/);
});

test('normalization retains zero scores and original titles, with no invented values', () => {
  assert.equal(normalizeMovie({ title: ' 黑水仙 ', metascore: '0' }).metascore, 0);
  assert.equal(normalizeMovie({ title: '黑水仙', metascore: 100 }).metascore, 100);
  for (const metascore of ['', '  ', null, undefined, 'N/A', '86/100', '86.5', -1, 101, Infinity, false]) {
    assert.equal(normalizeMovie({ title: '黑水仙', metascore }).metascore, null);
  }
  assert.equal(normalizeMovie({ title: 'Quo Vadis, Aida?', metascore: '97' }).title, 'Quo Vadis, Aida?');
  assert.equal(normalizeMovie({ title: ' ' }), null);
  assert.equal(normalizeMovie(null), null);
});

test('only absolute HTTP(S) URLs are accepted', () => {
  for (const url of ['javascript:alert(1)', 'data:image/png;base64,abc', 'file:///tmp/poster', '//example.com/poster', '/poster.jpg', 'https://user:pass@example.com/image', '', undefined]) {
    assert.equal(safeHttpURL(url), null);
  }
  assert.equal(safeHttpURL(' https://example.com/a.jpg '), 'https://example.com/a.jpg');
  const film = normalizeMovie({ title: 'Film', poster_url: 'javascript:alert(1)', url: 'file:///tmp/x' });
  assert.equal(film.poster_url, null);
  assert.deepEqual(film.posterCandidates, []);
  assert.equal(film.url, null);
});

test('full-size poster candidate preserves the catalogue image and original fallback', () => {
  const original = rows[0].poster_url;
  const candidates = posterCandidates(original);
  assert.equal(candidates.length, 2);
  assert.equal(candidates[1], original);
  const large = new URL(candidates[0]);
  assert.equal(large.pathname, new URL(original).pathname.replace(/\/resize\/[a-f\d]+\//i, '/'));
  assert.equal(large.search, '');
  assert.match(large.pathname, /^\/a\/img\/catalog\/provider\//);
  for (const url of [original.replace('www.metacritic.com', 'www.metacritic.com.evil.test'), 'https://www.metacritic.com/other/image.jpg?width=88&height=132', 'https://example.com/image.jpg?width=88&height=132']) {
    assert.deepEqual(posterCandidates(url), [url]);
  }
});

test('loadMovies delegates to the existing CSV source and JSON fallback', async () => {
  const calls = [];
  const fromCSV = await loadMovies({ fetcher: async url => { calls.push(url.pathname); return response(csv); } });
  assert.equal(fromCSV.length, 977);
  assert.match(calls[0], /\/data\/movies\.csv$/);
  assert.equal(calls.length, 1);
  calls.length = 0;
  const fromJSON = await loadMovies({ fetcher: async url => {
    calls.push(url.pathname);
    return url.pathname.endsWith('.csv') ? response('', false) : response(JSON.stringify(snapshot));
  } });
  assert.deepEqual(fromJSON, fromCSV);
  assert.match(calls[1], /\/data\/movies\.json$/);
});

test('failed shared requests are retryable; cancellation does not poison another reader', async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => { throw new Error('offline'); };
    await assert.rejects(loadMovies(), /offline/);
    let finish;
    globalThis.fetch = () => new Promise(resolve => { finish = resolve; });
    const controller = new AbortController();
    const cancelled = loadMovies({ signal: controller.signal });
    const continuing = loadMovies();
    controller.abort();
    await assert.rejects(cancelled, { name: 'AbortError' });
    finish(response(csv));
    assert.equal((await continuing).length, 977);
  } finally { globalThis.fetch = realFetch; }
});

test('aborted callers do not start a data request', async () => {
  const controller = new AbortController(); controller.abort();
  let calls = 0;
  await assert.rejects(loadMovies({ signal: controller.signal, fetcher: async () => { calls++; return response(csv); } }), { name: 'AbortError' });
  assert.equal(calls, 0);
});

test('every shuffled cycle consumes all films without a boundary repeat', () => {
  const movies = rows.slice(0, 8).map(normalizeMovie);
  const bag = createShuffleBag(movies, { random: () => 0.99, previousId: movies[0].id });
  let previous = movies[0].id;
  for (let cycle = 0; cycle < 12; cycle++) {
    const ids = [];
    for (let i = 0; i < movies.length; i++) {
      const movie = bag.next();
      assert.notEqual(movie.id, previous);
      previous = movie.id; ids.push(movie.id);
    }
    assert.equal(new Set(ids).size, movies.length);
    assert.equal(bag.remaining, 0);
  }
  assert.equal(bag.size, movies.length);
});

test('a single film remains usable, and empty catalogues are rejected', () => {
  const film = normalizeMovie(rows[0]);
  const bag = createShuffleBag([film]);
  assert.equal(bag.next(), film);
  assert.equal(bag.next(), film);
  assert.throws(() => createShuffleBag([]), RangeError);
});
