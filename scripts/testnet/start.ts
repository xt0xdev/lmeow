// Starts a local LMEOW test network for a VM: one node, one miner, the launchpad, and the Solana oracle.
// Usage: node scripts/testnet/start.ts
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeAddress, getParams, keyFromMnemonic, newMnemonic } from '../../src/core/index.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DATA = join(ROOT, 'data', 'testnet');
const LOGS = join(DATA, 'logs');
const FAUCET_FILE = join(DATA, 'faucet.json');
const params = getParams('regtest');
const RPC = 29332;
const P2P = 29333;
const LAUNCHPAD = 8080;
const NODE = `http://127.0.0.1:${RPC}`;

interface Child {
  name: string;
  proc: ChildProcess;
  exited: boolean;
}
const children: Child[] = [];
let stopping = false;

function start(name: string, script: string, args: string[]): void {
  const log = openSync(join(LOGS, `${name}.log`), 'a');
  const proc = spawn(process.execPath, [join(ROOT, script), ...args], { cwd: ROOT, stdio: ['ignore', log, log] });
  const child: Child = { name, proc, exited: false };
  proc.on('exit', (code, signal) => {
    child.exited = true;
    if (!stopping) console.log(`${name} exited (code ${code ?? signal}). Its log: ${join(LOGS, name + '.log')}`);
  });
  children.push(child);
}

function faucet(): { mnemonic: string; address: string } {
  if (!existsSync(FAUCET_FILE)) {
    const mnemonic = newMnemonic();
    const address = encodeAddress(params, keyFromMnemonic(mnemonic, 0).address);
    writeFileSync(FAUCET_FILE, JSON.stringify({ mnemonic, address }, null, 2));
    chmodSync(FAUCET_FILE, 0o600);
  }
  return JSON.parse(readFileSync(FAUCET_FILE, 'utf8')) as { mnemonic: string; address: string };
}

async function getJson(path: string): Promise<Record<string, unknown>> {
  const r = await fetch(NODE + path, { signal: AbortSignal.timeout(3000) });
  if (!r.ok) throw new Error(String(r.status));
  return (await r.json()) as Record<string, unknown>;
}

function printLaunchpadUrls(): void {
  console.log(`Open the launchpad at http://127.0.0.1:${LAUNCHPAD}`);
}

async function portOpen(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

async function waitForChild(name: string): Promise<void> {
  const child = children.find((c) => c.name === name);
  for (let i = 0; i < 20; i++) {
    if (child?.exited) throw new Error(`${name} stopped during start. See ${join(LOGS, name + '.log')}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function waitForApi(): Promise<void> {
  for (let i = 0; i < 600; i++) {
    const node = children.find((c) => c.name === 'node');
    if (node?.exited) throw new Error(`the node stopped during start. See ${join(LOGS, 'node.log')}`);
    try {
      await getJson('/status');
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error('the node did not answer within 5 minutes');
}

async function waitForLaunchpad(): Promise<void> {
  for (let i = 0; i < 50; i++) {
    const pad = children.find((c) => c.name === 'launchpad');
    if (pad?.exited) throw new Error(`the launchpad stopped during start. See ${join(LOGS, 'launchpad.log')}`);
    if (await portOpen(`http://127.0.0.1:${LAUNCHPAD}/`)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('the launchpad did not answer on port 8080');
}

async function waitForFaucet(address: string): Promise<void> {
  console.log('Mining until the faucet can pay launch fees. Slow-start rewards are small at first.');
  for (let i = 0; i < 5400; i++) {
    try {
      const status = await getJson('/status');
      const acct = await getJson(`/account/${address}`);
      const height = Number(status.height);
      const balance = BigInt(String(acct.balance));
      process.stdout.write(`\rheight ${height}  faucet ${(Number(balance) / 1e8).toFixed(4)} LMEOW   `);
      if (height >= 8 && balance >= 501n * 100_000_000n) {
        process.stdout.write('\n');
        return;
      }
    } catch {
      // The account appears after the first reward.
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error('the faucet did not fill in time');
}

async function stopAll(): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log('\nStopping. Each program gets 10 seconds to shut down on its own.');
  const until = Date.now() + 10_000;
  while (Date.now() < until && children.some((c) => !c.exited)) await new Promise((r) => setTimeout(r, 200));
  for (const c of children) if (!c.exited) c.proc.kill();
  process.exit(0);
}

async function main(): Promise<void> {
  mkdirSync(LOGS, { recursive: true });
  process.on('SIGINT', () => void stopAll());
  process.on('SIGTERM', () => void stopAll());

  if (await portOpen(`http://127.0.0.1:${LAUNCHPAD}/`) && (await portOpen(`${NODE}/status`))) {
    console.log('The test network is already running.');
    printLaunchpadUrls();
    return;
  }

  const keys = faucet();
  start('node', 'src/node/main.ts', [
    '--network', 'regtest',
    '--data', join(DATA, 'node'),
    '--rpc-port', String(RPC),
    '--rpc-host', '127.0.0.1',
    '--p2p-port', String(P2P),
    '--no-p2p',
  ]);
  console.log('Starting the test node.');
  await waitForApi();

  start('miner', 'src/miner/main.ts', [
    '--network', 'regtest',
    '--node', NODE,
    '--address', keys.address,
    '--threads', '1',
    '--pace', '60',
  ]);
  await waitForFaucet(keys.address);

  start('launchpad', 'src/launchpad/main.ts', [
    '--network', 'regtest',
    '--node', NODE,
    '--host', '127.0.0.1',
    '--port', String(LAUNCHPAD),
    '--faucet-file', FAUCET_FILE,
  ]);
  await waitForChild('launchpad');
  await waitForLaunchpad();

  start('oracle', 'src/oracle/main.ts', [
    '--network', 'regtest',
    '--node', NODE,
    '--faucet-file', FAUCET_FILE,
  ]);
  await waitForChild('oracle');

  const BRIDGE_FILE = join(DATA, 'bridge.json');
  if (existsSync(BRIDGE_FILE)) {
    start('bridge', 'src/bridge/main.ts', [
      '--network', 'regtest',
      '--node', NODE,
      '--key-file', BRIDGE_FILE,
      '--solana-env', join(DATA, 'solana.env'),
    ]);
    await waitForChild('bridge');
  }

  console.log(`Node RPC (this VM only): ${NODE}`);
  printLaunchpadUrls();
  console.log(`Faucet address: ${keys.address}`);
  console.log(`Logs: ${LOGS}. Press Ctrl+C to stop everything.`);
  setInterval(() => {
    void getJson('/status').then((s) => {
      console.log(`${new Date().toLocaleTimeString()}  height ${s.height}  mempool ${s.mempoolSize}`);
    }).catch(() => console.log('node not answering'));
  }, 10_000);
}

main().catch((e: Error) => {
  console.error(`testnet failed: ${e.message}`);
  void stopAll();
});
