import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getParams } from '../core/params.ts';
import { encodeAddress } from '../core/address.ts';
import { keyFromMnemonic, newMnemonic } from '../core/keys.ts';
import { decryptKeystore, encryptKeystore } from '../wallet/keystore.ts';
import { decryptVault, encryptVault, unlockVault, validateKeystoreShape, WrongPasswordError } from './vault.ts';
import { randomSeed32 } from './entropy-browser.ts';

const PASSWORD = 'four unrelated wallet words';
const TEST_SCRYPT = { N: 1 << 10, r: 8, p: 1 };

test('browser entropy makes 32 bytes that are not stuck', () => {
  const a = randomSeed32();
  const b = randomSeed32();
  assert.equal(a.length, 32);
  assert.notDeepEqual(a, b);
});

test('a browser vault round-trips and matches the official address', async () => {
  const params = getParams('regtest');
  const words = newMnemonic();
  const file = await encryptVault(params, words, PASSWORD, TEST_SCRYPT);
  assert.equal(file.address, encodeAddress(params, keyFromMnemonic(words, 0).address));
  assert.equal(await decryptVault(file, PASSWORD), words);
  const opened = await unlockVault(params, file, PASSWORD);
  assert.equal(opened.address, file.address);
  opened.key.secretKey.fill(0);
  opened.key.backupSecretKey.fill(0);
});

test('a wrong password and a changed address both fail', async () => {
  const params = getParams('regtest');
  const words = newMnemonic();
  const file = await encryptVault(params, words, PASSWORD, TEST_SCRYPT);
  await assert.rejects(() => decryptVault(file, 'wrong password here'), WrongPasswordError);
  const tampered = validateKeystoreShape({ ...file, address: file.address.replace(/.$/, file.address.endsWith('q') ? 'p' : 'q') });
  await assert.rejects(() => decryptVault(tampered, PASSWORD), WrongPasswordError);
});

test('the browser vault and the official wallet file open each other', async () => {
  const params = getParams('regtest');
  const words = newMnemonic();
  const official = encryptKeystore(params, words, PASSWORD, TEST_SCRYPT);
  assert.equal(await decryptVault(official, PASSWORD), words);
  const browser = await encryptVault(params, words, PASSWORD, TEST_SCRYPT);
  assert.equal(decryptKeystore(browser, PASSWORD), words);
});
