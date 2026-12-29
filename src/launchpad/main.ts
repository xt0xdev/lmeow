// Basic token launchpad and DEX for a local LMEOW node.
// Usage: node src/launchpad/main.ts [--node http://127.0.0.1:29332] [--host 127.0.0.1] [--port 8080] [--faucet-file path]
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { explorerPage, newExplorerCache } from '../monitor/explorer.ts';
import { MAX_IMAGE_BYTES, parseImageKind, readImage, storeImage } from './ipfs.ts';
import { SKIN_ICONS, loadSkin, skinFile } from '../skin/skin.ts';
import {
  COIN,
  decodeAddress,
  decodeSolanaOwner,
  encodeAddress,
  encodeSolanaOwner,
  fromHex,
  getParams,
  keyFromMnemonic,
  minFeeForTx,
  quoteAdd,
  quoteSwap,
  serializeTx,
  signPayment,
  signPoolLiquidity,
  signRemoveLiquidity,
  signSwap,
  signMintableTokenCreate,
  signTokenBurn,
  signTokenCreate,
  signTokenMint,
  signTokenPayment,
  signLmeowMultiSend,
  signTokenMultiSend,
  rewardBindMessage,
  rewardClaimMessage,
  signTokenRewardBind,
  signTokenRewardClaim,
  toHex,
  utf8,
  verifySolanaClaim,
} from '../core/index.ts';
import type { NetworkName, Params, Pool, WalletKey } from '../core/index.ts';
import { LMEOW_CONFIRMATIONS_NEEDED, SOLANA_CONFIRMATIONS_NEEDED, readLmeowConfirmations, readSolanaConfirmations } from '../bridge/confirm.ts';
import { MEMO_PREFIX, SOLANA_USDC_MINT } from '../bridge/deposit.ts';
import { buildProgramDeposit } from '../bridge/program.ts';
import { buildDepositTransaction, fundLocalUsdc, signatureStatus, submitSignedTransaction, usdcBalance, vaultUsdcAccount } from '../bridge/solana.ts';

const ROOT = dirname(fileURLToPath(import.meta.url));
const REPO = join(ROOT, '..', '..');
const FAUCET_AMOUNT = 500n * COIN;
const sessions = new Map<string, WalletKey>();
const mnemonics = new Map<string, string>();
const openAddresses: string[] = [];
const STATIC: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/index.html': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/dex': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/lp': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/swap': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/bridge': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/faucet': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/wallet': { file: 'wallet.html', type: 'text/html; charset=utf-8' },
  '/wallet.html': { file: 'wallet.html', type: 'text/html; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/wallet.js': { file: 'wallet.js', type: 'text/javascript; charset=utf-8' },
  '/wallet-crypto.js': { file: 'wallet-crypto.js', type: 'text/javascript; charset=utf-8' },
};
const PAGE_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; script-src 'self' chrome-extension: moz-extension:; style-src 'self'; img-src 'self' blob:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};
const SKIN = loadSkin();
const EXPLORER_CACHE = newExplorerCache();
const MONITOR_PUBLIC = join(ROOT, '..', 'monitor', 'public');
const WALLET_UI = join(REPO, 'extension');
const WALLET_UI_FILES: Record<string, string> = {
  'popup.css': 'text/css; charset=utf-8',
  'popup.js': 'text/javascript; charset=utf-8',
  'engine.js': 'text/javascript; charset=utf-8',
  'wallet-crypto.js': 'text/javascript; charset=utf-8',
  'web-host.js': 'text/javascript; charset=utf-8',
  'web-provider.js': 'text/javascript; charset=utf-8',
  'icon.png': 'image/png',
};
const DOWNLOADS = join(ROOT, 'downloads');
const DOWNLOAD_FILES: Record<string, { file: string; type: string; name: string }> = {
  '/download/lmeow-wallet-chrome.zip': { file: 'lmeow-wallet-chrome.zip', type: 'application/zip', name: 'lmeow-wallet-chrome.zip' },
  '/download/lmeow-wallet.apk': { file: 'lmeow-wallet.apk', type: 'application/vnd.android.package-archive', name: 'lmeow-wallet.apk' },
};
const RPC_CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '600',
};
let faucetBusy = Promise.resolve();
let sessionFile: string | undefined;
let openFile: string | undefined;
let activeParams: Params | undefined;

interface Options {
  node: string;
  host: string;
  port: number;
  network: NetworkName;
  faucetFile?: string;
}

function fail(message: string): never {
  process.stderr.write(message + '\n');
  process.exit(1);
}

function parseArgs(argv: string[]): Options {
  const o: Options = { node: 'http://127.0.0.1:29332', host: '127.0.0.1', port: 8080, network: 'regtest' };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = argv[++i];
    if (value === undefined) fail(`${flag} needs a value`);
    if (flag === '--node') o.node = value.replace(/\/+$/, '');
    else if (flag === '--host') o.host = value;
    else if (flag === '--port') o.port = Number(value);
    else if (flag === '--network') {
      if (value !== 'main' && value !== 'testnet' && value !== 'regtest') fail('--network must be main, testnet or regtest');
      o.network = value;
    } else if (flag === '--faucet-file') o.faucetFile = value;
    else fail(`unknown option ${flag}`);
  }
  if (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535) fail('--port must be a port number');
  return o;
}

async function nodeJson(node: string, path: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(node + path, { ...init, signal: AbortSignal.timeout(8000) });
  const body = (await res.json()) as Record<string, unknown>;
  if (!res.ok || typeof body.error === 'string') {
    throw new Error(typeof body.error === 'string' ? body.error : `node answered ${res.status}`);
  }
  return body;
}

function solanaEnv(name: string): string | undefined {
  if (process.env[name]) return process.env[name];
  const path = join(REPO, 'data', 'testnet', 'solana.env');
  if (!existsSync(path)) return undefined;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || !trimmed.includes('=')) continue;
    const [key, ...rest] = trimmed.split('=');
    if (key === name) return rest.join('=').replace(/^['"]|['"]$/g, '');
  }
  return undefined;
}

