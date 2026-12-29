// USDC bridge between Solana and LMEOW.
// Usage: node src/bridge/main.ts --network regtest --node http://127.0.0.1:29332 --key-file data/testnet/bridge.json [--solana-env path]
//
// Bridge in: a Solana transaction that credits USDC to the vault and carries
// memo "LMEOW1 <address>" is minted once, after Solana finalizes it.
// The mint id is the 64-byte Solana signature.
// Bridge out: a USDC burn whose id starts with a Solana wallet is released once,
// after the LMEOW burn has 11 confirmations, when a vault key is configured.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { base58 } from '@scure/base';
import {
  decodeAddress,
  encodeAddress,
  getParams,
  keyFromMnemonic,
  minFeeForTx,
  serializeTx,
  signTokenMint,
  toHex,
} from '../core/index.ts';
import type { NetworkName, WalletKey } from '../core/index.ts';
import { LMEOW_CONFIRMATIONS_NEEDED, SOLANA_CONFIRMATIONS_NEEDED, readLmeowConfirmations, readSolanaConfirmations } from './confirm.ts';
import { MEMO_PREFIX, SOLANA_USDC_MINT, readDeposit, withdrawalOwner } from './deposit.ts';
import { releaseFromVault } from './program.ts';
import { ensureVaultAta, releaseUsdc, signatureStatus, solanaRpc, vaultOwnerFromSecret, vaultUsdcAccount } from './solana.ts';

interface Options {
  node: string;
  network: NetworkName;
  keyFile: string;
  stateFile: string;
  statusFile: string;
  solanaEnv?: string;
}

interface PendingDeposit {
  signature: string;
  amount: string;
  lmeowAddress: string;
  confirmations: number;
  needed: number;
  status: string;
  mintTx: string;
}

interface PendingRelease {
  burnId: string;
  amount: string;
  owner: string;
  lmeowTx: string;
  height: number;
  confirmations: number;
  needed: number;
  status: string;
}

interface BridgeState {
  scannedHeight: number;
  minted: string[];
  paid: string[];
  pendingDeposits: PendingDeposit[];
  pendingRelease: PendingRelease[];
}

function fail(message: string): never {
  process.stderr.write(message + '\n');
  process.exit(1);
}

function parseArgs(argv: string[]): Options {
  const o: Options = {
    node: 'http://127.0.0.1:29332',
    network: 'regtest',
    keyFile: 'data/testnet/bridge.json',
    stateFile: 'data/testnet/bridge-state.json',
    statusFile: 'data/testnet/bridge-status.json',
  };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[++i];
    if (value === undefined) fail(`${flag} needs a value`);
    if (flag === '--node') o.node = value.replace(/\/+$/, '');
    else if (flag === '--network') {
      if (value !== 'main' && value !== 'testnet' && value !== 'regtest') fail('--network must be main, testnet or regtest');
      o.network = value;
    } else if (flag === '--key-file') o.keyFile = value;
    else if (flag === '--state-file') o.stateFile = value;
    else if (flag === '--status-file') o.statusFile = value;
    else if (flag === '--solana-env') o.solanaEnv = value;
    else fail(`unknown option ${flag}`);
  }
  return o;
}

