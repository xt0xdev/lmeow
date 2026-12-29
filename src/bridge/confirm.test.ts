import test from 'node:test';
import assert from 'node:assert/strict';
import { LMEOW_CONFIRMATIONS_NEEDED, SOLANA_CONFIRMATIONS_NEEDED, readLmeowConfirmations, readSolanaConfirmations } from './confirm.ts';

test('a Solana deposit is ready only after it is finalized', () => {
  const processed = readSolanaConfirmations({ confirmationStatus: 'processed', confirmations: 0 });
  assert.equal(processed.ready, false);
  assert.equal(processed.confirmations, 0);
  const confirmed = readSolanaConfirmations({ confirmationStatus: 'confirmed', confirmations: 12 });
  assert.equal(confirmed.ready, false);
  assert.equal(confirmed.confirmations, 12);
  const finalized = readSolanaConfirmations({ confirmationStatus: 'finalized', confirmations: null });
  assert.equal(finalized.ready, true);
  assert.equal(finalized.confirmations, SOLANA_CONFIRMATIONS_NEEDED);
});

test('a LMEOW burn is ready only after the reorg limit', () => {
  assert.equal(readLmeowConfirmations(0, true).ready, false);
  assert.equal(readLmeowConfirmations(1, false).confirmations, 1);
  assert.equal(readLmeowConfirmations(LMEOW_CONFIRMATIONS_NEEDED - 1, false).ready, false);
  assert.equal(readLmeowConfirmations(LMEOW_CONFIRMATIONS_NEEDED, false).ready, true);
});
