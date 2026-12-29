// Create the local SPL vault for the USDC bridge.
// Usage: node scripts/bridge/setup-solana.ts
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { base58 } from '@scure/base';
import { initializeVault } from '../../src/bridge/program.ts';
import { solanaRpc } from '../../src/bridge/solana.ts';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATA = join(ROOT, 'data', 'testnet');
const RPC = process.env.SOLANA_RPC_URL || 'http://127.0.0.1:8899';
const PROGRAM = 'GBATG78DgsEhaRGNeAYwvV5YmzVd2E8uYkavxQnJmJMW';

function secretFromKeypair(path: string): Uint8Array {
  const bytes = Uint8Array.from(JSON.parse(readFileSync(path, 'utf8')) as number[]);
  if (bytes.length !== 64) throw new Error('keypair file must hold 64 bytes');
  return bytes.subarray(0, 32);
}

async function waitSignature(signature: string): Promise<void> {
  for (let i = 0; i < 40; i++) {
    const status = (await solanaRpc(RPC, 'getSignatureStatuses', [[signature]])) as { value?: Array<{ confirmationStatus?: string; err?: unknown } | null> };
    const row = status.value?.[0];
    if (row?.err) throw new Error('initialize failed');
    if (!row?.err && (row?.confirmationStatus === 'confirmed' || row?.confirmationStatus === 'finalized')) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('initialize did not confirm');
}

async function main(): Promise<void> {
  const mint = process.env.SOLANA_USDC_MINT;
  if (!mint) throw new Error('SOLANA_USDC_MINT is required');
  const payer = secretFromKeypair(join(DATA, 'solana-deployer.json'));
  const authority = secretFromKeypair(join(DATA, 'solana-vault.json'));
  const created = await initializeVault({
    rpcUrl: RPC,
    payerSecret: payer,
    authoritySecret: authority,
    programId: PROGRAM,
    usdcMint: mint,
  });
  await waitSignature(created.signature);
  const env = [
    `SOLANA_RPC_URL=${RPC}`,
    `SOLANA_USDC_MINT=${mint}`,
    `SOLANA_BRIDGE_PROGRAM=${PROGRAM}`,
    `SOLANA_VAULT_OWNER=${created.vault}`,
    `SOLANA_VAULT_ATA=${created.vaultToken}`,
    `SOLANA_VAULT_SECRET=${base58.encode(Uint8Array.from(JSON.parse(readFileSync(join(DATA, 'solana-vault.json'), 'utf8')) as number[]))}`,
    '',
  ].join('\n');
  const envPath = join(DATA, 'solana.env');
  writeFileSync(envPath, env);
  chmodSync(envPath, 0o600);
  process.stdout.write(`vault ${created.vault}\n`);
  process.stdout.write(`vault token ${created.vaultToken}\n`);
  process.stdout.write(`config ${created.config}\n`);
}

main().catch((err: Error) => {
  process.stderr.write(err.message + '\n');
  process.exit(1);
});
