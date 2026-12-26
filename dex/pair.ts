import {
  ACCOUNT_ID_BYTES,
  LMEOW,
  accountKey,
  assetKey,
  assetsEqual,
  cloneAsset,
  orderAssets,
  poolId,
  tokenAsset,
  type Asset,
} from './assets.ts';
import { fail } from './errors.ts';
import { MINIMUM_LIQUIDITY, getAmountOut, kHolds, minBig, sqrt } from './math.ts';

export interface Pool {
  readonly id: string;
  readonly asset0: Asset;
  readonly asset1: Asset;
  reserve0: bigint;
  reserve1: bigint;
  totalSupply: bigint;
  lockedLiquidity: bigint;
  lpBalances: Map<string, bigint>;
}

export interface MintResult {
  liquidity: bigint;
  amount0: bigint;
  amount1: bigint;
}

export interface BurnResult {
  amount0: bigint;
  amount1: bigint;
}

export interface SwapResult {
  amountIn: bigint;
  amountOut: bigint;
  assetIn: Asset;
  assetOut: Asset;
}

export function createPool(assetA: Asset, assetB: Asset): Pool {
  const [asset0, asset1] = orderAssets(assetA, assetB);
  const id =
    asset0.kind === 'token' && asset1.kind === 'lmeow'
      ? poolId(asset0.id, LMEOW)
      : asset1.kind === 'token' && asset0.kind === 'lmeow'
        ? poolId(asset1.id, LMEOW)
        : `${assetKey(asset0)}/${assetKey(asset1)}`;
  return {
    id,
    asset0,
    asset1,
    reserve0: 0n,
    reserve1: 0n,
    totalSupply: 0n,
    lockedLiquidity: 0n,
    lpBalances: new Map(),
  };
}

export function createTokenLmeowPool(tokenId: Uint8Array): Pool {
  return createPool(tokenAsset(tokenId), LMEOW);
}

export function clonePool(pool: Pool): Pool {
  return {
    id: pool.id,
    asset0: cloneAsset(pool.asset0),
    asset1: cloneAsset(pool.asset1),
    reserve0: pool.reserve0,
    reserve1: pool.reserve1,
    totalSupply: pool.totalSupply,
    lockedLiquidity: pool.lockedLiquidity,
    lpBalances: new Map(pool.lpBalances),
  };
}

export function lpBalance(pool: Pool, owner: Uint8Array): bigint {
  return pool.lpBalances.get(accountKey(owner)) ?? 0n;
}

function requireOwner(owner: Uint8Array): string {
  if (owner.length !== ACCOUNT_ID_BYTES) {
    fail('bad-account', `account id must be ${ACCOUNT_ID_BYTES} bytes`);
  }
  return accountKey(owner);
}

function creditLp(pool: Pool, owner: string, amount: bigint): void {
  pool.lpBalances.set(owner, (pool.lpBalances.get(owner) ?? 0n) + amount);
}

function debitLp(pool: Pool, owner: string, amount: bigint): void {
  const have = pool.lpBalances.get(owner) ?? 0n;
  if (have < amount) fail('insufficient-lp', 'not enough LP shares');
  const left = have - amount;
  if (left === 0n) pool.lpBalances.delete(owner);
  else pool.lpBalances.set(owner, left);
}

function sideOf(pool: Pool, asset: Asset): 0 | 1 {
  if (assetsEqual(asset, pool.asset0)) return 0;
  if (assetsEqual(asset, pool.asset1)) return 1;
  fail('bad-asset', 'asset is not in this pool');
}

