// Randomness for the tarot room. Web Crypto is an explicit local CSPRNG mode,
// never a fallback for the default, physically sourced NIST beacon mode.
// https://www.w3.org/TR/webcrypto-1/#Crypto-method-getRandomValues
// https://csrc.nist.gov/projects/interoperable-randomness-beacons
// https://arxiv.org/abs/1304.1916 (Fast Dice Roller)

const UINT32_RANGE = 2 ** 32;
const NIST_BASE = 'https://beacon.nist.gov/beacon/2.0/';
const DEFAULT_LEDGER_KEY = 'raven.tarot.nist-consumption.v1';
const MAX_SAMPLE_BITS = 256;
const FETCH_TIMEOUT_MS = 15000;
const ACQUIRE_TIMEOUT_MS = 20000;

export class RandomSourceError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'RandomSourceError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function assertBound(bound) {
  if (!Number.isSafeInteger(bound) || bound < 1 || bound > UINT32_RANGE) {
    throw new RangeError('The exclusive upper bound must be an integer from 1 to 2^32.');
  }
}

function aborted(signal) {
  if (signal?.aborted) throw new DOMException('The random operation was cancelled.', 'AbortError');
}

// Reject the incomplete final interval rather than mapping every uint32 with
// modulo. The remaining interval contains exactly the same count per result.
export function uniformInt32(bound, readWord) {
  assertBound(bound);
  if (bound === 1) return 0;
  const limit = UINT32_RANGE - (UINT32_RANGE % bound);
  for (let attempt = 0; attempt < 256; attempt += 1) {
    const value = readWord();
    if (!Number.isInteger(value) || value < 0 || value >= UINT32_RANGE) {
      throw new RandomSourceError('invalid-random-word', 'The random source did not supply a uint32.');
    }
    if (value < limit) return value % bound;
  }
  throw new RandomSourceError('random-source-stalled', 'The random source repeatedly failed rejection sampling.');
}

// Lumbroso's Fast Dice Roller recycles rejected ranges. It consumes unbiased
// bits directly, without hashing a short seed into a pseudorandom stream.
export async function uniformIntFromBits(bound, readBit) {
  assertBound(bound);
  if (bound === 1) return 0;
  let range = 1;
  let value = 0;
  for (let used = 0; used < MAX_SAMPLE_BITS; used += 1) {
    const bit = await readBit();
    if (bit !== 0 && bit !== 1) {
      throw new RandomSourceError('invalid-random-bit', 'The random source did not supply a bit.');
    }
    range *= 2;
    value = value * 2 + bit;
    if (range >= bound) {
      if (value < bound) return value;
      range -= bound;
      value -= bound;
    }
  }
  throw new RandomSourceError('random-source-stalled', 'The random bit source did not finish a sample.');
}

export async function shuffledWithSource(values, source) {
  const result = [...values];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = await source.intBelow(i + 1);
    if (!Number.isInteger(j) || j < 0 || j > i) {
      throw new RandomSourceError('invalid-random-index', 'The random source returned an invalid shuffle index.');
    }
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export function createWebCryptoRandomSource(options = {}) {
  let words = new Uint32Array(128);
  let cursor = words.length;
  let disposed = false;
  function readWord() {
    if (disposed) throw new RandomSourceError('random-source-closed', 'The random source is closed.');
    if (cursor === words.length) {
      const provider = options.cryptoProvider ?? globalThis.crypto;
      if (typeof provider?.getRandomValues !== 'function') {
        throw new RandomSourceError('webcrypto-unavailable', 'Web Crypto randomness is unavailable.');
      }
      try { provider.getRandomValues(words); }
      catch (error) { throw new RandomSourceError('webcrypto-unavailable', 'Web Crypto randomness failed.', error); }
      cursor = 0;
    }
    return words[cursor++];
  }
  return {
    kind: 'webcrypto',
    intBelow: bound => uniformInt32(bound, readWord),
    getInfo: () => ({ kind: 'webcrypto', physicalSource: false, signatureVerified: false }),
    dispose() { disposed = true; words.fill(0); words = new Uint32Array(0); },
  };
}

function pulseUri(value) {
  let parsed;
  try { parsed = new URL(value); } catch { /* Rejected below. */ }
  if (!parsed || parsed.origin !== 'https://beacon.nist.gov' || parsed.username || parsed.password
      || parsed.search || parsed.hash || !/^\/beacon\/2\.0\/chain\/[1-9]\d*\/pulse\/[1-9]\d*$/.test(parsed.pathname)) {
    throw new RandomSourceError('invalid-beacon-response', 'The beacon returned an unexpected pulse URI.');
  }
  return parsed.href;
}

function hexadecimal(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{128}$/i.test(value)) {
    throw new RandomSourceError('invalid-beacon-response', 'The beacon output is not a 512-bit hexadecimal value.');
  }
  return value.toUpperCase();
}

