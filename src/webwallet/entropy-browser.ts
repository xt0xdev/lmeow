// Browser randomness for recovery phrases. The only secret source is the
// browser's Web Crypto generator. Clock and user input are mixed in and never
// replace that generator. There is no fallback if Web Crypto is missing.
import { sha3_256 } from '@noble/hashes/sha3.js';
import type { Bytes } from '../core/types.ts';
import { concat, equal, utf8 } from '../core/bytes.ts';

export class EntropyError extends Error {
  constructor(message: string) {
    super(`${message} No key was made. Do not create a wallet in this browser until the cause is known.`);
    this.name = 'EntropyError';
  }
}

export interface EntropySources {
  web(n: number): Bytes;
  moment(): Bytes;
}

const TAG = 'LMEOW-ENTROPY-v1';
const SAMPLE_BYTES = 32;
const MOMENT_BYTES = 16;
export const MAX_EXTRA_BYTES = 65_536;
const MIN_DISTINCT_BYTES = 9;

function nativeRandom(): Crypto {
  const c = globalThis.crypto;
  if (!c || typeof c.getRandomValues !== 'function') {
    throw new EntropyError('This browser has no cryptographic random generator.');
  }
  // In a browser the real generator prints as native code. A script that
  // replaced it prints its own source. Node's wrapper is not native code, so
  // this check runs only where a window exists.
  if (typeof window !== 'undefined') {
    const src = Function.prototype.toString.call(c.getRandomValues);
    if (!src.includes('[native code]')) {
      throw new EntropyError('The random function of this browser was replaced by other code.');
    }
  }
  return c;
}

export const SYSTEM_SOURCES: EntropySources = Object.freeze({
  web: (n: number): Bytes => {
    const out = new Uint8Array(n);
    nativeRandom().getRandomValues(out);
    return out;
  },
  moment: (): Bytes => {
    const b = new Uint8Array(MOMENT_BYTES);
    const v = new DataView(b.buffer);
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    v.setFloat64(0, now, true);
    v.setUint32(8, Date.now() >>> 0, true);
    v.setUint32(12, (typeof performance !== 'undefined' ? Math.floor(performance.timeOrigin) : 0) >>> 0, true);
    return b;
  },
});

function checkSample(name: string, b: Bytes): void {
  if (!(b instanceof Uint8Array) || b.length !== SAMPLE_BYTES) {
    throw new EntropyError(`The ${name} random source returned the wrong amount of data.`);
  }
  if (new Set(b).size < MIN_DISTINCT_BYTES) throw new EntropyError(`The ${name} random source returned data that repeats.`);
}

export function assertSystemCrypto(): void {
  nativeRandom();
}

export function findPreload(): string | undefined {
  return undefined;
}

export function randomSeed32(extra?: Bytes, src: EntropySources = SYSTEM_SOURCES): Bytes {
  assertSystemCrypto();
  const user = extra ?? new Uint8Array(0);
  if (!(user instanceof Uint8Array) || user.length > MAX_EXTRA_BYTES) throw new EntropyError('The extra input is too long.');

  const w1 = src.web(SAMPLE_BYTES);
  const w2 = src.web(SAMPLE_BYTES);
  const w3 = src.web(SAMPLE_BYTES);
  const w4 = src.web(SAMPLE_BYTES);
  checkSample('web crypto', w1);
  checkSample('web crypto', w2);
  checkSample('web crypto', w3);
  checkSample('web crypto', w4);
  if (equal(w1, w2) || equal(w3, w4) || equal(w1, w3) || equal(w2, w4)) {
    throw new EntropyError('The web crypto random source returned the same data twice.');
  }
  const moment = src.moment();
  if (!(moment instanceof Uint8Array) || moment.length !== MOMENT_BYTES) throw new EntropyError('The clock input has the wrong size.');

  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, user.length, true);
  const all = concat(utf8(TAG), w1, w2, w3, w4, moment, len, user);
  const out = sha3_256(all);
  for (const b of [w1, w2, w3, w4, all]) b.fill(0);
  return out;
}
