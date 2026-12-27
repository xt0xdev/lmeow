import type { Bytes, Pool } from './types.ts';
import { ConsensusError } from './errors.ts';

const FEE_NUM = 997n;
const FEE_DEN = 1000n;
const MAX_U64 = (1n << 64n) - 1n;

function fail(code: string, message: string): never {
  throw new ConsensusError(code, message);
}

export function isqrt(n: bigint): bigint {
  if (n < 0n) fail('bad-pool', 'square root of a negative number');
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) >> 1n;
  while (y < x) {
    x = y;
    y = (x + n / x) >> 1n;
  }
  return x;
}

function fitU64(n: bigint, what: string): bigint {
  if (n < 0n || n > MAX_U64) fail('amount-overflow', `${what} does not fit in u64`);
  return n;
}

export function quoteSwap(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountIn <= 0n) fail('zero-amount', 'swap amount must be above zero');
  if (reserveIn <= 0n || reserveOut <= 0n) fail('empty-pool', 'the pool has no liquidity');
  const inWithFee = amountIn * FEE_NUM;
  const out = (inWithFee * reserveOut) / (reserveIn * FEE_DEN + inWithFee);
  if (out <= 0n) fail('dust-swap', 'the swap would pay out nothing');
  if (out >= reserveOut) fail('empty-pool', 'the swap would empty the pool');
  return out;
}

export function quoteAdd(pool: Pool | undefined, lmeowOffered: bigint, tokenOffered: bigint): { lmeow: bigint; token: bigint; lp: bigint } {
  if (lmeowOffered <= 0n || tokenOffered <= 0n) fail('zero-amount', 'liquidity needs LMEOW and tokens');
  if (!pool) {
    const lp = isqrt(lmeowOffered * tokenOffered);
    if (lp <= 0n) fail('dust-pool', 'the first liquidity is too small');
    return { lmeow: lmeowOffered, token: tokenOffered, lp };
  }
  if (pool.lmeow <= 0n || pool.token <= 0n || pool.lpSupply <= 0n) fail('empty-pool', 'the pool has no liquidity');
  const tokenNeeded = (lmeowOffered * pool.token) / pool.lmeow;
  if (tokenNeeded > 0n && tokenNeeded <= tokenOffered) {
    const lp = (lmeowOffered * pool.lpSupply) / pool.lmeow;
    if (lp <= 0n) fail('dust-pool', 'that deposit would mint no LP');
    return { lmeow: lmeowOffered, token: tokenNeeded, lp };
  }
  const lmeowNeeded = (tokenOffered * pool.lmeow) / pool.token;
  if (lmeowNeeded <= 0n || lmeowNeeded > lmeowOffered) fail('bad-liquidity', 'the deposit does not match the pool ratio');
  const lp = (tokenOffered * pool.lpSupply) / pool.token;
  if (lp <= 0n) fail('dust-pool', 'that deposit would mint no LP');
  return { lmeow: lmeowNeeded, token: tokenOffered, lp };
}

export function quoteRemove(pool: Pool, lp: bigint): { lmeow: bigint; token: bigint } {
  if (lp <= 0n) fail('zero-amount', 'LP amount must be above zero');
  if (pool.lpSupply <= 0n || lp > pool.lpSupply) fail('insufficient-lp', 'not enough LP tokens');
  const lmeow = (lp * pool.lmeow) / pool.lpSupply;
  const token = (lp * pool.token) / pool.lpSupply;
  if (lmeow <= 0n || token <= 0n) fail('dust-pool', 'that burn would pay out nothing');
  return { lmeow, token };
}

export function poolAfterAdd(tokenId: Bytes, pool: Pool | undefined, add: { lmeow: bigint; token: bigint; lp: bigint }): Pool {
  const next: Pool = pool
    ? { tokenId, lmeow: pool.lmeow + add.lmeow, token: pool.token + add.token, lpSupply: pool.lpSupply + add.lp }
    : { tokenId, lmeow: add.lmeow, token: add.token, lpSupply: add.lp };
  fitU64(next.lmeow, 'pool LMEOW');
  fitU64(next.token, 'pool token');
  fitU64(next.lpSupply, 'LP supply');
  return next;
}

export function poolAfterSwap(pool: Pool, side: number, amountIn: bigint, amountOut: bigint): Pool {
  const next = side === 0
    ? { ...pool, lmeow: pool.lmeow + amountIn, token: pool.token - amountOut }
    : { ...pool, token: pool.token + amountIn, lmeow: pool.lmeow - amountOut };
  fitU64(next.lmeow, 'pool LMEOW');
  fitU64(next.token, 'pool token');
  return next;
}

export function poolAfterRemove(pool: Pool, lp: bigint, out: { lmeow: bigint; token: bigint }): Pool | undefined {
  const next: Pool = {
    tokenId: pool.tokenId,
    lmeow: pool.lmeow - out.lmeow,
    token: pool.token - out.token,
    lpSupply: pool.lpSupply - lp,
  };
  if (next.lpSupply === 0n) return undefined;
  return next;
}