function validatePulse(body, expected = null) {
  const pulse = body?.pulse;
  const uri = pulseUri(pulse?.uri);
  const output = hexadecimal(pulse?.outputValue);
  const timestamp = Date.parse(pulse?.timeStamp);
  if (pulse.version !== '2.0' || pulse.statusCode !== 0 || !Number.isFinite(timestamp)
      || !Number.isSafeInteger(pulse.chainIndex) || !Number.isSafeInteger(pulse.pulseIndex)
      || uri !== `${NIST_BASE}chain/${pulse.chainIndex}/pulse/${pulse.pulseIndex}`) {
    throw new RandomSourceError('invalid-beacon-response', 'The beacon pulse has invalid metadata or a failure status.');
  }
  const previousLinks = Array.isArray(pulse.listValues)
    ? pulse.listValues.filter(item => item?.type === 'previous') : [];
  if (previousLinks.length !== 1) {
    throw new RandomSourceError('invalid-beacon-response', 'The beacon pulse must identify its previous pulse.');
  }
  const previous = {
    uri: pulseUri(previousLinks[0].uri),
    output: hexadecimal(previousLinks[0].value),
    before: timestamp,
  };
  if (previous.uri === uri) {
    throw new RandomSourceError('invalid-beacon-response', 'The beacon predecessor points to itself.');
  }
  if (expected && (uri !== expected.uri || output !== expected.output || timestamp >= expected.before)) {
    throw new RandomSourceError('beacon-link-mismatch', 'The historical pulse does not match its predecessor link.');
  }
  return {
    uri, output, previous, timestamp, timeStamp: pulse.timeStamp,
    chainIndex: pulse.chainIndex, pulseIndex: pulse.pulseIndex,
    certificateId: typeof pulse.certificateId === 'string' ? pulse.certificateId : null,
  };
}

function readLedger(storage, key) {
  let raw;
  try { raw = storage.getItem(key); }
  catch (error) { throw new RandomSourceError('entropy-storage-unavailable', 'The entropy ledger cannot be read.', error); }
  if (raw === null) return null;
  try {
    const ledger = JSON.parse(raw);
    if (ledger?.version !== 1 || !Number.isSafeInteger(ledger.consumedPulses) || ledger.consumedPulses < 1
        || ledger.consumedPulses >= Number.MAX_SAFE_INTEGER
        || !Number.isFinite(ledger.next?.before) || !Number.isFinite(Date.parse(ledger.last?.timeStamp))) throw new Error('Invalid ledger');
    pulseUri(ledger.next.uri);
    hexadecimal(ledger.next.output);
    pulseUri(ledger.last.uri);
    if (ledger.next.before !== Date.parse(ledger.last.timeStamp) || ledger.next.uri === ledger.last.uri) throw new Error('Invalid ledger cursor');
    return ledger;
  } catch (error) {
    // Do not reset a damaged ledger and accidentally reuse already spent data.
    throw new RandomSourceError('invalid-entropy-ledger', 'The entropy ledger is damaged; no data has been reused.', error);
  }
}

async function fetchPulse(url, options, expected) {
  aborted(options.signal);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  options.signal?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, options.timeoutMs ?? FETCH_TIMEOUT_MS);
  try {
    const fetcher = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetcher !== 'function') throw new Error('Fetch is unavailable.');
    const response = await fetcher(url, {
      method: 'GET', mode: 'cors', credentials: 'omit', cache: 'no-store', redirect: 'error',
      referrerPolicy: 'no-referrer', headers: { Accept: 'application/json' }, signal: controller.signal,
    });
    aborted(options.signal);
    if (!response.ok) throw new RandomSourceError('beacon-http-error', `The beacon returned HTTP ${response.status}.`);
    return validatePulse(await response.json(), expected);
  } catch (error) {
    aborted(options.signal);
    if (error instanceof RandomSourceError) throw error;
    throw new RandomSourceError(controller.signal.aborted ? 'beacon-timeout' : 'beacon-network-error',
      'The NIST beacon could not be read; local randomness was not substituted.', error);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
  }
}

