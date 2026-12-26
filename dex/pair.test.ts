import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LMEOW, TOKEN_ID_BYTES, poolId, tokenAsset } from './assets.ts';
import { DexError } from './errors.ts';
import { FEE_DENOMINATOR, FEE_NUMERATOR, MINIMUM_LIQUIDITY, getAmountOut, sqrt } from './math.ts';
import {
  burn,
  createTokenLmeowPool,
  lpBalance,
  mint,
  quoteSwap,
  swap,
} from './pair.ts';

const tokenId = new Uint8Array(TOKEN_ID_BYTES).fill(0x11);
const alice = new Uint8Array(32).fill(0xa1);
const bob = new Uint8Array(32).fill(0xb2);
const token = tokenAsset(tokenId);

function rejects(code: string, fn: () => unknown) {
  assert.throws(fn, (e: unknown) => e instanceof DexError && e.code === code, `expected ${code}`);
}

function fundedPool(lmeow = 1_000_000n, tokens = 1_000_000n) {
  const pool = createTokenLmeowPool(tokenId);
  mint(pool, alice, lmeow, tokens);
  return pool;
}

test('pool id uses the 32-byte token id and native LMEOW as quote', () => {
  const pool = createTokenLmeowPool(tokenId);
  assert.equal(pool.id, poolId(tokenId, LMEOW));
  assert.equal(TOKEN_ID_BYTES, 32);
  assert.equal(pool.asset0.kind, 'lmeow');
  assert.equal(pool.asset1.kind, 'token');
});

test('add liquidity: first deposit locks MINIMUM_LIQUIDITY and mints the rest', () => {
  const pool = createTokenLmeowPool(tokenId);
  const amount0 = 10_000n;
  const amount1 = 40_000n;
  const result = mint(pool, alice, amount0, amount1);

  const expectedTotal = sqrt(amount0 * amount1);
  assert.equal(expectedTotal, 20_000n);
  assert.equal(result.liquidity, expectedTotal - MINIMUM_LIQUIDITY);
  assert.equal(pool.lockedLiquidity, MINIMUM_LIQUIDITY);
  assert.equal(pool.totalSupply, expectedTotal);
  assert.equal(lpBalance(pool, alice), expectedTotal - MINIMUM_LIQUIDITY);
  assert.equal(pool.reserve0, amount0);
  assert.equal(pool.reserve1, amount1);
});

test('add liquidity: later deposit mints shares proportional to reserves, rounded down', () => {
  const pool = fundedPool(10_000n, 10_000n);
  const supplyBefore = pool.totalSupply;
  const result = mint(pool, bob, 1_000n, 1_000n);
  const expected = (1_000n * supplyBefore) / 10_000n;
  assert.equal(result.liquidity, expected);
  assert.equal(lpBalance(pool, bob), expected);
  assert.equal(pool.reserve0, 11_000n);
  assert.equal(pool.reserve1, 11_000n);
});

test('add liquidity: unbalanced deposit mints from the scarcer side', () => {
  const pool = fundedPool(10_000n, 10_000n);
  const supplyBefore = pool.totalSupply;
  const result = mint(pool, bob, 2_000n, 1_000n);
  const from0 = (2_000n * supplyBefore) / 10_000n;
  const from1 = (1_000n * supplyBefore) / 10_000n;
  assert.equal(result.liquidity, from1);
  assert.ok(from1 < from0);
});

test('remove liquidity: burn returns a pro-rata share of both reserves, rounded down', () => {
  const pool = fundedPool(10_000n, 20_000n);
  const shares = lpBalance(pool, alice);
  const burnShares = shares / 2n;
  const supplyBefore = pool.totalSupply;
  const reserve0Before = pool.reserve0;
  const reserve1Before = pool.reserve1;

  const result = burn(pool, alice, burnShares);
  assert.equal(result.amount0, (burnShares * reserve0Before) / supplyBefore);
  assert.equal(result.amount1, (burnShares * reserve1Before) / supplyBefore);
  assert.equal(pool.reserve0, reserve0Before - result.amount0);
  assert.equal(pool.reserve1, reserve1Before - result.amount1);
  assert.equal(lpBalance(pool, alice), shares - burnShares);
  assert.equal(pool.lockedLiquidity, MINIMUM_LIQUIDITY);
});

