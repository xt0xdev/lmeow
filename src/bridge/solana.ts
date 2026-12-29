// Solana JSON-RPC helpers for the USDC bridge. A vault secret is read from a
// file or the environment and is never written to the status file or the log.
import { createHash } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import { base58 } from '@scure/base';
import { SOLANA_USDC_MINT } from './deposit.ts';

const TOKEN_PROGRAM = base58.decode('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');
const ATA_PROGRAM = base58.decode('ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');
const SYSTEM_PROGRAM = new Uint8Array(32);

export async function solanaRpc(url: string, method: string, params: unknown[]): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
  if (!res.ok || body.error) throw new Error(body.error?.message || `Solana RPC ${method} failed`);
  return body.result;
}

function onCurve(bytes: Uint8Array): boolean {
  try {
    ed25519.Point.fromBytes(bytes);
    return true;
  } catch {
    return false;
  }
}

export function associatedTokenAddress(owner: Uint8Array, mint: Uint8Array): Uint8Array {
  for (let bump = 255; bump >= 0; bump--) {
    const hash = createHash('sha256')
      .update(owner)
      .update(TOKEN_PROGRAM)
      .update(mint)
      .update(Uint8Array.of(bump))
      .update(ATA_PROGRAM)
      .update(Buffer.from('ProgramDerivedAddress'))
      .digest();
    if (!onCurve(hash)) return new Uint8Array(hash);
  }
  throw new Error('could not derive the vault token account');
}

function compact(n: number): Uint8Array {
  const out: number[] = [];
  let value = n;
  for (;;) {
    let byte = value & 0x7f;
    value >>= 7;
    if (value) out.push(byte | 0x80);
    else {
      out.push(byte);
      return Uint8Array.from(out);
    }
  }
}

function message(keys: Uint8Array[], header: [number, number, number], blockhash: Uint8Array, instructions: { program: number; accounts: number[]; data: Uint8Array }[]): Uint8Array {
  const parts: Uint8Array[] = [Uint8Array.from(header), compact(keys.length), ...keys, blockhash, compact(instructions.length)];
  for (const ix of instructions) {
    parts.push(Uint8Array.of(ix.program), compact(ix.accounts.length), Uint8Array.from(ix.accounts), compact(ix.data.length), ix.data);
  }
  const size = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export async function releaseUsdc(opts: {
  rpcUrl: string;
  secret: Uint8Array;
  destinationOwner: Uint8Array;
  amount: bigint;
  usdcMint?: string;
}): Promise<string> {
  const mint = base58.decode(opts.usdcMint || SOLANA_USDC_MINT);
  const owner = ed25519.getPublicKey(opts.secret);
  const source = associatedTokenAddress(owner, mint);
  const dest = associatedTokenAddress(opts.destinationOwner, mint);
  const destInfo = (await solanaRpc(opts.rpcUrl, 'getAccountInfo', [base58.encode(dest), { encoding: 'base64' }])) as { value: unknown };
  const blockhash = base58.decode(((await solanaRpc(opts.rpcUrl, 'getLatestBlockhash', [{ commitment: 'finalized' }])) as { value: { blockhash: string } }).value.blockhash);

  const keys = [owner, source, dest, opts.destinationOwner, mint, TOKEN_PROGRAM, ATA_PROGRAM, SYSTEM_PROGRAM];
  const instructions: { program: number; accounts: number[]; data: Uint8Array }[] = [];
  if (!destInfo?.value) {
    instructions.push({ program: 6, accounts: [0, 2, 3, 4, 7, 5], data: new Uint8Array(0) });
  }
  const data = new Uint8Array(10);
  data[0] = 12;
  new DataView(data.buffer).setBigUint64(1, opts.amount, true);
  data[9] = 6;
  instructions.push({ program: 5, accounts: [1, 4, 2, 0], data });

  const body = message(keys, [1, 0, 5], blockhash, instructions);
  const signature = ed25519.sign(body, opts.secret);
  const tx = new Uint8Array(1 + 64 + body.length);
  tx[0] = 1;
  tx.set(signature, 1);
  tx.set(body, 65);
  return (await solanaRpc(opts.rpcUrl, 'sendTransaction', [Buffer.from(tx).toString('base64'), { encoding: 'base64', skipPreflight: false }])) as string;
}

export function vaultOwnerFromSecret(secret: Uint8Array): string {
  return base58.encode(ed25519.getPublicKey(secret));
}

export function vaultUsdcAccount(owner: string, usdcMint = SOLANA_USDC_MINT): string {
  return base58.encode(associatedTokenAddress(base58.decode(owner), base58.decode(usdcMint)));
}

async function accountExists(rpcUrl: string, address: string): Promise<boolean> {
  const info = (await solanaRpc(rpcUrl, 'getAccountInfo', [address, { encoding: 'base64', commitment: 'confirmed' }])) as { value: unknown };
  return Boolean(info?.value);
}

function unsignedTx(body: Uint8Array): Uint8Array {
  const tx = new Uint8Array(1 + 64 + body.length);
  tx[0] = 1;
  tx.set(body, 65);
  return tx;
}

export async function signatureStatus(rpcUrl: string, signature: string): Promise<{
  confirmations?: number | null;
  confirmationStatus?: string | null;
  err?: unknown;
} | null> {
  const result = (await solanaRpc(rpcUrl, 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }])) as {
    value?: Array<{ confirmations?: number | null; confirmationStatus?: string | null; err?: unknown } | null>;
  };
  return result.value?.[0] ?? null;
}

