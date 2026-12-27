// Password vault for the browser wallet. The recovery phrase is encrypted
// with scrypt and AES-256-GCM, in the same file format as the official LMEOW
// wallet. The password, phrase and private keys never leave this module
// except as a decrypted phrase returned to the caller.
import { scryptAsync } from '@noble/hashes/scrypt.js';
import type { WalletKey } from '../core/types.ts';
import type { NetworkName, Params } from '../core/params.ts';
import { MIN_DISTINCT_WORDS, assertKeySelfCheck, distinctWords, isValidMnemonic, keyFromMnemonic } from '../core/keys.ts';
import { encodeAddress } from '../core/address.ts';
import { sha3 } from '../core/hash.ts';
import { toHex, utf8 } from '../core/bytes.ts';
import { getParams } from '../core/params.ts';

export const KEYSTORE_FORMAT = 'lmeow-wallet';
export const KEYSTORE_VERSION = 1;
export const MIN_PASSWORD = 12;
const MIN_PASSWORD_DISTINCT = 6;
export const MIN_SCRYPT_N = 1 << 15;
export const DEFAULT_SCRYPT = { N: 1 << 17, r: 8, p: 1 };

const COMMON_PASSWORDS = new Set([
  'password1234', 'password12345', 'passwordpassword', 'mypassword123', 'qwertyuiop12', 'qwertyuiop123', 'qwertyuiopas',
  'qwertyuiopasdf', '1q2w3e4r5t6y', 'iloveyou1234', 'letmein12345', 'adminadmin12', 'administrator', 'welcome12345',
  'changeme1234', 'abc123abc123', 'abcdefghijkl', 'abcdefghijklmnop', 'correcthorsebatterystaple', 'trustno1trustno1',
  'lmeowlmeowlmeow', 'lmeow1234567', 'satoshinakamoto', 'tothemoon1234', 'cryptowallet1',
]);
const PUBLIC_PHRASE_HASHES = new Set([
  'bc3ec0d592e8189f68701117ca1542734984e3d048621b11557712322d5f9318',
  '5591a894bc9a010d5fcb44af8be20858e62a31ee393e6b1e07ca751fb6c0a7f4',
  '4a8e9abea27aa0821ce0d622e6a61421e66c0807512e575fa76d28fcdbf876e7',
  '6fc0ffac32a06e12883a575f68daedbef080f84c66c6209d41b76d737c9e3605',
  '95fa90eba3a94c81563fc3774f139feec245c6a84f041b3be5b58123fb2c6b20',
  '2eec22ef0ddfe65a9fb6e9e48fb981210fa8f3ddae0538fdf91b88e095b03130',
  'de01eb32a860aa9c8a777bebe30089377b34241942391e79492d6840eae907cc',
  'd65d2c0ef7ab90c59dec9ac4d6e4888e6cf0a8e1ee0c8035bcbc9b161c29a42b',
]);

export interface ScryptParams {
  N: number;
  r: number;
  p: number;
}

export interface KeystoreFile {
  format: string;
  version: number;
  network: NetworkName;
  address: string;
  accountIndex: number;
  kdf: { name: 'scrypt'; N: number; r: number; p: number; dkLen: 32; salt: string };
  cipher: { name: 'aes-256-gcm'; iv: string; tag: string };
  ciphertext: string;
}

export class WrongPasswordError extends Error {
  constructor() {
    super('Wrong password, or the wallet file was changed.');
    this.name = 'WrongPasswordError';
  }
}

export class AddressMismatchError extends Error {
  readonly stored: string;
  readonly derived: string;
  constructor(stored: string, derived: string) {
    super(
      `The password is right, but the recovery phrase in this wallet now gives address ${derived} instead of ${stored}. ` +
        'Send nothing. Open this wallet with the program that made it.',
    );
    this.name = 'AddressMismatchError';
    this.stored = stored;
    this.derived = derived;
  }
}

export function normalizePhrase(phrase: string): string {
  return String(phrase ?? '').trim().toLowerCase().split(/\s+/).join(' ');
}