// Deposit amount0 of asset0 and amount1 of asset1. Unbalanced deposits
// still enter the pool; minted shares follow the scarcer side, and the
// extra stays as a donation, matching the Uniswap v2 mint rule.
export function mint(pool: Pool, owner: Uint8Array, amount0: bigint, amount1: bigint): MintResult {
  if (amount0 <= 0n || amount1 <= 0n) fail('bad-amount', 'both deposit amounts must be positive');
  const who = requireOwner(owner);

  let liquidity: bigint;
  let locked = pool.lockedLiquidity;
  let supply = pool.totalSupply;
  if (supply === 0n) {
    const root = sqrt(amount0 * amount1);
    if (root <= MINIMUM_LIQUIDITY) {
      fail('insufficient-liquidity-minted', 'first deposit is too small to lock minimum liquidity');
    }
    liquidity = root - MINIMUM_LIQUIDITY;
    locked = MINIMUM_LIQUIDITY;
    supply = MINIMUM_LIQUIDITY;
  } else {
    if (pool.reserve0 <= 0n || pool.reserve1 <= 0n) {
      fail('insufficient-liquidity', 'pool has no liquidity');
    }
    liquidity = minBig(
      (amount0 * supply) / pool.reserve0,
      (amount1 * supply) / pool.reserve1,
    );
  }

  if (liquidity <= 0n) fail('insufficient-liquidity-minted', 'deposit minted zero LP shares');

  pool.reserve0 += amount0;
  pool.reserve1 += amount1;
  pool.lockedLiquidity = locked;
  pool.totalSupply = supply + liquidity;
  creditLp(pool, who, liquidity);
  return { liquidity, amount0, amount1 };
}

export function burn(pool: Pool, owner: Uint8Array, liquidity: bigint): BurnResult {
  if (liquidity <= 0n) fail('bad-amount', 'burn amount must be positive');
  if (pool.totalSupply <= 0n) fail('insufficient-liquidity', 'pool has no liquidity');
  const who = requireOwner(owner);
  const have = pool.lpBalances.get(who) ?? 0n;
  if (have < liquidity) fail('insufficient-lp', 'not enough LP shares');

  // Floor division: the provider never withdraws a fraction the pool
  // would have to invent.
  const amount0 = (liquidity * pool.reserve0) / pool.totalSupply;
  const amount1 = (liquidity * pool.reserve1) / pool.totalSupply;
  if (amount0 <= 0n || amount1 <= 0n) {
    fail('insufficient-liquidity-burned', 'burn returned zero of one asset');
  }

  debitLp(pool, who, liquidity);
  pool.reserve0 -= amount0;
  pool.reserve1 -= amount1;
  pool.totalSupply -= liquidity;
  return { amount0, amount1 };
}

export function quoteSwap(pool: Pool, assetIn: Asset, amountIn: bigint): bigint {
  const side = sideOf(pool, assetIn);
  const reserveIn = side === 0 ? pool.reserve0 : pool.reserve1;
  const reserveOut = side === 0 ? pool.reserve1 : pool.reserve0;
  return getAmountOut(amountIn, reserveIn, reserveOut);
}

// Exact-in swap. minAmountOut is required so a later settlement
// transaction can refuse a fill that miner ordering made worse.
export function swap(
  pool: Pool,
  assetIn: Asset,
  amountIn: bigint,
  minAmountOut: bigint,
): SwapResult {
  if (minAmountOut < 0n) fail('bad-amount', 'minimum output cannot be negative');
  const side = sideOf(pool, assetIn);
  const amountOut = quoteSwap(pool, assetIn, amountIn);
  if (amountOut <= 0n) fail('insufficient-output', 'swap output is zero');
  if (amountOut < minAmountOut) fail('slippage', 'swap output is below the minimum');

  const reserveOut = side === 0 ? pool.reserve1 : pool.reserve0;
  if (amountOut >= reserveOut) fail('insufficient-liquidity', 'swap would empty the output reserve');

  const reserve0Before = pool.reserve0;
  const reserve1Before = pool.reserve1;
  const reserve0After = side === 0 ? reserve0Before + amountIn : reserve0Before - amountOut;
  const reserve1After = side === 1 ? reserve1Before + amountIn : reserve1Before - amountOut;
  const amount0In = side === 0 ? amountIn : 0n;
  const amount1In = side === 1 ? amountIn : 0n;
  if (!kHolds(reserve0After, reserve1After, amount0In, amount1In, reserve0Before, reserve1Before)) {
    fail('k', 'swap broke the constant-product invariant');
  }

  pool.reserve0 = reserve0After;
  pool.reserve1 = reserve1After;

  return {
    amountIn,
    amountOut,
    assetIn: cloneAsset(assetIn),
    assetOut: cloneAsset(side === 0 ? pool.asset1 : pool.asset0),
  };
}
