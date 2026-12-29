import { base58 } from '@scure/base';
import { SOLANA_LEGENDARY_MINT, isSolanaOwner } from '../core/rewards.ts';
import type { Bytes } from '../core/types.ts';

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

export interface SolanaSnapshot {
  slot: bigint;
  supply: bigint;
  holders: { owner: Bytes; platformBalance: bigint }[];
}

const PUBLIC_RPC = 'https://api.mainnet-beta.solana.com';

async function rpc(url: string, method: string, params: unknown[]): Promise<unknown> {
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

async function rpcWithFallback(url: string, method: string, params: unknown[]): Promise<unknown> {
  try {
    return await rpc(url, method, params);
  } catch (err) {
    if (url === PUBLIC_RPC) throw err;
    return rpc(PUBLIC_RPC, method, params);
  }
}

export async function snapshotSolanaLegendary(rpcUrl: string, mint = SOLANA_LEGENDARY_MINT): Promise<SolanaSnapshot> {
  const slotInfo = (await rpcWithFallback(rpcUrl, 'getSlot', [{ commitment: 'finalized' }])) as number;
  const supplyInfo = (await rpcWithFallback(rpcUrl, 'getTokenSupply', [mint, { commitment: 'finalized' }])) as {
    value: { amount: string };
  };
  const accounts = (await rpcWithFallback(rpcUrl, 'getProgramAccounts', [
    TOKEN_PROGRAM,
    {
      commitment: 'finalized',
      encoding: 'base64',
      filters: [{ dataSize: 165 }, { memcmp: { offset: 0, bytes: mint } }],
    },
  ])) as { account: { data: [string, string] } }[];

  const byOwner = new Map<string, bigint>();
  for (const row of accounts) {
    const data = Buffer.from(row.account.data[0], 'base64');
    if (data.length < 72) continue;
    const owner = new Uint8Array(data.subarray(32, 64));
    if (!isSolanaOwner(owner)) continue;
    const amount = data.readBigUInt64LE(64);
    if (amount <= 0n) continue;
    const key = base58.encode(owner);
    byOwner.set(key, (byOwner.get(key) ?? 0n) + amount);
  }

  const holders = [...byOwner.entries()]
    .map(([owner, platformBalance]) => ({ owner: base58.decode(owner), platformBalance }))
    .sort((a, b) => (a.platformBalance === b.platformBalance ? 0 : a.platformBalance > b.platformBalance ? -1 : 1));

  return {
    slot: BigInt(slotInfo),
    supply: BigInt(supplyInfo.value.amount),
    holders,
  };
}
