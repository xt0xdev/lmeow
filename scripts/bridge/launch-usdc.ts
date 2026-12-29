// Launch mintable USDC on a local LMEOW node. The bridge key is the mint authority.
// Usage: node scripts/bridge/launch-usdc.ts
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COIN,
  decodeAddress,
  encodeAddress,
  getParams,
  keyFromMnemonic,
  minFeeForTx,
  newMnemonic,
  serializeTx,
  signMintableTokenCreate,
  signPayment,
  toHex,
  utf8,
} from '../../src/core/index.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATA = join(ROOT, 'data', 'testnet');
const FAUCET = join(DATA, 'faucet.json');
const BRIDGE = join(DATA, 'bridge.json');
const NODE = 'http://127.0.0.1:29332';
const params = getParams('regtest');

async function nodeJson(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(NODE + path, { ...init, signal: AbortSignal.timeout(8000) });
  const body = (await res.json()) as Record<string, unknown>;
  if (!res.ok || typeof body.error === 'string') throw new Error(typeof body.error === 'string' ? body.error : `node answered ${res.status}`);
  return body;
}

function bridgeKey() {
  if (!existsSync(BRIDGE)) {
    const mnemonic = newMnemonic();
    const address = encodeAddress(params, keyFromMnemonic(mnemonic, 0).address);
    writeFileSync(BRIDGE, JSON.stringify({ mnemonic, address }, null, 2) + '\n');
    chmodSync(BRIDGE, 0o600);
  }
  const saved = JSON.parse(readFileSync(BRIDGE, 'utf8')) as { mnemonic: string; address: string };
  return { key: keyFromMnemonic(saved.mnemonic, 0), address: saved.address };
}

async function submit(hex: string): Promise<string> {
  const sent = await nodeJson('/tx', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hex }),
  });
  return String(sent.txid);
}

async function waitTx(txid: string): Promise<void> {
  for (let i = 0; i < 90; i++) {
    try {
      const found = await nodeJson(`/tx/${txid}`);
      if (found.height !== null && found.height !== undefined) return;
    } catch { /* still in the mempool */ }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`transaction ${txid} did not land`);
}

async function main(): Promise<void> {
  try {
    const existing = await nodeJson('/token/USDC');
    if (existing.mintable) {
      process.stdout.write(`USDC already launched ${existing.id}\n`);
      return;
    }
  } catch { /* launch it */ }

  const faucetSaved = JSON.parse(readFileSync(FAUCET, 'utf8')) as { mnemonic: string };
  const faucet = keyFromMnemonic(faucetSaved.mnemonic, 0);
  const bridge = bridgeKey();
  const faucetAddress = encodeAddress(params, faucet.address);
  const bridgeAccount = await nodeJson(`/account/${bridge.address}`).catch(() => ({ balance: '0', pendingNonce: 0, keyKnown: false }));
  if (BigInt(String(bridgeAccount.balance ?? '0')) < 5n * COIN) {
    const from = await nodeJson(`/account/${faucetAddress}`);
    const draft = signPayment(params, faucet, { height: 1, keyKnown: Boolean(from.keyKnown) }, {
      nonce: Number(from.pendingNonce),
      to: decodeAddress(params, bridge.address),
      amount: 20n * COIN,
      fee: 0n,
      memo: new Uint8Array(0),
    });
    const tx = signPayment(params, faucet, { height: 1, keyKnown: Boolean(from.keyKnown) }, {
      nonce: Number(from.pendingNonce),
      to: decodeAddress(params, bridge.address),
      amount: 20n * COIN,
      fee: minFeeForTx(params, draft),
      memo: new Uint8Array(0),
    });
    const txid = await submit(toHex(serializeTx(tx)));
    process.stdout.write(`funded bridge ${txid}\n`);
    await waitTx(txid);
  }

  const acct = await nodeJson(`/account/${bridge.address}`);
  const metadata = utf8(JSON.stringify({ website: 'https://lmeow.org' }));
  const fields = {
    nonce: Number(acct.pendingNonce),
    ticker: utf8('USDC'),
    name: utf8('USD Coin'),
    decimals: 6,
    supply: 0n,
    fee: 0n,
    metadata,
    mintAuthority: bridge.key.address,
  };
  const draft = signMintableTokenCreate(params, bridge.key, fields);
  const tx = signMintableTokenCreate(params, bridge.key, { ...fields, fee: minFeeForTx(params, draft) });
  const txid = await submit(toHex(serializeTx(tx)));
  process.stdout.write(`launch ${txid}\n`);
  await waitTx(txid);
  const token = await nodeJson('/token/USDC');
  process.stdout.write(`USDC ${token.id} supply ${token.supply} authority ${token.mintAuthority}\n`);
}

main().catch((err: Error) => {
  process.stderr.write(err.message + '\n');
  process.exit(1);
});