function bridgeStatusFile(): Record<string, unknown> {
  const path = join(REPO, 'data', 'testnet', 'bridge-status.json');
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function bridgeView(node: string): Promise<Record<string, unknown>> {
  const saved = bridgeStatusFile();
  let token: Record<string, unknown> | null = null;
  try {
    token = await nodeJson(node, '/token/USDC');
  } catch {
    token = null;
  }
  const vaultOwner = String(saved.vaultOwner || solanaEnv('SOLANA_VAULT_OWNER') || '');
  const usdcMint = String(saved.usdcMint || solanaEnv('SOLANA_USDC_MINT') || SOLANA_USDC_MINT);
  let vaultAta = String(saved.vaultAta || '');
  if (!vaultAta && vaultOwner) {
    try { vaultAta = vaultUsdcAccount(vaultOwner, usdcMint); } catch { vaultAta = ''; }
  }
  return {
    tokenId: token ? String(token.id) : '',
    ticker: token ? 'USDC' : '',
    supply: token ? String(token.supply) : '0',
    mintable: Boolean(token?.mintable),
    mintAuthority: token ? String(token.mintAuthority || '') : '',
    bridgeAddress: String(saved.bridgeAddress || ''),
    vaultOwner,
    vaultAta,
    programId: String(saved.programId || solanaEnv('SOLANA_BRIDGE_PROGRAM') || ''),
    usdcMint,
    memo: MEMO_PREFIX + '<lmeow address>',
    solanaConfirmationsNeeded: SOLANA_CONFIRMATIONS_NEEDED,
    lmeowConfirmationsNeeded: LMEOW_CONFIRMATIONS_NEEDED,
    depositsMinted: Number(saved.depositsMinted) || 0,
    withdrawalsPaid: Number(saved.withdrawalsPaid) || 0,
    withdrawalsWaiting: Number(saved.withdrawalsWaiting) || 0,
    pendingDeposits: Array.isArray(saved.pendingDeposits) ? saved.pendingDeposits : [],
    pendingWithdrawals: Array.isArray(saved.pendingWithdrawals) ? saved.pendingWithdrawals : [],
    canRelease: Boolean(saved.canRelease),
    note: String(saved.note || ''),
    localUsdc: localSolanaRpc(),
  };
}

function localSolanaRpc(): boolean {
  const rpc = solanaEnv('SOLANA_RPC_URL') || '';
  return rpc.startsWith('http://127.0.0.1:') || rpc.startsWith('http://localhost:');
}

function localDeployerSecret(): Uint8Array {
  const path = join(REPO, 'data', 'testnet', 'solana-deployer.json');
  if (!existsSync(path)) throw new Error('the local Solana deployer key is missing');
  const bytes = Uint8Array.from(JSON.parse(readFileSync(path, 'utf8')) as number[]);
  if (bytes.length !== 64) throw new Error('the local Solana deployer key is not valid');
  return bytes.subarray(0, 32);
}

function send(res: ServerResponse, status: number, body: unknown, type = 'application/json', head = false): void {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, { ...PAGE_HEADERS, 'content-type': type, 'content-length': buf.length });
  res.end(head ? undefined : buf);
}

function sendRpc(res: ServerResponse, status: number, body: unknown, head = false): void {
  const buf = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, {
    ...PAGE_HEADERS,
    ...RPC_CORS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
  });
  res.end(head ? undefined : buf);
}

function rpcAccountPath(pathname: string): string | null {
  const match = /^\/rpc\/account\/([0-9a-z]{8,128})(\/tokens)?$/.exec(pathname);
  return match ? `/account/${match[1]}${match[2] ?? ''}` : null;
}

async function proxyNode(node: string, path: string, init?: RequestInit): Promise<{ status: number; body: string }> {
  const res = await fetch(node + path, { ...init, signal: AbortSignal.timeout(8000) });
  return { status: res.status, body: await res.text() };
}

function sendDownload(res: ServerResponse, pathname: string, head: boolean): boolean {
  const entry = DOWNLOAD_FILES[pathname];
  if (!entry) return false;
  const path = join(DOWNLOADS, entry.file);
  if (!existsSync(path)) {
    send(res, 404, 'That wallet download is not packed yet.', 'text/plain; charset=utf-8', head);
    return true;
  }
  const body = readFileSync(path);
  res.writeHead(200, {
    ...PAGE_HEADERS,
    'content-type': entry.type,
    'content-length': body.length,
    'content-disposition': `attachment; filename="${entry.name}"`,
    'x-download-bytes': String(statSync(path).size),
  });
  res.end(head ? undefined : body);
  return true;
}

function sendFile(res: ServerResponse, pathname: string, head: boolean): boolean {
  if (sendDownload(res, pathname, head)) return true;
  const entry = STATIC[pathname];
  if (entry) {
    send(res, 200, readFileSync(join(ROOT, entry.file), 'utf8'), entry.type, head);
    return true;
  }
  const skin = skinFile(SKIN, pathname);
  if (skin) {
    send(res, 200, skin.body, skin.type, head);
    return true;
  }
  if (pathname.startsWith('/wallet-ui/')) {
    const name = pathname.slice('/wallet-ui/'.length);
    const type = WALLET_UI_FILES[name];
    if (!type || name.includes('/') || name.includes('..')) return false;
    const body = readFileSync(join(WALLET_UI, name));
    res.writeHead(200, { ...PAGE_HEADERS, 'content-type': type, 'content-length': body.length });
    res.end(head ? undefined : body);
    return true;
  }
  if (pathname === '/static/style.css' || pathname === '/static/refresh.js') {
    const name = pathname.slice('/static/'.length);
    const type = name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8';
    send(res, 200, readFileSync(join(MONITOR_PUBLIC, name)), type, head);
    return true;
  }
  return false;
}