export function walletAddress(params: Params, key: WalletKey): string {
  return encodeAddress(params, key.address);
}

function hex(bytes: Uint8Array): string {
  return toHex(bytes);
}

function fromHex(text: string): Uint8Array {
  if (!/^([0-9a-f]{2})*$/.test(text)) throw new Error('This is not an LMEOW wallet file, or it is damaged.');
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

function headerAad(f: Pick<KeystoreFile, 'format' | 'version' | 'network' | 'address' | 'accountIndex' | 'kdf'>): Uint8Array {
  const { name, N, r, p, dkLen, salt } = f.kdf;
  return utf8(JSON.stringify([f.format, f.version, f.network, f.address, f.accountIndex, name, N, r, p, dkLen, salt]));
}

export function checkPassword(password: string): void {
  if (typeof password !== 'string' || [...password].length < MIN_PASSWORD) {
    throw new Error(`Use a password of at least ${MIN_PASSWORD} characters.`);
  }
  const p = password.normalize('NFKC').toLowerCase();
  if (new Set([...p]).size < MIN_PASSWORD_DISTINCT) {
    throw new Error('That password repeats the same few characters. Use a longer mix, for example four unrelated words.');
  }
  if (/^\d+$/.test(p)) throw new Error('A password of digits only is too easy to guess. Add words.');
  if (COMMON_PASSWORDS.has(p.replace(/\s+/g, ''))) throw new Error('That password is on the lists that thieves try first. Choose another.');
}

export function checkPhraseIsSecret(params: Params, words: string): void {
  if (params.name === 'regtest') return;
  if (PUBLIC_PHRASE_HASHES.has(toHex(sha3(utf8(words))))) {
    throw new Error('That phrase is public. It is printed in test files, and coins sent to it are taken at once. Make a new wallet.');
  }
  if (distinctWords(words) < MIN_DISTINCT_WORDS) {
    throw new Error('That phrase repeats too many words to be random. It is a test phrase or was made up by hand, and others can guess it. Make a new wallet.');
  }
}

function checkPasswordAgainstPhrase(password: string, words: string): void {
  const typed = password.normalize('NFKC').trim().toLowerCase().split(/\s+/);
  const phrase = new Set(words.split(' '));
  if (typed.every((w) => phrase.has(w))) throw new Error('Do not build the password from words of the recovery phrase.');
}

function checkStretching(params: Params, N: number): void {
  if (params.name !== 'regtest' && N < MIN_SCRYPT_N) {
    throw new Error('This wallet file would have weak password protection. That setting is for tests only.');
  }
}

async function stretch(password: string, salt: Uint8Array, s: ScryptParams): Promise<Uint8Array> {
  return scryptAsync(password.normalize('NFKC'), salt, {
    N: s.N,
    r: s.r,
    p: s.p,
    dkLen: 32,
    maxmem: 256 * s.N * s.r + 1024 * 1024,
  });
}

function isHex(s: unknown, bytes?: number): s is string {
  return typeof s === 'string' && /^([0-9a-f]{2})*$/.test(s) && (bytes === undefined || s.length === bytes * 2);
}

export function validateKeystoreShape(raw: unknown): KeystoreFile {
  const bad = () => new Error('This is not an LMEOW wallet file, or it is damaged.');
  if (!raw || typeof raw !== 'object') throw bad();
  const f = raw as KeystoreFile;
  if (f.format !== KEYSTORE_FORMAT) throw bad();
  if (f.version !== KEYSTORE_VERSION) throw new Error(`This wallet file uses format version ${String(f.version)}, which this program does not know.`);
  const k = f.kdf;
  if (!k || k.name !== 'scrypt' || k.dkLen !== 32 || !isHex(k.salt, 16)) throw bad();
  if (!Number.isInteger(k.N) || k.N < 2 || (k.N & (k.N - 1)) !== 0 || k.N > 1 << 20) throw bad();
  if (!Number.isInteger(k.r) || k.r < 1 || k.r > 32 || !Number.isInteger(k.p) || k.p < 1 || k.p > 16) throw bad();
  if (!f.cipher || f.cipher.name !== 'aes-256-gcm' || !isHex(f.cipher.iv, 12) || !isHex(f.cipher.tag, 16)) throw bad();
  if (!isHex(f.ciphertext) || f.ciphertext.length === 0) throw bad();
  if (typeof f.address !== 'string' || typeof f.network !== 'string' || !Number.isInteger(f.accountIndex)) throw bad();
  return f;
}

function owned(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(bytes.length);
  out.set(bytes);
  return out;
}

async function aesKey(raw: Uint8Array, usage: KeyUsage): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', owned(raw), 'AES-GCM', false, [usage]);
}