export function createNistRandomSource(options = {}) {
  const externalSignal = options.signal;
  const lifetime = new AbortController();
  const cancelSource = () => lifetime.abort();
  externalSignal?.addEventListener('abort', cancelSource, { once: true });
  if (externalSignal?.aborted) cancelSource();
  options = { ...options, signal: lifetime.signal };
  const ledgerKey = options.ledgerKey || DEFAULT_LEDGER_KEY;
  let bytes = new Uint8Array(0);
  let bitCursor = 0;
  let disposed = false;
  let filling = null;
  let lastPulse = null;
  let consumedBits = 0;

  async function acquirePulse() {
    aborted(options.signal);
    if (disposed) throw new DOMException('The random source is closed.', 'AbortError');
    const locks = options.lockManager ?? globalThis.navigator?.locks;
    if (typeof locks?.request !== 'function') {
      throw new RandomSourceError('entropy-lock-unavailable', 'Cross-tab entropy locking requires HTTPS or localhost and Web Locks.');
    }
    const deadline = new AbortController();
    const cancel = () => deadline.abort();
    options.signal.addEventListener('abort', cancel, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; deadline.abort(); }, options.acquireTimeoutMs ?? ACQUIRE_TIMEOUT_MS);
    try {
      return await locks.request(`raven-tarot-entropy:${ledgerKey}`, { mode: 'exclusive', signal: deadline.signal }, async () => {
        aborted(deadline.signal);
        if (disposed) throw new DOMException('The random source is closed.', 'AbortError');
        let storage;
        try { storage = options.storage ?? globalThis.localStorage; }
        catch (error) { throw new RandomSourceError('entropy-storage-unavailable', 'Persistent entropy storage is unavailable.', error); }
        if (!storage?.getItem || !storage?.setItem) {
          throw new RandomSourceError('entropy-storage-unavailable', 'Persistent entropy storage is unavailable.');
        }
        const ledger = readLedger(storage, ledgerKey);
        // The first request anchors a backwards-only traversal. Later sessions
        // continue that cursor rather than fetching and reusing the same "last".
        const pulse = await fetchPulse(ledger?.next.uri || `${NIST_BASE}pulse/last`, { ...options, signal: deadline.signal }, ledger?.next);
        aborted(deadline.signal);
        if (disposed) throw new DOMException('The random source is closed.', 'AbortError');
        const nextLedger = {
          version: 1,
          consumedPulses: (ledger?.consumedPulses || 0) + 1,
          next: pulse.previous,
          last: { uri: pulse.uri, timeStamp: pulse.timeStamp },
        };
        const serialized = JSON.stringify(nextLedger);
        try {
          storage.setItem(ledgerKey, serialized);
          if (storage.getItem(ledgerKey) !== serialized) throw new Error('Entropy ledger verification failed.');
        } catch (error) {
          // Commit the whole pulse before exposing even its first bit. Failure
          // burns/discards data; it never silently removes the reuse protection.
          throw new RandomSourceError('entropy-storage-unavailable', 'The entropy ledger could not be committed.', error);
        }
        lastPulse = {
          uri: pulse.uri, timeStamp: pulse.timeStamp,
          chainIndex: pulse.chainIndex, pulseIndex: pulse.pulseIndex,
          certificateId: pulse.certificateId,
        };
        return Uint8Array.from(pulse.output.match(/../g), pair => parseInt(pair, 16));
      });
    } catch (error) {
      aborted(options.signal);
      if (timedOut) throw new RandomSourceError('entropy-acquisition-timeout', 'Waiting for the entropy lock or beacon timed out.', error);
      throw error;
    } finally {
      clearTimeout(timer);
      options.signal.removeEventListener('abort', cancel);
    }
  }

  async function readBit() {
    aborted(options.signal);
    if (disposed) throw new DOMException('The random source is closed.', 'AbortError');
    while (bitCursor >= bytes.length * 8) {
      if (!filling) {
        filling = acquirePulse().then(value => {
          if (disposed) { value.fill(0); throw new DOMException('The random source is closed.', 'AbortError'); }
          bytes.fill(0); bytes = value; bitCursor = 0;
        })
          .finally(() => { filling = null; });
      }
      await filling;
      aborted(options.signal);
      if (disposed) throw new DOMException('The random source is closed.', 'AbortError');
    }
    const bit = (bytes[Math.floor(bitCursor / 8)] >>> (7 - (bitCursor % 8))) & 1;
    bitCursor += 1;
    consumedBits += 1;
    return bit;
  }

  return {
    kind: 'nist-beacon',
    intBelow: bound => uniformIntFromBits(bound, readBit),
    getInfo: () => ({
      kind: 'nist-beacon', physicalSource: true, publicData: true,
      signatureVerified: false, integrityChecks: 'HTTPS, metadata, previous-output linkage',
      lastPulse: lastPulse ? { ...lastPulse } : null, consumedBits,
      reuseScope: 'whole pulses, same origin and retained browser storage, Web Locks',
    }),
    dispose() {
      disposed = true;
      cancelSource();
      externalSignal?.removeEventListener('abort', cancelSource);
      bytes.fill(0);
      bytes = new Uint8Array(0);
      bitCursor = 0;
    },
  };
}