function explorerLayout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#080814">
<title>${title.replace(/[<>&]/g, '')}</title>
<link rel="icon" href="/skin/icon.png" type="image/png">
<link rel="stylesheet" href="/skin/skin.css">
<link rel="stylesheet" href="/static/style.css">
<link rel="stylesheet" href="/style.css">
</head>
<body data-tab="explorer">
${SKIN_ICONS}
<header class="mast">
 <div class="nav-inner">
  <a class="brand" href="/" aria-label="LMEOW launchpad"><img src="/skin/icon.png" width="44" height="45" alt=""><img src="/skin/wordmark.svg" alt="LMEOW" width="119" height="22"></a>
  <nav aria-label="Pages">
   <a href="/" data-tab-link="launch">Launchpad</a>
   <a href="/lp" data-tab-link="lp">LP</a>
   <a href="/swap" data-tab-link="swap">Swap</a>
   <a href="/bridge" data-tab-link="bridge">Bridge</a>
   <a href="/faucet" data-tab-link="faucet">Faucet</a>
   <a href="/wallet" data-tab-link="wallet">Wallet</a>
   <a href="/explorer" data-tab-link="explorer" aria-current="page">Explorer</a>
  </nav>
  <div class="wallet-slot">
   <button type="button" class="wallet-chip" id="walletBtn" aria-expanded="false" aria-controls="walletMenu">
    <span class="wallet-avatar" id="walletAvatar" aria-hidden="true"></span>
    <span id="walletLabel">Connect wallet</span>
   </button>
   <div class="wallet-menu ph-menu" id="walletMenu" hidden>
    <button type="button" class="action primary" id="connectExtBtn">Connect LMEOW Wallet</button>
    <p class="connect-ext-hint" id="connectExtHint">Use the Chrome extension, or open this site in the Android wallet dApp browser.</p>
    <div class="ph-select">
     <button type="button" class="ph-select-btn" id="walletSelectBtn" aria-haspopup="listbox" aria-expanded="false">
      <span class="ph-token-icon" id="walletSelectIcon">1</span>
      <span class="ph-select-copy">
       <strong id="walletSelectName">Wallet 1</strong>
       <small id="walletSelectMeta">empty</small>
      </span>
      <span class="ph-chevron" aria-hidden="true"></span>
     </button>
     <div class="ph-select-menu" id="walletSelectMenu" hidden role="listbox"></div>
     <select id="walletPick" class="ph-native" tabindex="-1" aria-hidden="true">
      <option value="0">Wallet 1 — empty</option>
      <option value="1">Wallet 2 — empty</option>
      <option value="2">Wallet 3 — empty</option>
      <option value="mine">My wallet</option>
     </select>
    </div>
    <div class="ph-balance">
     <div id="balance">0 LMEOW</div>
     <div class="mono" id="address">none</div>
    </div>
    <div class="ph-select">
     <button type="button" class="ph-select-btn" id="tokenSelectBtn" aria-haspopup="listbox" aria-expanded="false">
      <span class="ph-token-icon" id="tokenSelectIcon">L</span>
      <span class="ph-select-copy">
       <strong id="tokenSelectTicker">LMEOW</strong>
       <small id="tokenSelectBal">0 LMEOW</small>
      </span>
      <span class="ph-chevron" aria-hidden="true"></span>
     </button>
     <div class="ph-select-menu" id="tokenSelectMenu" hidden role="listbox"></div>
    </div>
    <div class="ph-actions">
     <button type="button" class="ph-action" id="receiveBtn">Receive</button>
     <button type="button" class="ph-action" id="sendBtn">Send</button>
    </div>
    <div id="walletHome">
     <p class="ph-section">Tokens</p>
     <div id="tokenBalances">Create a wallet to see token balances.</div>
     <p class="ph-section">LP</p>
     <div id="lpBalances">Create a wallet to see LP balances.</div>
    </div>
    <div id="receivePanel" hidden>
     <p class="ph-section">Receive</p>
     <p>Share this address to receive LMEOW or any token.</p>
     <div class="mono" id="receiveAddress">none</div>
     <button type="button" class="action primary" id="copyAddress">Copy address</button>
     <button type="button" class="action secondary" id="receiveBack">Back</button>
    </div>
    <div id="sendPanel" hidden>
     <p class="ph-section">Send</p>
     <label>To</label>
     <div class="ph-select">
      <button type="button" class="ph-select-btn" id="sendToBtn" aria-haspopup="listbox" aria-expanded="false">
       <span class="ph-token-icon" id="sendToIcon">→</span>
       <span class="ph-select-copy">
        <strong id="sendToName">Choose a wallet</strong>
        <small id="sendToMeta">or paste an address</small>
       </span>
       <span class="ph-chevron" aria-hidden="true"></span>
      </button>
      <div class="ph-select-menu" id="sendToMenu" hidden role="listbox"></div>
      <select id="sendTo" class="ph-native" tabindex="-1" aria-hidden="true"></select>
     </div>
     <input id="sendToAddr" class="mono" placeholder="Paste an address">
     <label>Amount</label>
     <input id="sendAmount" value="1">
     <button type="button" class="action primary" id="send">Send</button>
     <button type="button" class="action secondary" id="sendBack">Back</button>
    </div>
    <div id="testWalletTools">
    <button type="button" class="action primary" id="newWallet">Create test wallet</button>
    <label>Restore from 24 words</label>
    <textarea id="restoreWords" rows="3" placeholder="word word word …"></textarea>
    <button type="button" class="action secondary" id="restore">Restore into an empty slot</button>
    </div>
    <div id="mineWalletTools" hidden>
    <label>Password for My wallet</label>
    <input id="minePassword" type="password" autocomplete="current-password">
    <button type="button" class="action primary" id="unlockMine">Unlock My wallet</button>
    <button type="button" class="action secondary" id="lockMine">Lock My wallet</button>
    <label>Auto-lock My wallet</label>
    <select id="autoLock">
     <option value="60000">1 minute</option>
     <option value="300000" selected>5 minutes</option>
     <option value="900000">15 minutes</option>
     <option value="1800000">30 minutes</option>
    </select>
    <p><a href="/wallet">Open the Wallet page</a> to create, export, or restore My wallet.</p>
    </div>
    <button type="button" class="action secondary" id="showWords">Show 24 words</button>
    <p class="mono" id="mnemonic"></p>
   </div>
  </div>
 </div>
 <p class="chain-bar" id="chain">Connecting to the node…</p>
</header>
<main class="explorer part grid-skin"><div class="wrap">${body}</div></main>
<footer>
 <div class="nav-inner">
  <a class="brand" href="/"><img src="/skin/icon.png" width="44" height="45" alt=""><img src="/skin/wordmark.svg" alt="LMEOW" width="119" height="22"></a>
  <p>Every number comes from the local LMEOW test node.</p>
 </div>