test('first-deposit lock: provider cannot burn the locked shares, and a tiny first deposit fails', () => {
  const pool = createTokenLmeowPool(tokenId);
  mint(pool, alice, 10_000n, 10_000n);
  const owned = lpBalance(pool, alice);
  assert.equal(owned, 10_000n - MINIMUM_LIQUIDITY);

  burn(pool, alice, owned);
  assert.equal(lpBalance(pool, alice), 0n);
  assert.equal(pool.totalSupply, MINIMUM_LIQUIDITY);
  assert.equal(pool.lockedLiquidity, MINIMUM_LIQUIDITY);
  assert.ok(pool.reserve0 > 0n && pool.reserve1 > 0n);
  rejects('insufficient-lp', () => burn(pool, alice, 1n));

  const tiny = createTokenLmeowPool(tokenId);
  rejects('insufficient-liquidity-minted', () => mint(tiny, alice, 10n, 10n));
  rejects('insufficient-liquidity-minted', () => mint(tiny, alice, 31n, 32n));
});

test('swap both directions follows the constant-product quote', () => {
  const pool = fundedPool(1_000_000n, 2_000_000n);

  const lmeowIn = 10_000n;
  const tokenOutQuoted = quoteSwap(pool, LMEOW, lmeowIn);
  const first = swap(pool, LMEOW, lmeowIn, tokenOutQuoted);
  assert.equal(first.amountOut, tokenOutQuoted);
  assert.equal(first.assetOut.kind, 'token');
  assert.equal(pool.reserve0, 1_010_000n);
  assert.equal(pool.reserve1, 2_000_000n - tokenOutQuoted);

  const tokenIn = 5_000n;
  const lmeowOutQuoted = quoteSwap(pool, token, tokenIn);
  const second = swap(pool, token, tokenIn, lmeowOutQuoted);
  assert.equal(second.amountOut, lmeowOutQuoted);
  assert.equal(second.assetOut.kind, 'lmeow');
  assert.equal(pool.reserve1, 2_000_000n - tokenOutQuoted + tokenIn);
  assert.equal(pool.reserve0, 1_010_000n - lmeowOutQuoted);
});

test('fee: 0.3% stays in the pool and the trader receives less than a feeless quote', () => {
  const reserveIn = 1_000_000n;
  const reserveOut = 1_000_000n;
  const amountIn = 1_000n;
  const withFee = getAmountOut(amountIn, reserveIn, reserveOut);
  const feeless = (amountIn * reserveOut) / (reserveIn + amountIn);
  assert.ok(withFee < feeless);

  const amountInWithFee = amountIn * FEE_NUMERATOR;
  const expected =
    (amountInWithFee * reserveOut) / (reserveIn * FEE_DENOMINATOR + amountInWithFee);
  assert.equal(withFee, expected);

  const pool = fundedPool(reserveIn, reserveOut);
  const kBefore = pool.reserve0 * pool.reserve1;
  swap(pool, LMEOW, amountIn, 1n);
  const kAfter = pool.reserve0 * pool.reserve1;
  assert.ok(kAfter > kBefore);
});

test('slippage bound: swap fails when output is below minAmountOut, and succeeds at the quote', () => {
  const pool = fundedPool(1_000_000n, 1_000_000n);
  const amountIn = 1_000n;
  const quoted = quoteSwap(pool, LMEOW, amountIn);

  rejects('slippage', () => swap(pool, LMEOW, amountIn, quoted + 1n));
  assert.equal(pool.reserve0, 1_000_000n);
  assert.equal(pool.reserve1, 1_000_000n);

  const filled = swap(pool, LMEOW, amountIn, quoted);
  assert.equal(filled.amountOut, quoted);
});

test('swap math rounds output down in the pool favor', () => {
  // 1000 * 997 * 1000 / (1000 * 1000 + 1000 * 997) = 99700000 / 1099700
  // = 90.661... which floors to 90.
  assert.equal(getAmountOut(100n, 1_000n, 1_000n), 90n);

  const pool = fundedPool(10_000n, 10_000n);
  const quoted = getAmountOut(100n, 10_000n, 10_000n);
  const raw = (100n * 997n * 10_000n) / (10_000n * 1000n + 100n * 997n);
  assert.equal(quoted, raw);
  const result = swap(pool, LMEOW, 100n, 0n);
  assert.equal(result.amountOut, quoted);
  assert.equal(pool.reserve1, 10_000n - quoted);
});
