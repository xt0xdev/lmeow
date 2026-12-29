import test from 'node:test';
import assert from 'node:assert/strict';
import { base58 } from '@scure/base';
import { encodeAddress } from '../core/address.ts';
import { getParams } from '../core/params.ts';
import { readDeposit, withdrawalOwner } from './deposit.ts';

const params = getParams('regtest');
const vault = 'VaultOwner111111111111111111111111111111111';
const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const address = encodeAddress(params, new Uint8Array(32).fill(7));
const signature = base58.encode(new Uint8Array(64).fill(9));

test('a finalized USDC credit with a LMEOW memo is a deposit', () => {
  const deposit = readDeposit(params, {
    meta: {
      err: null,
      preTokenBalances: [{ owner: vault, mint, uiTokenAmount: { amount: '1000000' } }],
      postTokenBalances: [{ owner: vault, mint, uiTokenAmount: { amount: '3500000' } }],
    },
    transaction: {
      signatures: [signature],
      message: { instructions: [{ program: 'spl-memo', parsed: 'LMEOW1 ' + address }] },
    },
  }, vault, mint);
  assert.ok(deposit);
  assert.equal(deposit.amount, 2500000n);
  assert.equal(deposit.lmeowAddress, address);
  assert.equal(deposit.mintId.length, 64);
});

test('a program deposit log names the LMEOW address', () => {
  const deposit = readDeposit(params, {
    meta: {
      err: null,
      preTokenBalances: [],
      postTokenBalances: [{ owner: vault, mint, uiTokenAmount: { amount: '1000000' } }],
      logMessages: ['Program log: LMEOW1 ' + address],
    },
    transaction: { signatures: [signature], message: { instructions: [] } },
  }, vault, mint);
  assert.ok(deposit);
  assert.equal(deposit.lmeowAddress, address);
});

test('a deposit without the LMEOW memo is ignored', () => {
  const deposit = readDeposit(params, {
    meta: {
      err: null,
      preTokenBalances: [],
      postTokenBalances: [{ owner: vault, mint, uiTokenAmount: { amount: '1000000' } }],
    },
    transaction: { signatures: [signature], message: { instructions: [] } },
  }, vault, mint);
  assert.equal(deposit, null);
});

test('a burn id names the Solana wallet in its first 32 bytes', () => {
  const owner = '11'.repeat(32) + '22'.repeat(32);
  const parsed = withdrawalOwner(owner);
  assert.ok(parsed);
  assert.equal(Buffer.from(parsed).toString('hex'), '11'.repeat(32));
  assert.equal(withdrawalOwner('00'.repeat(64)), null);
});