</footer>
<script src="/static/refresh.js" defer></script>
<script src="/app.js"></script>
</body>
</html>`;
}

function loadSessions(path: string | undefined): void {
  sessionFile = path;
  if (!path || !existsSync(path)) return;
  const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;
  for (const [id, mnemonic] of Object.entries(raw)) {
    if (typeof mnemonic !== 'string') continue;
    sessions.set(id, keyFromMnemonic(mnemonic, 0));
    mnemonics.set(id, mnemonic);
  }
}

function saveSessions(): void {
  if (!sessionFile) return;
  const ids = [...mnemonics.keys()].slice(-50);
  const out: Record<string, string> = {};
  for (const id of ids) out[id] = mnemonics.get(id)!;
  writeFileSync(sessionFile, JSON.stringify(out));
  chmodSync(sessionFile, 0o600);
}

function loadOpen(path: string | undefined): void {
  openFile = path;
  openAddresses.length = 0;
  if (!path || !existsSync(path)) return;
  const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (!Array.isArray(raw)) return;
  for (const address of raw) {
    if (typeof address === 'string' && address && !openAddresses.includes(address)) openAddresses.push(address);
    if (openAddresses.length === 3) break;
  }
}

function saveOpen(): void {
  if (!openFile) return;
  writeFileSync(openFile, JSON.stringify(openAddresses.slice(0, 3)));
  chmodSync(openFile, 0o600);
}

function rememberOpen(address: string): void {
  if (!address) return;
  const at = openAddresses.indexOf(address);
  if (at >= 0) openAddresses.splice(at, 1);
  openAddresses.unshift(address);
  if (openAddresses.length > 3) openAddresses.length = 3;
  saveOpen();
}

function remember(session: string, mnemonic: string, key: WalletKey): void {
  sessions.set(session, key);
  mnemonics.set(session, mnemonic);
  saveSessions();
  if (activeParams) rememberOpen(encodeAddress(activeParams, key.address));
}

function walletForAddress(address: string): { session: string; address: string; mnemonic: string; key: WalletKey } | undefined {
  if (!activeParams) return undefined;
  decodeAddress(activeParams, address);
  for (const [session, mnemonic] of mnemonics) {
    const key = sessions.get(session) ?? keyFromMnemonic(mnemonic, 0);
    if (encodeAddress(activeParams, key.address) !== address) continue;
    sessions.set(session, key);
    return { session, address, mnemonic, key };
  }
  return undefined;
}

function openWallets(): Array<{ address: string }> {
  const out: Array<{ address: string }> = [];
  for (const address of openAddresses) {
    const found = walletForAddress(address);
    if (found) out.push({ address: found.address });
  }
  return out;
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

async function readBytes(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > limit) throw new Error('image must be 2 MB or smaller');
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function textField(body: Record<string, unknown>, name: string): string {
  const v = body[name];
  if (typeof v !== 'string' || v.trim() === '') throw new Error(`${name} is required`);
  return v.trim();
}

function tokenAmount(text: string, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) throw new Error('token decimals are not valid');
  if (decimals === 0) {
    if (!/^\d+$/.test(text)) throw new Error('token amount must be a whole number of units');
    const n = BigInt(text);
    if (n <= 0n) throw new Error('amount must be above zero');
    return n;
  }
  const re = new RegExp(`^\\d+(\\.\\d{1,${decimals}})?$`);
  if (!re.test(text)) throw new Error(`token amount must have up to ${decimals} decimals`);
  const [whole, frac = ''] = text.split('.');
  const n = BigInt(whole) * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals));
  if (n <= 0n) throw new Error('amount must be above zero');
  return n;
}

function coins(text: string): bigint {
  if (!/^\d+(\.\d{1,8})?$/.test(text)) throw new Error('amount must be a LMEOW number with up to 8 decimals');
  const [whole, frac = ''] = text.split('.');
  return BigInt(whole) * COIN + BigInt((frac + '00000000').slice(0, 8));
}

function units(text: string): bigint {
  if (!/^\d+$/.test(text)) throw new Error('token amount must be a whole number of units');
  const n = BigInt(text);
  if (n <= 0n) throw new Error('amount must be above zero');
  return n;
}

function loadFaucet(path: string | undefined, params: Params): WalletKey | undefined {
  if (!path) return undefined;
  const raw = JSON.parse(readFileSync(path, 'utf8')) as { mnemonic?: string };
  if (!raw.mnemonic) throw new Error('faucet file has no mnemonic');
  return keyFromMnemonic(raw.mnemonic, 0);
}

async function account(node: string, address: string): Promise<{ nonce: number; pendingNonce: number; keyKnown: boolean; balance: string }> {
  const a = await nodeJson(node, `/account/${address}`);
  return {
    nonce: Number(a.nonce),
    pendingNonce: Number(a.pendingNonce),
    keyKnown: Boolean(a.keyKnown),
    balance: String(a.balance),
  };
}

async function submit(node: string, txHex: string): Promise<string> {
  const r = await nodeJson(node, '/tx', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ hex: txHex }),
  });
  return String(r.txid);
}

function sessionKey(body: Record<string, unknown>): WalletKey {
  const id = typeof body.session === 'string' ? body.session.trim() : '';
  if (!id) throw new Error('unknown session, create a wallet first');
  const key = sessions.get(id);
  if (key) return key;
  throw new Error('unknown session, create a wallet first');
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const params = getParams(opts.network);
  activeParams = params;
  const faucet = loadFaucet(opts.faucetFile, params);
  const dataDir = opts.faucetFile ? dirname(opts.faucetFile) : undefined;
  loadSessions(dataDir ? join(dataDir, 'launchpad-sessions.json') : undefined);
  loadOpen(dataDir ? join(dataDir, 'launchpad-open.json') : undefined);
  if (openAddresses.length === 0) {
    for (const mnemonic of [...mnemonics.values()].reverse()) {
      rememberOpen(encodeAddress(params, keyFromMnemonic(mnemonic, 0).address));
      if (openWallets().length >= 3) break;
    }
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const read = req.method === 'GET' || req.method === 'HEAD';
      if (url.pathname === '/rpc' || url.pathname.startsWith('/rpc/')) {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { ...PAGE_HEADERS, ...RPC_CORS });
          res.end();
          return;
        }
        if (read && url.pathname === '/rpc/status') {
          const proxied = await proxyNode(opts.node, '/status');
          return sendRpc(res, proxied.status, proxied.body, req.method === 'HEAD');
        }
        const accountPath = read ? rpcAccountPath(url.pathname) : null;
        if (accountPath) {
          const proxied = await proxyNode(opts.node, accountPath);
          return sendRpc(res, proxied.status, proxied.body, req.method === 'HEAD');
        }
        if (req.method === 'POST' && url.pathname === '/rpc/tx') {
          const body = await readBody(req);
          const hex = textField(body, 'hex').toLowerCase();
          if (!/^[0-9a-f]+$/.test(hex) || hex.length < 16 || hex.length > 100_000 || hex.length % 2 !== 0) {
            return sendRpc(res, 400, { error: 'transaction hex is not valid' });
          }
          const proxied = await proxyNode(opts.node, '/tx', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ hex }),
          });
          return sendRpc(res, proxied.status, proxied.body);
        }
        return sendRpc(res, 404, { error: 'not found' });
      }
      if (read && url.pathname === '/dex') {
        res.writeHead(303, { ...PAGE_HEADERS, location: '/swap' });
        res.end();
        return;
      }
      if (read && sendFile(res, url.pathname, req.method === 'HEAD')) return;
      if (read && (url.pathname === '/explorer' || url.pathname.startsWith('/explorer/'))) {
        let tipHeight: number | null = null;
        let tipId: string | null = null;
        try {
          const status = await nodeJson(opts.node, '/status');
          tipHeight = Number(status.height);
          tipId = typeof status.tipId === 'string' ? status.tipId : null;
        } catch {
          tipHeight = null;
        }
        const page = await explorerPage({
          params,
          nodeUrl: opts.node,
          nodeName: 'local test node',
          tipHeight,
          tipId,
          now: Date.now() / 1000,
          timeoutMs: 8000,
          cache: EXPLORER_CACHE,
          summary: null,
        }, url.pathname, url.searchParams);
        if (page.redirect) {
          res.writeHead(303, { ...PAGE_HEADERS, location: page.redirect });
          res.end();
          return;
        }
        if (page.bare) return send(res, page.status, page.body, 'text/html; charset=utf-8', req.method === 'HEAD');
        return send(res, page.status, explorerLayout(`${page.title} | LMEOW explorer`, page.body), 'text/html; charset=utf-8', req.method === 'HEAD');
      }
      if (read && url.pathname.startsWith('/ipfs/')) {
        const cid = url.pathname.slice('/ipfs/'.length);
        const image = readImage(REPO, cid);
        if (!image) return send(res, 404, { error: 'image not found' });
        return send(res, 200, image.body, image.type, req.method === 'HEAD');
      }
      if (req.method === 'POST' && url.pathname === '/api/ipfs') {
        const bytes = await readBytes(req, MAX_IMAGE_BYTES);
        return send(res, 200, storeImage(REPO, bytes, parseImageKind(url.searchParams.get('kind'))));
      }
      if (read && url.pathname === '/api/status') {
        const status = await nodeJson(opts.node, '/status');
        const faucetAddr = faucet ? encodeAddress(params, faucet.address) : null;
        let faucetBalance = '0';
        if (faucetAddr) {
          try {
            faucetBalance = String((await nodeJson(opts.node, `/account/${faucetAddr}`)).balance);
          } catch {
            faucetBalance = '0';
          }
        }
        return send(res, 200, { status, faucet: faucetAddr, faucetBalance, faucetAmount: FAUCET_AMOUNT.toString() }, 'application/json', req.method === 'HEAD');
      }
      if (read && url.pathname === '/api/tokens') {
        return send(res, 200, await nodeJson(opts.node, '/tokens'), 'application/json', req.method === 'HEAD');
      }
      if (read && url.pathname === '/api/pools') {
        return send(res, 200, await nodeJson(opts.node, '/pools'), 'application/json', req.method === 'HEAD');
      }
      if (read && url.pathname.startsWith('/api/tx/')) {
        const txid = url.pathname.slice('/api/tx/'.length);
        return send(res, 200, await nodeJson(opts.node, `/tx/${txid}`), 'application/json', req.method === 'HEAD');
      }
      if (read && url.pathname.startsWith('/api/account/')) {
        const address = url.pathname.slice('/api/account/'.length);
        const [acct, tokens, lp] = await Promise.all([
          nodeJson(opts.node, `/account/${address}`),
          nodeJson(opts.node, `/account/${address}/tokens`),
          nodeJson(opts.node, `/account/${address}/lp`),
        ]);
        return send(res, 200, { account: acct, tokens: tokens.tokens, lp: lp.lp }, 'application/json', req.method === 'HEAD');
      }
      if (req.method === 'POST' && url.pathname === '/api/session') {
        const body = await readBody(req);
        const key = sessionKey(body);
        const address = encodeAddress(params, key.address);
        const found = walletForAddress(address);
        if (!found || found.session !== (typeof body.session === 'string' ? body.session.trim() : '')) {
          throw new Error('unknown session, create a wallet first');
        }
        return send(res, 200, { session: found.session, address });
      }
      if (read && url.pathname === '/api/open') {
        return send(res, 200, { wallets: openWallets() }, 'application/json', req.method === 'HEAD');
      }
      if (req.method === 'POST' && url.pathname === '/api/open') {
        const body = await readBody(req);
        const addresses = Array.isArray(body.addresses) ? body.addresses : [];
        openAddresses.length = 0;
        for (const value of addresses) {
          if (typeof value !== 'string' || !value.trim()) continue;
          const address = value.trim();
          if (!walletForAddress(address) || openAddresses.includes(address)) continue;
          openAddresses.push(address);
          if (openAddresses.length === 3) break;
        }
        saveOpen();
        return send(res, 200, { wallets: openWallets() });
      }
      if (req.method === 'POST' && url.pathname === '/api/wallet') {
        const { newMnemonic } = await import('../core/index.ts');
        const mnemonic = newMnemonic();
        const key = keyFromMnemonic(mnemonic, 0);
        const session = randomBytes(16).toString('hex');
        remember(session, mnemonic, key);
        return send(res, 200, { session, address: encodeAddress(params, key.address), mnemonic });
      }
      if (req.method === 'POST' && url.pathname === '/api/restore') {
        const body = await readBody(req);
        const mnemonic = textField(body, 'mnemonic');
        const key = keyFromMnemonic(mnemonic, 0);
        const session = randomBytes(16).toString('hex');
        remember(session, mnemonic, key);
        return send(res, 200, { session, address: encodeAddress(params, key.address) });
      }
      if (req.method === 'POST' && url.pathname === '/api/reopen') {
        const body = await readBody(req);
        const key = sessionKey(body);
        const address = encodeAddress(params, key.address);
        rememberOpen(address);
        return send(res, 200, { session: typeof body.session === 'string' ? body.session.trim() : '', address });
      }
      if (req.method === 'POST' && url.pathname === '/api/faucet') {
        if (!faucet) throw new Error('this launchpad has no faucet');
        const body = await readBody(req);
        const address = textField(body, 'address');
        decodeAddress(params, address);
        const paid = faucetBusy.then(async () => {
          const from = encodeAddress(params, faucet.address);
          const acct = await account(opts.node, from);
          if (BigInt(acct.balance) < FAUCET_AMOUNT + COIN) throw new Error('the faucet is still filling, wait for more blocks');
          const draft = signPayment(params, faucet, { height: 1, keyKnown: acct.keyKnown }, {
            nonce: acct.pendingNonce,
            to: decodeAddress(params, address),
            amount: FAUCET_AMOUNT,
            fee: 0n,
          });
          const tx = signPayment(params, faucet, { height: 1, keyKnown: acct.keyKnown }, {
            nonce: acct.pendingNonce,
            to: decodeAddress(params, address),
            amount: FAUCET_AMOUNT,
            fee: minFeeForTx(params, draft),
          });
          return await submit(opts.node, toHex(serializeTx(tx)));
        });
        faucetBusy = paid.then(() => undefined, () => undefined);
        const txid = await paid;
        return send(res, 200, { txid, amount: FAUCET_AMOUNT.toString() });
      }
      if (req.method === 'POST' && url.pathname === '/api/tx') {
        const body = await readBody(req);
        const hex = textField(body, 'hex').toLowerCase();
        if (!/^[0-9a-f]+$/.test(hex) || hex.length < 16 || hex.length > 100_000 || hex.length % 2 !== 0) {
          throw new Error('transaction hex is not valid');
        }
        const txid = await submit(opts.node, hex);
        return send(res, 200, { txid });
      }
      if (req.method === 'POST' && url.pathname === '/api/send') {
        const body = await readBody(req);
        const key = sessionKey(body);
        const to = textField(body, 'to');
        decodeAddress(params, to);
        const amount = coins(textField(body, 'amount'));
        const address = encodeAddress(params, key.address);
        const acct = await account(opts.node, address);
        const draft = signPayment(params, key, { height: 1, keyKnown: acct.keyKnown }, {
          nonce: acct.pendingNonce,
          to: decodeAddress(params, to),
          amount,
          fee: 0n,
        });
        const tx = signPayment(params, key, { height: 1, keyKnown: acct.keyKnown }, {
          nonce: acct.pendingNonce,
          to: decodeAddress(params, to),
          amount,
          fee: minFeeForTx(params, draft),
        });
        const txid = await submit(opts.node, toHex(serializeTx(tx)));
        return send(res, 200, { txid, amount: amount.toString() });
      }
      if (req.method === 'POST' && url.pathname === '/api/token-send') {
        const body = await readBody(req);
        const key = sessionKey(body);
        const to = textField(body, 'to');
        decodeAddress(params, to);
        const tokenId = Buffer.from(textField(body, 'tokenId'), 'hex');
        const listed = await nodeJson(opts.node, '/tokens');
        const token = (listed.tokens as Array<{ id: string; decimals: number }>).find((row) => row.id === tokenId.toString('hex'));
        if (!token) throw new Error('unknown token');
        const amount = tokenAmount(textField(body, 'amount'), Number(token.decimals));
        const address = encodeAddress(params, key.address);
        const acct = await account(opts.node, address);
        const draft = signTokenPayment(params, key, { keyKnown: acct.keyKnown }, {
          nonce: acct.pendingNonce,
          to: decodeAddress(params, to),
          tokenId,
          amount,
          fee: 0n,
        });
        const tx = signTokenPayment(params, key, { keyKnown: acct.keyKnown }, {
          nonce: acct.pendingNonce,
          to: decodeAddress(params, to),
          tokenId,
          amount,
          fee: minFeeForTx(params, draft),
        });
        const txid = await submit(opts.node, toHex(serializeTx(tx)));
        return send(res, 200, { txid, amount: amount.toString() });
      }
      if (req.method === 'POST' && url.pathname === '/api/launch') {
        const body = await readBody(req);
        const key = sessionKey(body);
        const ticker = textField(body, 'ticker').toUpperCase();
        const name = textField(body, 'name');
        if (body.decimals !== undefined && Number(body.decimals) !== 6) throw new Error('tokens use 6 decimals');
        const decimals = 6;
        const mintable = body.mintable === true || body.mintable === 'true';
        const wholeSupply = String(body.supply ?? (mintable ? '0' : '1000000'));
        if (!/^\d+$/.test(wholeSupply)) throw new Error('starting supply must be a whole number');
        const supply = BigInt(wholeSupply) * 10n ** BigInt(decimals);
        if ((!mintable && supply <= 0n) || supply > 18446744073709551615n) throw new Error('that supply is too large for these decimals');
        const metadataText = typeof body.metadata === 'string' ? body.metadata.trim() : '';
        const metadata = utf8(metadataText);
        if (metadata.length > params.maxTokenMetadataBytes) throw new Error(`metadata must be ${params.maxTokenMetadataBytes} bytes or less`);
        const address = encodeAddress(params, key.address);
        const acct = await account(opts.node, address);
        const fields = { nonce: acct.pendingNonce, ticker: utf8(ticker), name: utf8(name), decimals, supply, fee: 0n, metadata };
        const draft = mintable ? signMintableTokenCreate(params, key, fields) : signTokenCreate(params, key, fields);
        const signed = { ...fields, fee: minFeeForTx(params, draft) };
        const tx = mintable ? signMintableTokenCreate(params, key, signed) : signTokenCreate(params, key, signed);
        const txid = await submit(opts.node, toHex(serializeTx(tx)));
        return send(res, 200, { txid, ticker });
      }
      if (req.method === 'POST' && url.pathname === '/api/mint') {
        const body = await readBody(req);
        const key = sessionKey(body);
        const tokenId = Buffer.from(textField(body, 'tokenId'), 'hex');
        const listed = await nodeJson(opts.node, `/token/${toHex(tokenId)}`);
        if (!listed.mintable) throw new Error('that token is not mintable');
        const amount = tokenAmount(textField(body, 'amount'), Number(listed.decimals));
        const toText = typeof body.to === 'string' && body.to.trim() !== '' ? body.to.trim() : encodeAddress(params, key.address);
        const to = decodeAddress(params, toText);
        const mintId = randomBytes(64);
        const address = encodeAddress(params, key.address);
        const acct = await account(opts.node, address);
        const draft = signTokenMint(params, key, { nonce: acct.pendingNonce, to, tokenId, amount, mintId, fee: 0n });
        const tx = signTokenMint(params, key, {
          nonce: acct.pendingNonce,
          to,
          tokenId,
          amount,
          mintId,
          fee: minFeeForTx(params, draft),
        });
        const txid = await submit(opts.node, toHex(serializeTx(tx)));
        return send(res, 200, { txid, mintId: toHex(mintId) });
      }
      if (req.method === 'POST' && url.pathname === '/api/burn') {
        const body = await readBody(req);
        const key = sessionKey(body);
        const tokenId = Buffer.from(textField(body, 'tokenId'), 'hex');
        const listed = await nodeJson(opts.node, `/token/${toHex(tokenId)}`);
        if (!listed.mintable) throw new Error('that token is not mintable');
        const amount = tokenAmount(textField(body, 'amount'), Number(listed.decimals));
        const burnId = typeof body.burnId === 'string' && /^[0-9a-fA-F]{128}$/.test(body.burnId.trim())
          ? fromHex(body.burnId.trim().toLowerCase())
          : randomBytes(64);
        const address = encodeAddress(params, key.address);
        const acct = await account(opts.node, address);
        const draft = signTokenBurn(params, key, { nonce: acct.pendingNonce, tokenId, amount, burnId, fee: 0n });
        const tx = signTokenBurn(params, key, {
          nonce: acct.pendingNonce,
          tokenId,
          amount,
          burnId,
          fee: minFeeForTx(params, draft),
        });
        const txid = await submit(opts.node, toHex(serializeTx(tx)));
        return send(res, 200, { txid, burnId: toHex(burnId) });
      }
      if (req.method === 'POST' && url.pathname === '/api/airdrop') {
        const body = await readBody(req);
        const key = sessionKey(body);
        const asset = textField(body, 'asset');
        const lines = textField(body, 'lines').split(/\n/).map((line) => line.trim()).filter(Boolean);
        if (lines.length < 2 || lines.length > params.maxMultiSendOutputs) {
          throw new Error(`an airdrop needs 2 to ${params.maxMultiSendOutputs} recipients`);
        }
        let decimals = 8;
        let tokenId: Uint8Array | undefined;
        if (asset !== 'lmeow') {
          tokenId = Buffer.from(asset, 'hex');
          const listed = await nodeJson(opts.node, `/token/${asset}`);
          decimals = Number(listed.decimals);
        }
        const outputs = lines.map((line) => {
          const parts = line.split(/\s+/);
          if (parts.length !== 2) throw new Error('each airdrop line needs an address and an amount');
          return {
            to: decodeAddress(params, parts[0]),
            amount: asset === 'lmeow' ? coins(parts[1]) : tokenAmount(parts[1], decimals),
          };
        });
        const address = encodeAddress(params, key.address);
        const acct = await account(opts.node, address);
        const fields = { nonce: acct.pendingNonce, outputs, fee: 0n, tokenId };
        const draft = tokenId ? signTokenMultiSend(params, key, fields) : signLmeowMultiSend(params, key, fields);
        const tx = tokenId
          ? signTokenMultiSend(params, key, { ...fields, fee: minFeeForTx(params, draft) })
          : signLmeowMultiSend(params, key, { ...fields, fee: minFeeForTx(params, draft) });
        const txid = await submit(opts.node, toHex(serializeTx(tx)));
        return send(res, 200, { txid });
      }
      if (read && url.pathname === '/api/bridge') {
        return send(res, 200, await bridgeView(opts.node), 'application/json', req.method === 'HEAD');
      }
      if (read && url.pathname === '/api/bridge/balance') {
        const owner = url.searchParams.get('owner') ?? '';
        decodeSolanaOwner(owner);
        const view = await bridgeView(opts.node);
        const rpcUrl = solanaEnv('SOLANA_RPC_URL') || 'https://api.mainnet-beta.solana.com';
        return send(res, 200, await usdcBalance(rpcUrl, owner, String(view.usdcMint)), 'application/json', req.method === 'HEAD');
      }
      if (read && url.pathname === '/api/bridge/solana-tx') {
        const signature = url.searchParams.get('signature') ?? '';
        if (!signature) throw new Error('signature is required');
        const rpcUrl = solanaEnv('SOLANA_RPC_URL') || 'https://api.mainnet-beta.solana.com';
        const view = readSolanaConfirmations(await signatureStatus(rpcUrl, signature));
        return send(res, 200, { signature, ...view }, 'application/json', req.method === 'HEAD');
      }
      if (read && url.pathname.startsWith('/api/bridge/lmeow-tx/')) {
        const txid = url.pathname.slice('/api/bridge/lmeow-tx/'.length);
        const found = await nodeJson(opts.node, `/tx/${txid}`);
        const view = readLmeowConfirmations(Number(found.confirmations) || 0, Boolean(found.mempool));
        return send(res, 200, { txid, height: found.height, ...view }, 'application/json', req.method === 'HEAD');
      }
      if (req.method === 'POST' && url.pathname === '/api/bridge/deposit') {
        const body = await readBody(req);
        const view = await bridgeView(opts.node);
        if (!view.mintable) throw new Error('USDC is not launched on this chain yet');
        const vaultOwner = String(view.vaultOwner || '');
        if (!vaultOwner) throw new Error('the Solana vault is not configured yet');
        const lmeowAddress = textField(body, 'lmeowAddress');
        decodeAddress(params, lmeowAddress);
        const payer = textField(body, 'solanaOwner');
        decodeSolanaOwner(payer);
        const amount = tokenAmount(textField(body, 'amount'), 6);
        const rpcUrl = solanaEnv('SOLANA_RPC_URL') || 'https://api.mainnet-beta.solana.com';
        const programId = String(view.programId || '');
        const built = programId
          ? await buildProgramDeposit({
            rpcUrl,
            payer,
            programId,
            usdcMint: String(view.usdcMint),
            amount,
            lmeowAddress,
          })
          : await buildDepositTransaction({
            rpcUrl,
            payer,
            vaultOwner,
            amount,
            memo: MEMO_PREFIX + lmeowAddress,
            usdcMint: String(view.usdcMint),
          });
        return send(res, 200, built);
      }
      if (req.method === 'POST' && url.pathname === '/api/bridge/submit') {
        const body = await readBody(req);
        const rpcUrl = solanaEnv('SOLANA_RPC_URL') || 'https://api.mainnet-beta.solana.com';
        const encoding = body.encoding === 'base64' ? 'base64' : 'base58';
        const signature = await submitSignedTransaction(rpcUrl, textField(body, 'transaction'), encoding);
        return send(res, 200, { signature });
      }
      if (req.method === 'POST' && url.pathname === '/api/bridge/faucet') {
        if (!localSolanaRpc()) throw new Error('test USDC is only available on the local Solana network');
        const body = await readBody(req);
        const owner = textField(body, 'solanaOwner');
        decodeSolanaOwner(owner);
        const view = await bridgeView(opts.node);
        const rpcUrl = solanaEnv('SOLANA_RPC_URL') || '';
        const funded = await fundLocalUsdc({
          rpcUrl,
          payerSecret: localDeployerSecret(),
          owner,
          usdcMint: String(view.usdcMint),
          amount: 100_000_000n,
        });
        return send(res, 200, { ...funded, amount: '100000000' });
      }
      if (read && url.pathname === '/api/rewards') {
        const token = url.searchParams.get('token') ?? '';
        return send(res, 200, await nodeJson(opts.node, `/token/${encodeURIComponent(token)}/rewards`), 'application/json', req.method === 'HEAD');
      }
      if (req.method === 'POST' && url.pathname === '/api/bind') {
        const body = await readBody(req);
        if (typeof body.solanaSecret === 'string' && body.solanaSecret.trim()) {
          throw new Error('sign the Solana bind in the browser; do not send the Solana secret');
        }
        const key = sessionKey(body);
        const ownerText = textField(body, 'solanaOwner');
        const solanaOwner = /^[0-9a-fA-F]{64}$/.test(ownerText) ? fromHex(ownerText.toLowerCase()) : decodeSolanaOwner(ownerText);
        const solanaSignature = fromHex(textField(body, 'solanaSignature').toLowerCase());
        const message = rewardBindMessage(params, key.address, solanaOwner);
        if (!verifySolanaClaim(solanaOwner, message, solanaSignature)) throw new Error('the Solana holder signature does not verify');
        const address = encodeAddress(params, key.address);
        const acct = await account(opts.node, address);
        const draft = signTokenRewardBind(params, key, { nonce: acct.pendingNonce, fee: 0n, solanaOwner, solanaSignature });
        const tx = signTokenRewardBind(params, key, {
          nonce: acct.pendingNonce,
          fee: minFeeForTx(params, draft),
          solanaOwner,
          solanaSignature,
        });
        const txid = await submit(opts.node, toHex(serializeTx(tx)));
        return send(res, 200, { txid, lmeow: address, solanaOwner: encodeSolanaOwner(solanaOwner) });
      }
      if (req.method === 'POST' && url.pathname === '/api/claim') {
        const body = await readBody(req);
        if (typeof body.solanaSecret === 'string' && body.solanaSecret.trim()) {
          throw new Error('sign the Solana claim in the browser; do not send the Solana secret');
        }
        const key = sessionKey(body);
        const tokenId = Buffer.from(textField(body, 'tokenId'), 'hex');
        const rewards = await nodeJson(opts.node, `/token/${toHex(tokenId)}/rewards`);
        if (rewards.openHeight === null || rewards.openHeight === undefined) throw new Error('the oracle has not published the Solana snapshot yet');
        const ownerText = textField(body, 'solanaOwner');
        const solanaOwner = /^[0-9a-fA-F]{64}$/.test(ownerText) ? fromHex(ownerText.toLowerCase()) : decodeSolanaOwner(ownerText);
        const solanaSignature = fromHex(textField(body, 'solanaSignature').toLowerCase());
        const ownerBase58 = encodeSolanaOwner(solanaOwner);
        const row = Array.isArray(rewards.holders) ? rewards.holders.find((h: { owner?: string }) => h.owner === ownerBase58) : undefined;
        if (!row) throw new Error('this Solana wallet was not in the holder snapshot');
        if (row.claimed) throw new Error('this Solana wallet already claimed that reward');
        if (!row.lmeow) throw new Error('bind this Solana wallet to a LMEOW address first');
        if (row.lmeow !== encodeAddress(params, key.address)) throw new Error('this reward pays the LMEOW address bound to that Solana wallet');
        const amount = BigInt(String(row.amount));
        if (amount <= 0n) throw new Error('this snapshot share rounds to zero');
        const message = rewardClaimMessage(params, tokenId, key.address, amount, solanaOwner);
        if (!verifySolanaClaim(solanaOwner, message, solanaSignature)) throw new Error('the Solana holder signature does not verify');
        const address = encodeAddress(params, key.address);
        const acct = await account(opts.node, address);
        const draft = signTokenRewardClaim(params, key, { nonce: acct.pendingNonce, tokenId, amount, fee: 0n, solanaOwner, solanaSignature });
        const tx = signTokenRewardClaim(params, key, {
          nonce: acct.pendingNonce,
          tokenId,
          amount,
          fee: minFeeForTx(params, draft),
          solanaOwner,
          solanaSignature,
        });
        const txid = await submit(opts.node, toHex(serializeTx(tx)));
        return send(res, 200, { txid, amount: amount.toString() });
      }
      if (req.method === 'POST' && url.pathname === '/api/liquidity') {
        const body = await readBody(req);
        const key = sessionKey(body);
        const tokenId = Buffer.from(textField(body, 'tokenId'), 'hex');
        const lmeowAmount = coins(textField(body, 'lmeow'));
        const tokenAmount = units(textField(body, 'token'));
        const address = encodeAddress(params, key.address);
        const acct = await account(opts.node, address);
        let pool: Pool | undefined;
        try {
          const p = await nodeJson(opts.node, `/pool/${toHex(tokenId)}`);
          pool = { tokenId, lmeow: BigInt(String(p.lmeow)), token: BigInt(String(p.token)), lpSupply: BigInt(String(p.lpSupply)) };
        } catch {
          pool = undefined;
        }
        const quote = quoteAdd(pool, lmeowAmount, tokenAmount);
        const draft = signPoolLiquidity(params, key, {
          nonce: acct.pendingNonce,
          tokenId,
          lmeowAmount,
          tokenAmount,
          minLp: quote.lp,
          fee: 0n,
        });
        const tx = signPoolLiquidity(params, key, {
          nonce: acct.pendingNonce,
          tokenId,
          lmeowAmount,
          tokenAmount,
          minLp: quote.lp,
          fee: minFeeForTx(params, draft),
        });
        const txid = await submit(opts.node, toHex(serializeTx(tx)));
        return send(res, 200, { txid, lp: quote.lp.toString() });
      }
      if (req.method === 'POST' && url.pathname === '/api/swap') {
        const body = await readBody(req);
        const key = sessionKey(body);
        const tokenId = Buffer.from(textField(body, 'tokenId'), 'hex');
        const side = Number(body.side);
        if (side !== 0 && side !== 1) throw new Error('side must be 0 or 1');
        const listed = await nodeJson(opts.node, '/tokens');
        const token = (listed.tokens as Array<{ id: string; decimals: number }>).find((row) => row.id === tokenId.toString('hex'));
        if (!token) throw new Error('unknown token');
        const amount = side === 0 ? coins(textField(body, 'amount')) : tokenAmount(textField(body, 'amount'), Number(token.decimals));
        const p = await nodeJson(opts.node, `/pool/${toHex(tokenId)}`);
        const pool = { tokenId, lmeow: BigInt(String(p.lmeow)), token: BigInt(String(p.token)), lpSupply: BigInt(String(p.lpSupply)) };
        const out = side === 0 ? quoteSwap(amount, pool.lmeow, pool.token) : quoteSwap(amount, pool.token, pool.lmeow);
        const minOut = (out * 99n) / 100n;
        const address = encodeAddress(params, key.address);
        const acct = await account(opts.node, address);
        const draft = signSwap(params, key, { nonce: acct.pendingNonce, tokenId, side, amount, minOut, fee: 0n });
        const tx = signSwap(params, key, {
          nonce: acct.pendingNonce,
          tokenId,
          side,
          amount,
          minOut,
          fee: minFeeForTx(params, draft),
        });
        const txid = await submit(opts.node, toHex(serializeTx(tx)));
        return send(res, 200, { txid, out: out.toString() });
      }
      if (req.method === 'POST' && url.pathname === '/api/remove') {
        const body = await readBody(req);
        const key = sessionKey(body);
        const tokenId = Buffer.from(textField(body, 'tokenId'), 'hex');
        const lpAmount = units(textField(body, 'lp'));
        const address = encodeAddress(params, key.address);
        const acct = await account(opts.node, address);
        const draft = signRemoveLiquidity(params, key, {
          nonce: acct.pendingNonce,
          tokenId,
          lpAmount,
          minLmeow: 1n,
          minToken: 1n,
          fee: 0n,
        });
        const tx = signRemoveLiquidity(params, key, {
          nonce: acct.pendingNonce,
          tokenId,
          lpAmount,
          minLmeow: 1n,
          minToken: 1n,
          fee: minFeeForTx(params, draft),
        });
        const txid = await submit(opts.node, toHex(serializeTx(tx)));
        return send(res, 200, { txid });
      }
      send(res, 404, { error: 'not found' });
    } catch (err) {
      send(res, 400, { error: (err as Error).message });
    }
  });

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${opts.port} is already in use. Open http://127.0.0.1:${opts.port} if the launchpad is already running.`);
    } else {
      console.error(err.message);
    }
    process.exit(1);
  });
  server.listen(opts.port, opts.host, () => {
    console.log(`Launchpad: http://127.0.0.1:${opts.port}`);
    console.log(`Node: ${opts.node}`);
  });
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
