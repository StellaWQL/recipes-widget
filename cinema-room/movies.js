import { loadWidgetData } from '../js/data.js';

// Keep the same CSV-first, bundled-JSON fallback used by the existing widgets.
let sharedMovies;

export function safeHttpURL(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null;
    return url.href;
  } catch { return null; }
}

/** Load the SAME Metacritic catalogue image without its thumbnail wrapper. */
export function posterCandidates(value) {
  const original = safeHttpURL(value);
  if (!original) return [];
  const url = new URL(original);
  const cataloguePath = url.pathname.match(/^\/a\/img\/resize\/[a-f\d]+\/(catalog\/provider\/.+)$/i);
  if (['metacritic.com', 'www.metacritic.com'].includes(url.hostname) && cataloguePath) {
    // The plain public catalogue endpoint serves the original poster. Keep the
    // supplied thumbnail unchanged as a fallback instead of altering its size.
    url.pathname = `/a/img/${cataloguePath[1]}`;
    url.search = '';
    url.hash = '';
    return [url.href, original];
  }
  return [original];
}

export function normalizeMovie(row) {
  if (!row || typeof row !== 'object') return null;
  const title = typeof row.title === 'string' ? row.title.trim() : '';
  if (!title) return null;
  const poster_url = safeHttpURL(row.poster_url);
  const url = safeHttpURL(row.url);
  const rawScore = typeof row.metascore === 'number' ? row.metascore
    : typeof row.metascore === 'string' && row.metascore.trim() ? Number(row.metascore) : NaN;
  const metascore = Number.isInteger(rawScore) && rawScore >= 0 && rawScore <= 100 ? rawScore : null;
  return {
    id: url || `${title}|${poster_url || ''}`,
    title,
    metascore,
    poster_url,
    posterCandidates: posterCandidates(poster_url),
    url,
  };
}

function normalizeCatalog(rows) {
  if (!Array.isArray(rows)) throw new TypeError('The movie source must contain an array of records.');
  const movies = rows.map(normalizeMovie).filter(Boolean);
  if (!movies.length) throw new Error('The movie source contains no titled records.');
  return movies;
}

function abortError(signal) {
  return signal.reason || new DOMException('The movie request was cancelled.', 'AbortError');
}

function withAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

/** A cancelled screen does not cancel another screen's shared data request. */
export function loadMovies({ signal, fetcher, baseURL } = {}) {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  let request;
  if (fetcher || baseURL) {
    request = loadWidgetData('movies', {
      ...(fetcher ? { fetcher } : {}),
      ...(baseURL ? { baseURL } : {}),
    }).then(normalizeCatalog);
  } else {
    if (!sharedMovies) {
      sharedMovies = loadWidgetData('movies').then(normalizeCatalog).catch(error => {
        sharedMovies = undefined;
        throw error;
      });
    }
    request = sharedMovies;
  }
  return withAbort(request, signal);
}

function randomUnit() {
  if (globalThis.crypto?.getRandomValues) {
    const value = new Uint32Array(1);
    globalThis.crypto.getRandomValues(value);
    return value[0] / 0x100000000;
  }
  return Math.random();
}

/** Every record is drawn once per bag; the boundary never repeats a film. */
export function createShuffleBag(movies, { random = randomUnit, previousId = null } = {}) {
  if (!Array.isArray(movies) || !movies.length) throw new RangeError('A movie bag needs at least one film.');
  const items = [...movies];
  let order = [], cursor = 0;
  let lastIndex = previousId === null ? -1 : items.findIndex(item => item.id === previousId);
  function indexBelow(length) {
    const value = random();
    if (!Number.isFinite(value) || value < 0 || value >= 1) throw new RangeError('Random values must be between 0 and 1.');
    return Math.floor(value * length);
  }
  function refill() {
    order = items.map((_, index) => index);
    for (let i = order.length - 1; i > 0; i--) {
      const j = indexBelow(i + 1);
      [order[i], order[j]] = [order[j], order[i]];
    }
    if (order.length > 1 && order[0] === lastIndex) {
      const j = 1 + indexBelow(order.length - 1);
      [order[0], order[j]] = [order[j], order[0]];
    }
    cursor = 0;
  }
  return {
    next() {
      if (cursor >= order.length) refill();
      lastIndex = order[cursor++];
      return items[lastIndex];
    },
    get remaining() { return order.length - cursor; },
    get size() { return items.length; },
  };
}
