// Publishes Solana Legendary holder snapshots for graduated launch tokens.
// Usage: node src/oracle/main.ts --network regtest --node http://127.0.0.1:29332 [--faucet-file path] [--solana-env path]
import { readFileSync } from 'node:fs';
import {
  decodeAddress,
  encodeAddress,
  getParams,
  keyFromMnemonic,
  minFeeForTx,
  qualifiesForReward,
  rewardOracleKey,
  serializeTx,
  signPayment,
  signTokenRewardSnapshot,
  toHex,
} from '../core/index.ts';
import type { NetworkName } from '../core/index.ts';
import { snapshotSolanaLegendary } from './solana.ts';

interface Options {
  node: string;
  network: NetworkName;
  faucetFile?: string;
  solanaEnv?: string;
}

function fail(message: string): never {
  process.stderr.write(message + '\n');
  process.exit(1);
}

function parseArgs(argv: string[]): Options {
  const o: Options = { node: 'http://127.0.0.1:29332', network: 'regtest' };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[++i];
    if (value === undefined) fail(`${flag} needs a value`);
    if (flag === '--node') o.node = value.replace(/\/+$/, '');
    else if (flag === '--network') {
      if (value !== 'main' && value !== 'testnet' && value !== 'regtest') fail('--network must be main, testnet or regtest');
      o.network = value;
    } else if (flag === '--faucet-file') o.faucetFile = value;
    else if (flag === '--solana-env') o.solanaEnv = value;
    else fail(`unknown option ${flag}`);
  }
  return o;
}

function envValue(path: string | undefined, name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  if (!path) return undefined;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const [key, ...rest] = trimmed.split('=');
    if (key === name) return rest.join('=').replace(/^['"]|['"]$/g, '');
  }
  return undefined;
}

async function nodeJson(node: string, path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(node + path, { ...init, signal: AbortSignal.timeout(8000) });
  const body = (await res.json()) as Record<string, unknown>;
  if (!res.ok || typeof body.error === 'string') {
    throw new Error(typeof body.error === 'string' ? body.error : `node answered ${res.status}`);
  }
  return body;
}

async function fundOracle(opts: Options, oracleAddress: string): Promise<void> {
  if (!opts.faucetFile) return;
  const params = getParams(opts.network);
  const faucet = JSON.parse(readFileSync(opts.faucetFile, 'utf8')) as { mnemonic?: string };
  if (!faucet.mnemonic) return;
  const key = keyFromMnemonic(faucet.mnemonic, 0);
  const acct = await nodeJson(opts.node, `/account/${oracleAddress}`);
  if (BigInt(String(acct.balance ?? '0')) >= 5n * 100_000_000n) return;
  const fromAddress = encodeAddress(params, key.address);
  const from = await nodeJson(opts.node, `/account/${encodeURIComponent(fromAddress)}`);
  const draft = signPayment(params, key, { height: 1, keyKnown: Boolean(from.keyKnown) }, {
    nonce: Number(from.pendingNonce),
    to: decodeAddress(params, oracleAddress),
    amount: 20n * 100_000_000n,
    fee: 0n,
    memo: new Uint8Array(0),
  });
  const tx = signPayment(params, key, { height: 1, keyKnown: Boolean(from.keyKnown) }, {
    nonce: Number(from.pendingNonce),
    to: decodeAddress(params, oracleAddress),
    amount: 20n * 100_000_000n,
    fee: minFeeForTx(params, draft),
    memo: new Uint8Array(0),
  });
  await nodeJson(opts.node, '/tx', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hex: toHex(serializeTx(tx)) }),
  });
}

async function tick(opts: Options): Promise<void> {
  const params = getParams(opts.network);
  const oracle = rewardOracleKey(params);
  if (!oracle) throw new Error('this network has no reward oracle key');
  const address = encodeAddress(params, oracle.address);
  await fundOracle(opts, address);
  const rpcUrl = envValue(opts.solanaEnv, 'SOLANA_RPC_URL') || envValue(opts.solanaEnv, 'TATUM_RPC_URL') || 'https://api.mainnet-beta.solana.com';
  const tokens = (await nodeJson(opts.node, '/tokens')).tokens;
  if (!Array.isArray(tokens)) return;
  for (const token of tokens as { id?: string }[]) {
    const id = String(token.id ?? '');
    if (!id) continue;
    let rewards: Record<string, unknown>;
    try {
      rewards = await nodeJson(opts.node, `/token/${id}/rewards`);
    } catch {
      continue;
    }
    if (rewards.openHeight !== null && rewards.openHeight !== undefined) continue;
    try {
      await nodeJson(opts.node, `/pool/${id}`);
    } catch {
      continue;
    }
    try {
      const snap = await snapshotSolanaLegendary(rpcUrl);
      const holders = snap.holders.filter((row) => qualifiesForReward(row.platformBalance, snap.supply)).slice(0, params.maxRewardHolders);
      const acct = await nodeJson(opts.node, `/account/${address}`);
      const fields = {
        nonce: Number(acct.pendingNonce),
        tokenId: Buffer.from(id, 'hex'),
        slot: snap.slot,
        supply: snap.supply,
        holders,
        fee: 0n,
      };
      const draft = signTokenRewardSnapshot(params, oracle, fields);
      const tx = signTokenRewardSnapshot(params, oracle, { ...fields, fee: minFeeForTx(params, draft) });
      await nodeJson(opts.node, '/tx', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ hex: toHex(serializeTx(tx)) }),
      });
      process.stdout.write(`published snapshot for ${id} with ${holders.length} holders\n`);
    } catch (err) {
      const message = (err as Error).message;
      if (/already has a holder snapshot|snapshot-exists/i.test(message)) continue;
      throw err;
    }
  }
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  for (;;) {
    try {
      await tick(opts);
    } catch (err) {
      process.stderr.write(`oracle: ${(err as Error).message}\n`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15_000));
  }
}

main().catch((err: Error) => fail(err.message));
