import { fail } from './errors.ts';

// Uniswap v2 fee: 0.3%. amountIn * 997 / 1000 enters the curve.
export const FEE_NUMERATOR = 997n;
export const FEE_DENOMINATOR = 1000n;
export const FEE_COMPLEMENT = 3n; // 1000 - 997

// Permanently locked on the first deposit so a tiny first LP cannot
// inflate the share price and steal later deposits.
export const MINIMUM_LIQUIDITY = 1000n;

export function sqrt(value: bigint): bigint {
  if (value < 0n) fail('bad-amount', 'square root of a negative amount');
  if (value < 2n) return value;
  let z = value;
  let x = value / 2n + 1n;
  while (x < z) {
    z = x;
    x = (value / x + x) / 2n;
  }
  return z;
}

export function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

// Output of an exact-in swap. Division floors, so the trader never
// receives a fraction of a unit the pool would have kept.
export function getAmountOut(amountIn: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountIn <= 0n) fail('bad-amount', 'swap input must be positive');
  if (reserveIn <= 0n || reserveOut <= 0n) fail('insufficient-liquidity', 'pool has no liquidity');
  const amountInWithFee = amountIn * FEE_NUMERATOR;
  const numerator = amountInWithFee * reserveOut;
  const denominator = reserveIn * FEE_DENOMINATOR + amountInWithFee;
  return numerator / denominator;
}

// Input needed for an exact-out swap. Division floors, then one unit is
// added so the pool is paid at least the amount the curve requires.
export function getAmountIn(amountOut: bigint, reserveIn: bigint, reserveOut: bigint): bigint {
  if (amountOut <= 0n) fail('bad-amount', 'swap output must be positive');
  if (reserveIn <= 0n || reserveOut <= 0n) fail('insufficient-liquidity', 'pool has no liquidity');
  if (amountOut >= reserveOut) fail('insufficient-liquidity', 'swap output exceeds the reserve');
  const numerator = reserveIn * amountOut * FEE_DENOMINATOR;
  const denominator = (reserveOut - amountOut) * FEE_NUMERATOR;
  return numerator / denominator + 1n;
}

// After a swap the fee-adjusted product must not fall. This is the
// Uniswap v2 K check written with the 0.3% fee.
export function kHolds(
  balance0: bigint,
  balance1: bigint,
  amount0In: bigint,
  amount1In: bigint,
  reserve0: bigint,
  reserve1: bigint,
): boolean {
  const adjusted0 = balance0 * FEE_DENOMINATOR - amount0In * FEE_COMPLEMENT;
  const adjusted1 = balance1 * FEE_DENOMINATOR - amount1In * FEE_COMPLEMENT;
  const left = adjusted0 * adjusted1;
  const right = reserve0 * reserve1 * FEE_DENOMINATOR * FEE_DENOMINATOR;
  return left >= right;
}