export async function buildDepositTransaction(opts: {
  rpcUrl: string;
  payer: string;
  vaultOwner: string;
  amount: bigint;
  memo: string;
  usdcMint?: string;
}): Promise<{ transaction: string; vaultAta: string; userAta: string; memo: string }> {
  if (opts.amount <= 0n) throw new Error('enter a USDC amount');
  const mintText = opts.usdcMint || SOLANA_USDC_MINT;
  const mint = base58.decode(mintText);
  const payer = base58.decode(opts.payer);
  const vaultOwner = base58.decode(opts.vaultOwner);
  if (payer.length !== 32 || vaultOwner.length !== 32) throw new Error('Solana addresses must be 32 bytes');
  const userAta = associatedTokenAddress(payer, mint);
  const vaultAta = associatedTokenAddress(vaultOwner, mint);
  const userAtaText = base58.encode(userAta);
  const vaultAtaText = base58.encode(vaultAta);
  if (!(await accountExists(opts.rpcUrl, userAtaText))) throw new Error('this Solana wallet has no USDC account');
  if (!(await accountExists(opts.rpcUrl, vaultAtaText))) throw new Error('the vault USDC account is not created yet');
  const blockhash = base58.decode(((await solanaRpc(opts.rpcUrl, 'getLatestBlockhash', [{ commitment: 'confirmed' }])) as { value: { blockhash: string } }).value.blockhash);
  const memoProgram = base58.decode('MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr');
  const keys = [payer, userAta, vaultAta, mint, TOKEN_PROGRAM, memoProgram];
  const transfer = new Uint8Array(10);
  transfer[0] = 12;
  new DataView(transfer.buffer).setBigUint64(1, opts.amount, true);
  transfer[9] = 6;
  const body = message(keys, [1, 0, 3], blockhash, [
    { program: 4, accounts: [1, 3, 2, 0], data: transfer },
    { program: 5, accounts: [], data: new TextEncoder().encode(opts.memo) },
  ]);
  return {
    transaction: base58.encode(unsignedTx(body)),
    vaultAta: vaultAtaText,
    userAta: userAtaText,
    memo: opts.memo,
  };
}

export async function ensureVaultAta(opts: { rpcUrl: string; secret: Uint8Array; usdcMint?: string }): Promise<string> {
  const mint = base58.decode(opts.usdcMint || SOLANA_USDC_MINT);
  const owner = ed25519.getPublicKey(opts.secret);
  const ata = associatedTokenAddress(owner, mint);
  const ataText = base58.encode(ata);
  if (await accountExists(opts.rpcUrl, ataText)) return ataText;
  const blockhash = base58.decode(((await solanaRpc(opts.rpcUrl, 'getLatestBlockhash', [{ commitment: 'finalized' }])) as { value: { blockhash: string } }).value.blockhash);
  const keys = [owner, ata, mint, SYSTEM_PROGRAM, TOKEN_PROGRAM, ATA_PROGRAM];
  const body = message(keys, [1, 0, 4], blockhash, [{ program: 5, accounts: [0, 1, 0, 2, 3, 4], data: new Uint8Array(0) }]);
  const signature = ed25519.sign(body, opts.secret);
  const tx = unsignedTx(body);
  tx.set(signature, 1);
  await solanaRpc(opts.rpcUrl, 'sendTransaction', [Buffer.from(tx).toString('base64'), { encoding: 'base64', skipPreflight: false }]);
  return ataText;
}