export async function encryptVault(
  params: Params,
  phrase: string,
  password: string,
  scrypt: ScryptParams = DEFAULT_SCRYPT,
): Promise<KeystoreFile> {
  const words = normalizePhrase(phrase);
  if (!isValidMnemonic(words)) throw new Error('That recovery phrase is not valid. Check each of the 24 words.');
  checkPhraseIsSecret(params, words);
  checkPassword(password);
  checkPasswordAgainstPhrase(password, words);
  checkStretching(params, scrypt.N);
  assertKeySelfCheck();
  const accountIndex = 0;
  const address = walletAddress(params, keyFromMnemonic(words, accountIndex));
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const header = {
    format: KEYSTORE_FORMAT,
    version: KEYSTORE_VERSION,
    network: params.name,
    address,
    accountIndex,
    kdf: { name: 'scrypt' as const, N: scrypt.N, r: scrypt.r, p: scrypt.p, dkLen: 32 as const, salt: hex(salt) },
  };
  const key = await stretch(password, salt, scrypt);
  try {
    const sealed = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: owned(iv), additionalData: owned(headerAad(header)), tagLength: 128 },
        await aesKey(key, 'encrypt'),
        owned(utf8(words)),
      ),
    );
    const ciphertext = sealed.slice(0, sealed.length - 16);
    const tag = sealed.slice(sealed.length - 16);
    return { ...header, cipher: { name: 'aes-256-gcm', iv: hex(iv), tag: hex(tag) }, ciphertext: hex(ciphertext) };
  } finally {
    key.fill(0);
  }
}

export async function decryptVault(file: KeystoreFile, password: string): Promise<string> {
  const f = validateKeystoreShape(file);
  const key = await stretch(String(password ?? ''), fromHex(f.kdf.salt), f.kdf);
  let words: string;
  try {
    const packed = new Uint8Array(fromHex(f.ciphertext).length + 16);
    packed.set(fromHex(f.ciphertext), 0);
    packed.set(fromHex(f.cipher.tag), packed.length - 16);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: owned(fromHex(f.cipher.iv)), additionalData: owned(headerAad(f)), tagLength: 128 },
      await aesKey(key, 'decrypt'),
      owned(packed),
    );
    words = new TextDecoder().decode(plain);
  } catch {
    throw new WrongPasswordError();
  } finally {
    key.fill(0);
  }
  if (!isValidMnemonic(words)) throw new WrongPasswordError();
  return words;
}

export async function unlockVault(params: Params, file: KeystoreFile, password: string): Promise<{ words: string; key: WalletKey; address: string }> {
  if (file.network !== params.name) {
    throw new Error(`This wallet file is for the ${file.network} network. Open it on ${file.network}.`);
  }
  checkStretching(params, validateKeystoreShape(file).kdf.N);
  assertKeySelfCheck();
  const words = await decryptVault(file, password);
  const key = keyFromMnemonic(words, file.accountIndex);
  const derived = walletAddress(params, key);
  if (derived !== file.address) throw new AddressMismatchError(file.address, derived);
  return { words, key, address: derived };
}

export function wipeKey(key: WalletKey): void {
  key.secretKey.fill(0);
  key.backupSecretKey.fill(0);
}

export function paramsFor(name: string): Params {
  if (name !== 'main' && name !== 'testnet' && name !== 'regtest') throw new Error('unknown network');
  return getParams(name);
}
