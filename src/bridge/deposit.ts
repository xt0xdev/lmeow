// Reads a finalized Solana transaction and decides whether it is a USDC deposit
// for the LMEOW bridge. The mint id is the 64-byte Solana signature.
import { base58 } from '@scure/base';
import { decodeAddress } from '../core/address.ts';
import type { Params } from '../core/params.ts';

export const SOLANA_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const MEMO_PREFIX = 'LMEOW1 ';

export interface Deposit {
  signature: string;
  mintId: Uint8Array;
  amount: bigint;
  lmeowAddress: string;
}

interface TokenBalance {
  accountIndex?: number;
  mint?: string;
  owner?: string;
  uiTokenAmount?: { amount?: string };
}

interface ParsedTx {
  meta?: {
    err?: unknown;
    preTokenBalances?: TokenBalance[];
    postTokenBalances?: TokenBalance[];
    logMessages?: string[];
  } | null;
  transaction?: {
    signatures?: string[];
    message?: { instructions?: Array<{ program?: string; parsed?: unknown; programId?: string }> };
  };
}

function amountOf(rows: TokenBalance[] | undefined, owner: string, mint: string): bigint {
  let total = 0n;
  for (const row of rows ?? []) {
    if (row.owner === owner && row.mint === mint && row.uiTokenAmount?.amount) total += BigInt(row.uiTokenAmount.amount);
  }
  return total;
}

function memoText(tx: ParsedTx): string {
  for (const ix of tx.transaction?.message?.instructions ?? []) {
    if (ix.program === 'spl-memo' && typeof ix.parsed === 'string') return ix.parsed;
  }
  for (const line of tx.meta?.logMessages ?? []) {
    const match = /Memo \(len \d+\): "(.*)"\s*$/.exec(line);
    if (match) return match[1];
    const program = /Program log: (LMEOW1 .+)\s*$/.exec(line);
    if (program) return program[1];
  }
  return '';
}

export function signatureBytes(signature: string): Uint8Array {
  const raw = base58.decode(signature);
  if (raw.length !== 64) throw new Error('a Solana signature must be 64 bytes');
  return raw;
}

export function readDeposit(params: Params, tx: ParsedTx, vaultOwner: string, usdcMint = SOLANA_USDC_MINT): Deposit | null {
  if (!tx.meta || tx.meta.err) return null;
  const signature = tx.transaction?.signatures?.[0];
  if (!signature) return null;
  const before = amountOf(tx.meta.preTokenBalances, vaultOwner, usdcMint);
  const after = amountOf(tx.meta.postTokenBalances, vaultOwner, usdcMint);
  if (after <= before) return null;
  const memo = memoText(tx).trim();
  if (!memo.startsWith(MEMO_PREFIX)) return null;
  const lmeowAddress = memo.slice(MEMO_PREFIX.length).trim();
  try {
    decodeAddress(params, lmeowAddress);
  } catch {
    return null;
  }
  return {
    signature,
    mintId: signatureBytes(signature),
    amount: after - before,
    lmeowAddress,
  };
}

export function withdrawalOwner(burnIdHex: string): Uint8Array | null {
  if (!/^[0-9a-f]{128}$/.test(burnIdHex)) return null;
  const owner = Buffer.from(burnIdHex.slice(0, 64), 'hex');
  if (owner.length !== 32 || owner.every((byte) => byte === 0)) return null;
  return new Uint8Array(owner);
}