function envValue(path: string | undefined, name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  if (!path || !existsSync(path)) return undefined;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const [key, ...rest] = trimmed.split('=');
    if (key === name) return rest.join('=').replace(/^['"]|['"]$/g, '');
  }
  return undefined;
}

function loadKey(path: string): WalletKey {
  const saved = JSON.parse(readFileSync(path, 'utf8')) as { mnemonic?: string };
  if (!saved.mnemonic) throw new Error('bridge key file has no mnemonic');
  return keyFromMnemonic(saved.mnemonic, 0);
}

function loadVaultSecret(path: string | undefined): Uint8Array | undefined {
  const raw = envValue(path, 'SOLANA_VAULT_SECRET');
  if (!raw) return undefined;
  const bytes = base58.decode(raw.trim());
  if (bytes.length === 64) return bytes.subarray(0, 32);
  if (bytes.length === 32) return bytes;
  throw new Error('SOLANA_VAULT_SECRET must be a base58 Solana secret');
}

async function nodeJson(node: string, path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(node + path, { ...init, signal: AbortSignal.timeout(8000) });
  const body = (await res.json()) as Record<string, unknown>;
  if (!res.ok || typeof body.error === 'string') throw new Error(typeof body.error === 'string' ? body.error : `node answered ${res.status}`);
  return body;
}

function emptyState(): BridgeState {
  return { scannedHeight: 0, minted: [], paid: [], pendingDeposits: [], pendingRelease: [] };
}

function readState(path: string): BridgeState {
  if (!existsSync(path)) return emptyState();
  const saved = JSON.parse(readFileSync(path, 'utf8')) as Partial<BridgeState>;
  return {
    scannedHeight: Number(saved.scannedHeight) || 0,
    minted: Array.isArray(saved.minted) ? saved.minted : [],
    paid: Array.isArray(saved.paid) ? saved.paid : [],
    pendingDeposits: Array.isArray(saved.pendingDeposits) ? saved.pendingDeposits : [],
    pendingRelease: Array.isArray(saved.pendingRelease) ? saved.pendingRelease : [],
  };
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
  chmodSync(path, 0o600);
}

async function mintDeposit(opts: Options, key: WalletKey, tokenId: string, deposit: { mintId: Uint8Array; amount: bigint; lmeowAddress: string }): Promise<string> {
  const params = getParams(opts.network);
  const address = encodeAddress(params, key.address);
  const acct = await nodeJson(opts.node, `/account/${address}`);
  const fields = {
    nonce: Number(acct.pendingNonce),
    to: decodeAddress(params, deposit.lmeowAddress),
    tokenId: Buffer.from(tokenId, 'hex'),
    amount: deposit.amount,
    mintId: deposit.mintId,
    fee: 0n,
  };
  const draft = signTokenMint(params, key, fields);
  const tx = signTokenMint(params, key, { ...fields, fee: minFeeForTx(params, draft) });
  const sent = await nodeJson(opts.node, '/tx', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hex: toHex(serializeTx(tx)) }),
  });
  return String(sent.txid);
}

function rememberDeposit(state: BridgeState, row: PendingDeposit): void {
  const index = state.pendingDeposits.findIndex((item) => item.signature === row.signature);
  if (index >= 0) state.pendingDeposits[index] = row;
  else state.pendingDeposits.push(row);
}

async function scanDeposits(opts: Options, key: WalletKey, tokenId: string, state: BridgeState, rpcUrl: string, vaultOwner: string, usdcMint: string): Promise<void> {
  const vaultAta = vaultUsdcAccount(vaultOwner, usdcMint);
  const sigs = (await solanaRpc(rpcUrl, 'getSignaturesForAddress', [vaultAta, { limit: 25 }])) as { signature: string; err: unknown }[];
  const seen = new Set(sigs.map((row) => row.signature));
  for (const pending of state.pendingDeposits) seen.add(pending.signature);
  for (const signature of seen) {
    if (state.minted.includes(signature)) continue;
    const view = readSolanaConfirmations(await signatureStatus(rpcUrl, signature));
    if (!view.seen || view.status === 'failed') continue;
    const commitment = view.ready ? 'finalized' : 'confirmed';
    let deposit = null;
    try {
      const tx = await solanaRpc(rpcUrl, 'getTransaction', [signature, { encoding: 'jsonParsed', commitment, maxSupportedTransactionVersion: 0 }]);
      deposit = readDeposit(getParams(opts.network), tx as Parameters<typeof readDeposit>[1], vaultOwner, usdcMint);
    } catch {
      deposit = null;
    }
    if (!deposit) continue;
    if (!view.ready) {
      rememberDeposit(state, {
        signature: deposit.signature,
        amount: deposit.amount.toString(),
        lmeowAddress: deposit.lmeowAddress,
        confirmations: view.confirmations,
        needed: view.needed,
        status: view.status,
        mintTx: '',
      });
      continue;
    }
    try {
      const txid = await mintDeposit(opts, key, tokenId, deposit);
      state.minted.push(deposit.signature);
      state.pendingDeposits = state.pendingDeposits.filter((row) => row.signature !== deposit.signature);
      process.stdout.write(`minted ${deposit.amount} USDC for ${deposit.lmeowAddress} from ${deposit.signature} in ${txid}\n`);
    } catch (err) {
      rememberDeposit(state, {
        signature: deposit.signature,
        amount: deposit.amount.toString(),
        lmeowAddress: deposit.lmeowAddress,
        confirmations: view.confirmations,
        needed: view.needed,
        status: (err as Error).message,
        mintTx: '',
      });
      process.stderr.write(`bridge: deposit ${deposit.signature} was not minted: ${(err as Error).message}\n`);
    }
  }
  state.pendingDeposits = state.pendingDeposits.filter((row) => !state.minted.includes(row.signature) && row.lmeowAddress);
}

