import { ed25519 } from '@noble/curves/ed25519.js';
import { base58 } from '@scure/base';
import type { Bytes } from './types.ts';
import type { Params } from './params.ts';
import { tagged } from './hash.ts';
import { Writer, equal, utf8 } from './bytes.ts';
import { walletKeyFromSeed } from './keys.ts';
import { decodeAddress } from './address.ts';

// Ordinary launches in the reward era split the fixed supply:
// 95% issuer, 4% holder-reward vault, 1% treasury. Dust from integer division stays with the issuer.
export const TREASURY_SHARE = 100n;
export const REWARD_SHARE = 400n;
export const SHARE_BASE = 10_000n;
export const SOLANA_OWNER_BYTES = 32;
export const SOLANA_SIG_BYTES = 64;
export const MAX_REWARD_HOLDERS = 2000;
// Legendary (LGND) on Solana, the launchpad token at legendary.fun.
// The snapshot reads this mint. Native LMEOW on this chain, and the separate LMEOW token on Solana, are not the reward mint.
export const SOLANA_LEGENDARY_MINT = 'GPiHbgbvWbZHKQiVf1v8AupAuST3mqSv3zb2SBJULGND';
/** @deprecated Use SOLANA_LEGENDARY_MINT. Kept so older imports still resolve to the Legendary mint. */
export const SOLANA_LMEOW_MINT = SOLANA_LEGENDARY_MINT;

export interface LaunchSplit {
  issuer: bigint;
  treasury: bigint;
  rewards: bigint;
}

export interface OracleHolder {
  owner: Bytes;
  platformBalance: bigint;
}

export function launchSplit(supply: bigint): LaunchSplit {
  const treasury = (supply * TREASURY_SHARE) / SHARE_BASE;
  const rewards = (supply * REWARD_SHARE) / SHARE_BASE;
  return { issuer: supply - treasury - rewards, treasury, rewards };
}

// Strictly more than 0.05% of Legendary supply on Solana. 2000 * balance > supply.
export function qualifiesForReward(balance: bigint, solanaSupply: bigint): boolean {
  return solanaSupply > 0n && 2000n * balance > solanaSupply;
}

export function rewardEntitlement(vaultAtOpen: bigint, holderBalance: bigint, eligibleTotal: bigint): bigint {
  if (eligibleTotal <= 0n || vaultAtOpen <= 0n || holderBalance <= 0n) return 0n;
  return (vaultAtOpen * holderBalance) / eligibleTotal;
}

export function snapshotHolders(vault: bigint, supply: bigint, rows: OracleHolder[]): {
  holders: { address: Bytes; platformBalance: bigint; amount: bigint; claimed: boolean }[];
  eligibleTotal: bigint;
} {
  const qualified: OracleHolder[] = [];
  let eligibleTotal = 0n;
  const seen = new Set<string>();
  for (const row of rows) {
    const hex = Buffer.from(row.owner).toString('hex');
    if (seen.has(hex)) continue;
    seen.add(hex);
    if (!isSolanaOwner(row.owner)) continue;
    if (!qualifiesForReward(row.platformBalance, supply)) continue;
    qualified.push(row);
    eligibleTotal += row.platformBalance;
  }
  return {
    eligibleTotal,
    holders: qualified.map((row) => ({
      address: row.owner,
      platformBalance: row.platformBalance,
      amount: rewardEntitlement(vault, row.platformBalance, eligibleTotal),
      claimed: false,
    })),
  };
}

export function isSolanaOwner(owner: Bytes): boolean {
  if (owner.length !== SOLANA_OWNER_BYTES) return false;
  try {
    return ed25519.Point.fromBytes(owner).isTorsionFree();
  } catch {
    return false;
  }
}

export function encodeSolanaOwner(owner: Bytes): string {
  return base58.encode(owner);
}

export function decodeSolanaOwner(text: string): Bytes {
  const raw = base58.decode(text);
  if (raw.length !== SOLANA_OWNER_BYTES) throw new Error('Solana owner must be 32 bytes');
  return raw;
}

export function rewardClaimMessage(params: Params, tokenId: Bytes, payout: Bytes, amount: bigint, owner: Bytes): Bytes {
  return tagged(
    'LMEOW-SOL-CLAIM-v1',
    utf8(params.magic),
    tokenId,
    payout,
    new Writer().u64(amount).finish(),
    owner,
  );
}

// Both keys sign this once. Later claims pay the bound LMEOW address.
export function rewardBindMessage(params: Params, lmeow: Bytes, owner: Bytes): Bytes {
  return tagged('LMEOW-SOL-BIND-v1', utf8(params.magic), lmeow, owner);
}

export function signSolanaClaim(secret: Bytes, message: Bytes): Bytes {
  return ed25519.sign(message, secret);
}

export function verifySolanaClaim(owner: Bytes, message: Bytes, signature: Bytes): boolean {
  if (owner.length !== SOLANA_OWNER_BYTES || signature.length !== SOLANA_SIG_BYTES) return false;
  try {
    return ed25519.verify(signature, message, owner);
  } catch {
    return false;
  }
}

export function solanaKeyFromSeed(seed: Bytes): { secret: Bytes; owner: Bytes } {
  const secret = seed.length === 32 ? seed : seed.subarray(0, 32);
  return { secret, owner: ed25519.getPublicKey(secret) };
}

export function solanaOwnerFromSecret(secret: Bytes): Bytes {
  if (secret.length !== 32) throw new Error('Solana secret must be 32 bytes');
  return ed25519.getPublicKey(secret);
}

export function solanaSecretFromBase58(text: string): Bytes {
  const raw = base58.decode(text.trim());
  const secret = raw.length === 64 ? raw.subarray(0, 32) : raw;
  if (secret.length !== 32) throw new Error('Solana secret must be a 32-byte or 64-byte base58 key');
  return secret;
}

// Dev networks use a public test treasury key. Main leaves this unset until the owner names one.
export function tokenTreasuryAddress(params: Params): Bytes | undefined {
  if (params.tokenTreasuryHex) return decodeAddress(params, params.tokenTreasuryHex);
  if (!params.devKeys) return undefined;
  return walletKeyFromSeed(tagged('LMEOW-DEV-treasury', utf8(params.magic))).address;
}

// Dev networks use a public test oracle key. Main leaves this unset until the owner names one.
export function rewardOracleAddress(params: Params): Bytes | undefined {
  if (params.rewardOracleHex) return decodeAddress(params, params.rewardOracleHex);
  if (!params.devKeys) return undefined;
  return walletKeyFromSeed(tagged('LMEOW-DEV-reward-oracle', utf8(params.magic))).address;
}

export function rewardOracleKey(params: Params) {
  if (!params.devKeys) return undefined;
  return walletKeyFromSeed(tagged('LMEOW-DEV-reward-oracle', utf8(params.magic)));
}

export function rewardClaimKey(tokenIdHex: string, ownerHex: string): string {
  return `${tokenIdHex}:${ownerHex}`;
}

export function cloneReward(book: import('./types.ts').RewardBook): import('./types.ts').RewardBook {
  return {
    tokenId: book.tokenId,
    remaining: book.remaining,
    graduatedHeight: book.graduatedHeight,
    openHeight: book.openHeight,
    eligibleTotal: book.eligibleTotal,
    vaultAtOpen: book.vaultAtOpen,
    holders: book.holders.map((h) => ({
      address: h.address,
      platformBalance: h.platformBalance,
      amount: h.amount,
      claimed: h.claimed,
    })),
  };
}

export function sameOwner(a: Bytes, b: Bytes): boolean {
  return equal(a, b);
}