export async function usdcBalance(rpcUrl: string, owner: string, usdcMint: string): Promise<{ amount: string; decimals: number; ata: string }> {
  const ata = vaultUsdcAccount(owner, usdcMint);
  try {
    const bal = (await solanaRpc(rpcUrl, 'getTokenAccountBalance', [ata, { commitment: 'confirmed' }])) as { value?: { amount?: string; decimals?: number } };
    return { amount: String(bal.value?.amount || '0'), decimals: Number(bal.value?.decimals ?? 6), ata };
  } catch {
    return { amount: '0', decimals: 6, ata };
  }
}

export async function submitSignedTransaction(rpcUrl: string, transaction: string, encoding: 'base58' | 'base64' = 'base58'): Promise<string> {
  const raw = encoding === 'base64' ? Buffer.from(transaction, 'base64') : base58.decode(transaction);
  if (raw.length < 65 || raw.length > 1232) throw new Error('signed Solana transaction is the wrong size');
  if (raw[0] < 1) throw new Error('signed Solana transaction has no signature');
  if (raw.subarray(1, 65).every((byte) => byte === 0)) throw new Error('Solana transaction is not signed');
  return (await solanaRpc(rpcUrl, 'sendTransaction', [Buffer.from(raw).toString('base64'), { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed' }])) as string;
}

async function waitConfirmed(rpcUrl: string, signature: string): Promise<void> {
  for (let i = 0; i < 40; i++) {
    const status = await signatureStatus(rpcUrl, signature);
    if (status?.err) throw new Error('Solana transaction failed');
    if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') return;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  throw new Error('Solana transaction did not confirm');
}

export async function fundLocalUsdc(opts: {
  rpcUrl: string;
  payerSecret: Uint8Array;
  owner: string;
  usdcMint: string;
  amount: bigint;
}): Promise<{ ata: string; signature: string }> {
  const owner = base58.decode(opts.owner);
  if (owner.length !== 32) throw new Error('Solana addresses must be 32 bytes');
  const mint = base58.decode(opts.usdcMint);
  const payer = ed25519.getPublicKey(opts.payerSecret);
  const ata = associatedTokenAddress(owner, mint);
  const balance = (await solanaRpc(opts.rpcUrl, 'getBalance', [opts.owner, { commitment: 'confirmed' }])) as { value?: number };
  if ((balance.value || 0) < 10_000_000) {
    const drop = (await solanaRpc(opts.rpcUrl, 'requestAirdrop', [opts.owner, 1_000_000_000])) as string;
    await waitConfirmed(opts.rpcUrl, drop);
  }
  const blockhash = base58.decode(((await solanaRpc(opts.rpcUrl, 'getLatestBlockhash', [{ commitment: 'confirmed' }])) as { value: { blockhash: string } }).value.blockhash);
  const keys = [payer, ata, mint, owner, SYSTEM_PROGRAM, TOKEN_PROGRAM, ATA_PROGRAM];
  const mintData = new Uint8Array(9);
  mintData[0] = 7;
  new DataView(mintData.buffer).setBigUint64(1, opts.amount, true);
  const body = message(keys, [1, 0, 4], blockhash, [
    { program: 6, accounts: [0, 1, 3, 2, 4, 5], data: Uint8Array.of(1) },
    { program: 5, accounts: [2, 1, 0], data: mintData },
  ]);
  const tx = unsignedTx(body);
  tx.set(ed25519.sign(body, opts.payerSecret), 1);
  const signature = (await solanaRpc(opts.rpcUrl, 'sendTransaction', [Buffer.from(tx).toString('base64'), { encoding: 'base64', skipPreflight: false, preflightCommitment: 'confirmed' }])) as string;
  await waitConfirmed(opts.rpcUrl, signature);
  return { ata: base58.encode(ata), signature };
}