async function scanBurns(opts: Options, tokenId: string, state: BridgeState): Promise<void> {
  const status = await nodeJson(opts.node, '/status');
  const tip = Number(status.height);
  for (let height = state.scannedHeight + 1; height <= tip; height++) {
    const block = await nodeJson(opts.node, `/block/${height}?full=1`);
    const txs = Array.isArray(block.txs) ? block.txs as Record<string, unknown>[] : [];
    for (const tx of txs) {
      if (Number(tx.type) !== 14 || tx.tokenId !== tokenId || typeof tx.burnId !== 'string') continue;
      if (state.paid.includes(tx.burnId) || state.pendingRelease.some((row) => row.burnId === tx.burnId)) continue;
      const owner = withdrawalOwner(tx.burnId);
      if (!owner) continue;
      state.pendingRelease.push({
        burnId: tx.burnId,
        amount: String(tx.amount),
        owner: base58.encode(owner),
        lmeowTx: String(tx.id),
        height,
        confirmations: 1,
        needed: LMEOW_CONFIRMATIONS_NEEDED,
        status: 'confirming',
      });
    }
    state.scannedHeight = height;
  }
  for (const row of state.pendingRelease) {
    try {
      const found = await nodeJson(opts.node, `/tx/${row.lmeowTx}`);
      const view = readLmeowConfirmations(Number(found.confirmations) || 0, Boolean(found.mempool));
      row.confirmations = view.confirmations;
      row.needed = view.needed;
      row.status = view.status;
    } catch {
      row.status = 'missing';
    }
  }
}

async function payWithdrawals(opts: Options, state: BridgeState, rpcUrl: string, secret: Uint8Array | undefined, usdcMint: string, programId: string | undefined): Promise<void> {
  if (!secret) return;
  for (const row of [...state.pendingRelease]) {
    if (state.paid.includes(row.burnId)) continue;
    if (row.confirmations < LMEOW_CONFIRMATIONS_NEEDED) continue;
    const signature = programId
      ? await releaseFromVault({
        rpcUrl,
        secret,
        programId,
        usdcMint,
        destinationOwner: base58.decode(row.owner),
        amount: BigInt(row.amount),
        burnId: Buffer.from(row.burnId, 'hex'),
      })
      : await releaseUsdc({
        rpcUrl,
        secret,
        destinationOwner: base58.decode(row.owner),
        amount: BigInt(row.amount),
        usdcMint,
      });
    state.paid.push(row.burnId);
    state.pendingRelease = state.pendingRelease.filter((item) => item.burnId !== row.burnId);
    process.stdout.write(`released ${row.amount} USDC to ${row.owner} in ${signature}\n`);
  }
}

