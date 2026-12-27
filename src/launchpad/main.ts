// Basic token launchpad and DEX for a local LMEOW node.
// Usage: node src/launchpad/main.ts [--node http://127.0.0.1:29332] [--host 0.0.0.0] [--port 8080] [--faucet-file path]
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { explorerPage, newExplorerCache } from '../monitor/explorer.ts';
import { MAX_IMAGE_BYTES, readImage, storeImage } from './ipfs.ts';
import { SKIN_ICONS, loadSkin, skinFile } from '../skin/skin.ts';
import {
  COIN,
  decodeAddress,
  encodeAddress,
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
  signTokenCreate,
  signTokenPayment,
  toHex,
  utf8,
} from '../core/index.ts';
import type { NetworkName, Params, Pool, WalletKey } from '../core/index.ts';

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
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
};
const SKIN = loadSkin();
const EXPLORER_CACHE = newExplorerCache();
const MONITOR_PUBLIC = join(ROOT, '..', 'monitor', 'public');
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

function send(res: ServerResponse, status: number, body: unknown, type = 'application/json', head = false): void {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, { ...PAGE_HEADERS, 'content-type': type, 'content-length': buf.length });
  res.end(head ? undefined : buf);
}

function sendFile(res: ServerResponse, pathname: string, head: boolean): boolean {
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

function openWallets(): Array<{ session: string; address: string; mnemonic: string }> {
  const out: Array<{ session: string; address: string; mnemonic: string }> = [];
  for (const address of openAddresses) {
    const found = walletForAddress(address);
    if (found) out.push({ session: found.session, address: found.address, mnemonic: found.mnemonic });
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
  if (id) {
    const key = sessions.get(id);
    if (key) return key;
  }
  const address = typeof body.address === 'string' ? body.address.trim() : '';
  if (address) {
    const found = walletForAddress(address);
    if (found) return found.key;
    throw new Error('this launchpad has no stored words for that address');
  }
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
        return send(res, 200, storeImage(REPO, bytes));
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
        return send(res, 200, { session: found?.session || (typeof body.session === 'string' ? body.session : ''), address, mnemonic: found?.mnemonic });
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
        return send(res, 200, { session, address: encodeAddress(params, key.address), mnemonic });
      }
      if (req.method === 'POST' && url.pathname === '/api/reopen') {
        const body = await readBody(req);
        const address = textField(body, 'address');
        const found = walletForAddress(address);
        if (!found) throw new Error('this launchpad has no stored words for that address');
        rememberOpen(found.address);
        return send(res, 200, { session: found.session, address: found.address, mnemonic: found.mnemonic });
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
        const wholeSupply = String(body.supply ?? '1000000');
        if (!/^\d+$/.test(wholeSupply)) throw new Error('starting supply must be a whole number');
        const supply = BigInt(wholeSupply) * 10n ** BigInt(decimals);
        if (supply <= 0n || supply > 18446744073709551615n) throw new Error('that supply is too large for these decimals');
        const metadataText = typeof body.metadata === 'string' ? body.metadata.trim() : '';
        const metadata = utf8(metadataText);
        if (metadata.length > params.maxTokenMetadataBytes) throw new Error(`metadata must be ${params.maxTokenMetadataBytes} bytes or less`);
        const address = encodeAddress(params, key.address);
        const acct = await account(opts.node, address);
        const draft = signTokenCreate(params, key, { nonce: acct.pendingNonce, ticker: utf8(ticker), name: utf8(name), decimals, supply, fee: 0n, metadata });
        const tx = signTokenCreate(params, key, {
          nonce: acct.pendingNonce,
          ticker: utf8(ticker),
          name: utf8(name),
          decimals,
          supply,
          fee: minFeeForTx(params, draft),
          metadata,
        });
        const txid = await submit(opts.node, toHex(serializeTx(tx)));
        return send(res, 200, { txid, ticker });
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