async function usdcToken(node: string): Promise<{ id: string; supply: string; mintAuthority: string } | null> {
  try {
    const token = await nodeJson(node, '/token/USDC');
    if (!token.mintable) return null;
    return { id: String(token.id), supply: String(token.supply), mintAuthority: String(token.mintAuthority) };
  } catch {
    return null;
  }
}

async function tick(opts: Options, key: WalletKey): Promise<void> {
  const params = getParams(opts.network);
  const token = await usdcToken(opts.node);
  const rpcUrl = envValue(opts.solanaEnv, 'SOLANA_RPC_URL') || 'https://api.mainnet-beta.solana.com';
  const usdcMint = envValue(opts.solanaEnv, 'SOLANA_USDC_MINT') || SOLANA_USDC_MINT;
  const secret = loadVaultSecret(opts.solanaEnv);
  const programId = envValue(opts.solanaEnv, 'SOLANA_BRIDGE_PROGRAM');
  const vaultOwner = envValue(opts.solanaEnv, 'SOLANA_VAULT_OWNER') || (secret && !programId ? vaultOwnerFromSecret(secret) : undefined);
  const state = readState(opts.stateFile);
  let note = '';
  let vaultAta = envValue(opts.solanaEnv, 'SOLANA_VAULT_ATA') || '';
  if (!token) note = 'USDC is not launched on this chain yet.';
  else if (token.mintAuthority !== encodeAddress(params, key.address)) note = 'The bridge key is not the USDC mint authority.';
  else if (!vaultOwner) note = 'Set SOLANA_VAULT_OWNER, or SOLANA_VAULT_SECRET, before deposits can be minted.';
  else {
    vaultAta = vaultAta || vaultUsdcAccount(vaultOwner, usdcMint);
    if (secret && !programId) {
      try {
        vaultAta = await ensureVaultAta({ rpcUrl, secret, usdcMint });
      } catch (err) {
        note = `The vault USDC account is not ready: ${(err as Error).message}`;
      }
    }
    await scanDeposits(opts, key, token.id, state, rpcUrl, vaultOwner, usdcMint);
    await scanBurns(opts, token.id, state);
    await payWithdrawals(opts, state, rpcUrl, secret, usdcMint, programId);
    if (!secret && !note) note = 'Withdrawals are recorded. Set SOLANA_VAULT_SECRET to release USDC on Solana.';
  }
  if (token) await scanBurns(opts, token.id, state);
  writeJson(opts.stateFile, state);
  writeJson(opts.statusFile, {
    tokenId: token?.id ?? '',
    supply: token?.supply ?? '0',
    mintAuthority: token?.mintAuthority ?? '',
    bridgeAddress: encodeAddress(params, key.address),
    vaultOwner: vaultOwner ?? '',
    vaultAta,
    programId: programId ?? '',
    usdcMint,
    memo: MEMO_PREFIX + '<lmeow address>',
    solanaConfirmationsNeeded: SOLANA_CONFIRMATIONS_NEEDED,
    lmeowConfirmationsNeeded: LMEOW_CONFIRMATIONS_NEEDED,
    depositsMinted: state.minted.length,
    withdrawalsPaid: state.paid.length,
    withdrawalsWaiting: state.pendingRelease.length,
    pendingDeposits: state.pendingDeposits,
    pendingWithdrawals: state.pendingRelease.map((row) => ({
      burnId: row.burnId,
      amount: row.amount,
      owner: row.owner,
      lmeowTx: row.lmeowTx,
      confirmations: row.confirmations,
      needed: row.needed,
      status: row.status,
    })),
    canRelease: Boolean(secret),
    note,
  });
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const key = loadKey(opts.keyFile);
  for (;;) {
    try {
      await tick(opts, key);
    } catch (err) {
      process.stderr.write(`bridge: ${(err as Error).message}\n`);
    }
    await new Promise((resolve) => setTimeout(resolve, 8_000));
  }
}

main().catch((err: Error) => fail(err.message));
