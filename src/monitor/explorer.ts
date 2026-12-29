import { BACKUP_PUBKEY_BYTES, BACKUP_SIG_BYTES, BURN_ID_BYTES, HASH_BYTES, PUBKEY_BYTES, SIG_BYTES, SOLANA_SIG_BYTES, decodeAddress, encodeAddress, encodeSolanaOwner, fromHex, isValidAddress, minFee, toHex, tokenIdOf } from '../core/index.ts';
import type { Params } from '../core/index.ts';
import { getJson, NotFoundError } from './client.ts';
import { readAccount, readBlock, readHistory, readTx } from './shapes.ts';
import type { BlockInfo } from './shapes.ts';
import { fmtCoins, fmtRate, fmtSeconds } from './watcher.ts';
import type { Snapshot } from './watcher.ts';
import { esc, fmtInt, fmtTime, fmtWhen, plural, shortId } from './html.ts';
import { BoundedCache, mapLimit } from './cache.ts';

export interface PageResult {
  status: number;
  title: string;
  body: string;
  redirect?: string;
  // True when body is only the live part of the latest blocks page, for the page's own refresh.
  bare?: boolean;
}

export interface ExplorerContext {
  params: Params;
  nodeUrl: string | null;
  nodeName: string | null;
  tipHeight: number | null;
  now: number;
  timeoutMs: number;
  tipId?: string | null;
  siteUrl?: string | null;
  cache?: ExplorerCache | null;
  summary?: Snapshot | null;
}

const HEX64 = /^[0-9a-f]{64}$/;

export const PER_CHOICES = [10, 25, 50, 100];
export const DEFAULT_PER = 25;
// The node lists at most this many transactions of one address.
export const HISTORY_CAP = 500;
const MAX_PAGE = 999_999_999;
const NODE_CALLS_AT_ONCE = 16;

export interface Paging {
  per: number;
  page: number;
}

// Strict reading of ?per= and ?page=. Anything else, or a second copy of either, is refused.
export function readPaging(q: URLSearchParams): Paging | null {
  const pers = q.getAll('per');
  const pages = q.getAll('page');
  if (pers.length > 1 || pages.length > 1) return null;
  let per = DEFAULT_PER;
  if (pers.length === 1) {
    if (!PER_CHOICES.map(String).includes(pers[0])) return null;
    per = Number(pers[0]);
  }
  let page = 1;
  if (pages.length === 1) {
    if (!/^[1-9]\d{0,8}$/.test(pages[0])) return null;
    page = Math.min(Number(pages[0]), MAX_PAGE);
  }
  return { per, page };
}

interface CachedBlock {
  at: number;
  tipId: string | null;
  value: Promise<BlockInfo>;
}

export interface ExplorerCache {
  blocks: BoundedCache<CachedBlock>;
  clock: () => number;
}

// A block is kept 2 seconds in any case, as long as the tip has not moved, and 10 minutes
// once it is buried deeper than any reorg the chain allows.
const FRESH_MS = 2000;
const SAME_TIP_MS = 60_000;
const DEEP_MS = 600_000;

export function newExplorerCache(clock: () => number = () => Date.now(), max = 4096): ExplorerCache {
  return { blocks: new BoundedCache<CachedBlock>(max), clock };
}

function blockAt(ctx: ExplorerContext, h: number): Promise<BlockInfo> {
  const c = ctx.cache;
  if (!c) return node(ctx, `/block/${h}`, readBlock);
  const now = c.clock();
  const key = String(h);
  const tipId = ctx.tipId ?? null;
  const deep = ctx.tipHeight !== null && h <= ctx.tipHeight - 2 * ctx.params.maxReorgDepth;
  const hit = c.blocks.get(key);
  if (hit) {
    const age = now - hit.at;
    if (age < FRESH_MS || (tipId !== null && hit.tipId === tipId && age < SAME_TIP_MS) || (deep && age < DEEP_MS)) return hit.value;
  }
  const value = node(ctx, `/block/${h}`, readBlock);
  const entry: CachedBlock = { at: now, tipId, value };
  c.blocks.set(key, entry);
  value.catch(() => c.blocks.delete(key, entry));
  return value;
}

export function searchBox(value = ''): string {
  return `<form class="search" action="/explorer/search" method="get" role="search">
<label for="q">Look up a block height, block id, transaction id, address, token ticker or CA</label>
<div><input id="q" name="q" type="search" value="${esc(value)}" autocomplete="off" spellcheck="false"><button type="submit"><svg class="icon" aria-hidden="true"><use href="#search"/></svg><span>Find</span></button></div>
</form>`;
}

function notFound(what: string): PageResult {
  return {
    status: 404,
    title: 'Not found',
    body: `<h1>Not found</h1><p class="lead">No block, transaction, address or token matches <code>${esc(what)}</code> on this network.</p>
<p>Check that it was copied in full. A transaction sent a moment ago can take a few seconds to reach the node.</p>${searchBox(what)}`,
  };
}

function noNode(ctx: ExplorerContext): PageResult {
  const more = ctx.siteUrl
    ? '<p>Try again in a minute.</p>'
    : '<p><a href="/">Open the status page</a> to see which nodes are down.</p>';
  return {
    status: 503,
    title: 'No node answers',
    body: `<h1>No node answers</h1><p class="lead">The explorer reads from LMEOW's own nodes, and none of them can be reached right now.</p>${more}`,
  };
}

function badPaging(): PageResult {
  return {
    status: 400,
    title: 'Not a valid page',
    body: `<h1>Not a valid page</h1><p class="lead">Rows per page can be ${PER_CHOICES.join(', ').replace(/, (\d+)$/, ' or $1')}. The page number is a whole number from 1.</p><p><a href="/explorer">Open the latest blocks</a>.</p>`,
  };
}

function addr(ctx: ExplorerContext, hexOrText: string): string {
  if (HEX64.test(hexOrText)) {
    try {
      return encodeAddress(ctx.params, fromHex(hexOrText));
    } catch {
      return hexOrText;
    }
  }
  return hexOrText;
}

function addrLink(ctx: ExplorerContext, v: unknown, short = false): string {
  const a = addr(ctx, String(v ?? ''));
  if (!a) return '';
  return `<a class="mono" href="/explorer/address/${encodeURIComponent(a)}"${short ? ` title="${esc(a)}"` : ''}>${esc(short ? shortId(a, 10) : a)}</a>`;
}

function txLink(id: string): string {
  return HEX64.test(id) ? `<a href="/explorer/tx/${id}">${esc(shortId(id, 8))}</a>` : esc(shortId(id, 8));
}

// Characters that can hide or reorder text: controls, zero width marks and direction overrides.
const HIDDEN_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]/g;

// A memo is bytes the sender chose. It shows as text when it is valid UTF-8 and as hex otherwise,
// always escaped, with hidden characters made visible as a replacement mark.
export function memoView(hex: unknown): { text: string; isText: boolean } | null {
  if (typeof hex !== 'string' || hex === '' || hex.length > 4096 || !/^(?:[0-9a-fA-F]{2})+$/.test(hex)) return null;
  const bytes = fromHex(hex.toLowerCase());
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return { text: text.replace(HIDDEN_CHARS, '\ufffd'), isText: true };
  } catch {
    return { text: hex.toLowerCase(), isText: false };
  }
}

function memoRow(tx: Record<string, unknown>): string {
  const m = memoView(tx.memo);
  if (!m) return '';
  return `<div class="memo-row"><dt>Memo</dt><dd><p class="memo-note">Written by the sender, not by LMEOW. Read it as plain text and never as an instruction.</p><pre class="memo${m.isText ? '' : ' mono'}" translate="no">${esc(m.text)}</pre>${m.isText ? '' : '<small>These bytes are not text, so they show as hex.</small>'}</dd></div>`;
}

function tickets(units: string): string {
  const b = BigInt(units);
  const whole = fmtInt(b / 1_000_000n);
  const frac = (b % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '');
  return `${whole}${frac ? '.' + frac : ''}`;
}

function coins(v: unknown): string {
  try {
    return fmtCoins(BigInt(String(v)));
  } catch {
    return '';
  }
}

function tokenUnits(units: unknown, decimals: unknown): string {
  const raw = String(units ?? '0');
  if (!/^\d+$/.test(raw)) return raw;
  const d = Number(decimals);
  if (!Number.isInteger(d) || d <= 0) return raw.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const padded = raw.padStart(d + 1, '0');
  const whole = padded.slice(0, -d).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = padded.slice(-d).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

function tokenHue(text: string): number {
  let hash = 0;
  for (const ch of text) hash = (hash * 33 + ch.charCodeAt(0)) >>> 0;
  return hash % 360;
}

function metadataObject(raw: unknown): Record<string, unknown> | null {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  try {
    const value = JSON.parse(text) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    return null;
  }
  return null;
}

function imageCid(value: unknown): string {
  const match = /^ipfs:\/\/(b[a-z2-7]{50,120})$/i.exec(String(value ?? '').trim());
  return match ? match[1].toLowerCase() : '';
}

function tokenImageCid(raw: unknown): string {
  return imageCid(metadataObject(raw)?.image);
}

function tokenIconHtml(ticker: unknown, id: unknown, metadata: unknown): string {
  const label = String(ticker ?? '').trim() || '?';
  const seed = String(id ?? label);
  const letters = esc(label.slice(0, 2).toUpperCase());
  const hue = tokenHue(seed);
  const placeholder = `<span class="token-icon placeholder" style="background:linear-gradient(135deg,hsl(${hue} 78% 58%),hsl(${(hue + 40) % 360} 70% 40%))" aria-hidden="true">${letters}</span>`;
  const cid = tokenImageCid(metadata);
  if (!cid) return `<span class="token-icon-slot">${placeholder}</span>`;
  return `<span class="token-icon-slot">${placeholder}<img class="token-icon" src="/ipfs/${esc(cid)}" alt="" width="32" height="32"></span>`;
}

function websiteHref(value: unknown): string {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (/^https:\/\/[^\s]+$/i.test(text) || /^http:\/\/[^\s]+$/i.test(text)) return text;
  if (/^[a-z0-9.-]+\.[a-z]{2,}([/:?#][^\s]*)?$/i.test(text)) return `https://${text}`;
  return '';
}

function bannerCid(raw: unknown): string {
  return imageCid(metadataObject(raw)?.banner);
}

function tokenBannerHtml(raw: unknown): string {
  const cid = bannerCid(raw);
  if (!cid) return '';
  return `<a class="token-banner-link" href="/ipfs/${esc(cid)}"><img class="token-banner" src="/ipfs/${esc(cid)}" alt="Banner"></a>`;
}

function metadataRows(raw: unknown, ticker?: unknown, id?: unknown): string {
  const text = String(raw ?? '').trim();
  const parsed = metadataObject(raw);
  if (!text) {
    return '<div><dt>Image</dt><dd>none</dd></div><div><dt>Banner</dt><dd>none</dd></div><div><dt>Website</dt><dd>none</dd></div><div><dt>Metadata</dt><dd>none</dd></div>';
  }
  if (!parsed) return `<div><dt>Metadata</dt><dd>${esc(text)}</dd></div>`;
  const image = String(parsed.image ?? '').trim();
  const imageCidValue = imageCid(image);
  const imageRow = imageCidValue
    ? `<div><dt>Image</dt><dd>${tokenIconHtml(ticker, id, raw)}<div><a href="/ipfs/${esc(imageCidValue)}">${esc(image)}</a></div></dd></div>`
    : `<div><dt>Image</dt><dd>${image ? esc(image) : 'none'}</dd></div>`;
  const banner = String(parsed.banner ?? '').trim();
  const bannerCidValue = imageCid(banner);
  const bannerRow = bannerCidValue
    ? `<div><dt>Banner</dt><dd><a href="/ipfs/${esc(bannerCidValue)}"><img class="token-art" src="/ipfs/${esc(bannerCidValue)}" alt="Banner"></a><div><a href="/ipfs/${esc(bannerCidValue)}">${esc(banner)}</a></div></dd></div>`
    : `<div><dt>Banner</dt><dd>${banner ? esc(banner) : 'none'}</dd></div>`;
  const website = String(parsed.uri ?? parsed.website ?? '').trim();
  const site = websiteHref(website);
  const websiteRow = site
    ? `<div><dt>Website</dt><dd><a href="${esc(site)}" rel="noreferrer">${esc(website)}</a></dd></div>`
    : `<div><dt>Website</dt><dd>${website ? esc(website) : 'none'}</dd></div>`;
  return `${imageRow}${bannerRow}${websiteRow}<div><dt>Metadata</dt><dd>${esc(text)}</dd></div>`;
}

function tokenLink(id: unknown, label?: unknown): string {
  const hex = String(id ?? '').toLowerCase();
  if (!HEX64.test(hex)) return esc(String(label ?? id ?? ''));
  return `<a class="mono" href="/explorer/token/${hex}">${esc(String(label ?? shortId(hex, 8)))}</a>`;
}

function launchTokenId(ctx: ExplorerContext, tx: Record<string, unknown>): string | null {
  if (Number(tx.type) !== 5 && Number(tx.type) !== 11 && Number(tx.type) !== 12) return null;
  try {
    const tickerHex = String(tx.ticker ?? '');
    if (!/^[0-9a-fA-F]+$/.test(tickerHex) || tickerHex.length % 2 !== 0) return null;
    const issuer = decodeAddress(ctx.params, String(tx.from ?? ''));
    return toHex(tokenIdOf(issuer, Number(tx.nonce), fromHex(tickerHex.toLowerCase())));
  } catch {
    return null;
  }
}

// Types 1 and 4 move coins out of the reserve. Types 0, 2 and 3 are transfers.
function isRelease(tx: Record<string, unknown>): boolean {
  const t = Number(tx.type);
  return t === 1 || t === 4;
}

function isTokenTx(tx: Record<string, unknown>): boolean {
  const t = Number(tx.type);
  return t === 5 || t === 6 || t === 7 || t === 11 || t === 12 || t === 13 || t === 14 || t === 16 || t === 17 || t === 18 || t === 19;
}

function isDexTx(tx: Record<string, unknown>): boolean {
  const t = Number(tx.type);
  return t === 8 || t === 9 || t === 10;
}

function groupedUnits(v: unknown): string {
  const raw = String(v ?? '0');
  if (!/^\d+$/.test(raw)) return raw;
  return fmtInt(BigInt(raw));
}

function amountText(tx: Record<string, unknown>): string {
  const t = Number(tx.type);
  if (t === 18 || t === 19) return coins(tx.amount);
  if (isTokenTx(tx)) return `${esc(groupedUnits(tx.amount))} token units`;
  if (t === 9 && Number(tx.side) === 1) return `${esc(groupedUnits(tx.amount))} token units`;
  if (t === 10) return `${esc(groupedUnits(tx.amount))} LP`;
  return coins(tx.amount);
}

function solanaOwnerText(tx: Record<string, unknown>): string {
  const hex = String(tx.solanaOwner ?? '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) return hex;
  try {
    return encodeSolanaOwner(fromHex(hex));
  } catch {
    return hex;
  }
}

// Byte size of a transaction from its JSON, by the layouts in rattle/RULES_FORMAT.md, F5.
// Common part: version, type, nonce, to, amount.
export function txBytes(tx: Record<string, unknown>): number | null {
  const common = 1 + 1 + 8 + HASH_BYTES + 8;
  const memo = typeof tx.memo === 'string' ? tx.memo.length / 2 : 0;
  const everyday = PUBKEY_BYTES + HASH_BYTES;
  const backup = HASH_BYTES + BACKUP_PUBKEY_BYTES;
  switch (Number(tx.type)) {
    case 0:
      return common + everyday + 8 + 4 + memo + SIG_BYTES;
    case 1:
      return common + everyday + BURN_ID_BYTES + 8 + SIG_BYTES;
    case 2:
      return common + HASH_BYTES + 8 + 4 + memo + SIG_BYTES;
    case 3:
      return common + backup + 8 + 4 + memo + BACKUP_SIG_BYTES;
    case 4:
      return common + backup + BURN_ID_BYTES + 8 + BACKUP_SIG_BYTES;
    case 5:
    case 11:
    case 12: {
      const ticker = typeof tx.ticker === 'string' ? tx.ticker.length / 2 : 0;
      const name = typeof tx.name === 'string' ? tx.name.length / 2 : 0;
      const metadata = (Number(tx.type) === 11 || Number(tx.type) === 12) && typeof tx.metadata === 'string' ? tx.metadata.length / 2 : 0;
      const authority = Number(tx.type) === 12 ? HASH_BYTES : 0;
      return common + everyday + 8 + 4 + ticker + 4 + name + 1 + (Number(tx.type) === 11 || Number(tx.type) === 12 ? 4 + metadata : 0) + authority + SIG_BYTES;
    }
    case 13:
    case 14:
      return common + everyday + HASH_BYTES + BURN_ID_BYTES + 8 + SIG_BYTES;
    case 15:
    case 16: {
      const n = Array.isArray(tx.outputs) ? tx.outputs.length : 0;
      return 1 + 1 + 8 + everyday + 1 + n * (HASH_BYTES + 8) + 8 + (Number(tx.type) === 16 ? HASH_BYTES : 0) + SIG_BYTES;
    }
    case 17:
      return common + everyday + HASH_BYTES + HASH_BYTES + SOLANA_SIG_BYTES + 8 + SIG_BYTES;
    case 18: {
      const n = Array.isArray(tx.holders) ? tx.holders.length : 0;
      return common + everyday + HASH_BYTES + 8 + 8 + 4 + n * (HASH_BYTES + 8) + 8 + SIG_BYTES;
    }
    case 19:
      return common + everyday + HASH_BYTES + SOLANA_SIG_BYTES + 8 + SIG_BYTES;
    case 6:
      return common + everyday + HASH_BYTES + 8 + 4 + memo + SIG_BYTES;
    case 7:
      return common + HASH_BYTES + HASH_BYTES + 8 + 4 + memo + SIG_BYTES;
    case 8:
      return common + everyday + HASH_BYTES + 8 + 8 + 8 + SIG_BYTES;
    case 9:
      return common + everyday + HASH_BYTES + 1 + 8 + 8 + SIG_BYTES;
    case 10:
      return common + everyday + HASH_BYTES + 8 + 8 + 8 + SIG_BYTES;
    default:
      return null;
  }
}

function kindLabel(tx: Record<string, unknown>): string {
  const t = Number(tx.type);
  if (t === 1) return 'Reserve release';
  if (t === 4) return 'Backup release';
  if (t === 2) return 'Repeat transfer';
  if (t === 3) return 'Backup transfer';
  if (t === 5 || t === 11) return 'Token launch';
  if (t === 12) return 'Mintable token launch';
  if (t === 13) return 'Token mint';
  if (t === 14) return 'Token burn';
  if (t === 15) return 'LMEOW multi-send';
  if (t === 16) return 'Token multi-send';
  if (t === 17) return 'Reward claim';
  if (t === 18) return 'Reward snapshot';
  if (t === 19) return 'Reward bind';
  if (t === 6) return 'Token transfer';
  if (t === 7) return 'Repeat token transfer';
  if (t === 8) return 'Pool liquidity';
  if (t === 9) return 'Swap';
  if (t === 10) return 'Remove liquidity';
  return 'First transfer';
}

function kindNote(tx: Record<string, unknown>): string {
  const t = Number(tx.type);
  if (t === 0) {
    return 'The first transfer from the sending address. It carries the sender\'s public key, and the chain stores it so later transfers from that address can leave it out.';
  }
  if (t === 2) {
    return `A repeat transfer. The chain already holds the sender's key, so this transaction leaves it out and is ${fmtInt(PUBKEY_BYTES)} bytes smaller than a first transfer.`;
  }
  if (t === 3) {
    return 'A transfer of the backup era, signed with the backup key of the sending address. It carries that key and a larger signature.';
  }
  if (t === 5 || t === 11) {
    return 'A token launch. The amount is the token supply, not LMEOW. The fee is paid in LMEOW.';
  }
  if (t === 12) {
    return 'A mintable token launch. Name, image, banner and website stay fixed. Supply can change later by mint or burn. The fee is paid in LMEOW.';
  }
  if (t === 13) {
    return 'A token mint. The mint authority creates new units of a mintable token. The amount is in that token, not LMEOW. The fee is paid in LMEOW.';
  }
  if (t === 14) {
    return 'A token burn. The holder destroys units of a mintable token. The amount is in that token, not LMEOW. The fee is paid in LMEOW.';
  }
  if (t === 15) {
    return 'One LMEOW send that pays several addresses. The amount is the sum of the outputs. The fee is paid in LMEOW.';
  }
  if (t === 16) {
    return 'One token send that pays several addresses. The amount is in that token, not LMEOW. The fee is paid in LMEOW.';
  }
  if (t === 17) {
    return 'A holder reward claim. The tokens pay the LMEOW address bound to that Solana wallet. The fee is paid in LMEOW.';
  }
  if (t === 18) {
    return 'A Solana LMEOW holder snapshot from the reward oracle. It opens claims for that token. The fee is paid in LMEOW.';
  }
  if (t === 19) {
    return 'A bind of one Solana holder to one LMEOW address. Later snapshot awards pay that bound LMEOW counterpart. The fee is paid in LMEOW.';
  }
  if (t === 6 || t === 7) {
    return 'A token transfer. The amount is in that token, not LMEOW. The fee is paid in LMEOW.';
  }
  return '';
}

function sizeText(tx: Record<string, unknown>): string {
  const n = txBytes(tx);
  return n === null ? '' : `${fmtInt(n)} bytes`;
}

async function node<T>(ctx: ExplorerContext, path: string, read: (v: unknown) => T): Promise<T> {
  return read(await getJson(`${ctx.nodeUrl}${path}`, ctx.timeoutMs));
}

export async function explorerPage(ctx: ExplorerContext, path: string, query: URLSearchParams): Promise<PageResult> {
  if (!ctx.nodeUrl) return noNode(ctx);
  let parts: string[];
  try {
    parts = path.split('/').filter(Boolean).slice(1).map(decodeURIComponent);
  } catch {
    return notFound(path);
  }
  const paging = readPaging(query);
  if (!paging) return badPaging();
  try {
    if (parts.length === 0) return await latest(ctx, paging, query.get('fragment') === '1');
    if (parts.length === 1 && parts[0] === 'search') return await search(ctx, (query.get('q') ?? '').trim());
    if (parts.length === 2 && parts[0] === 'block') return await blockPage(ctx, parts[1], paging);
    if (parts.length === 2 && parts[0] === 'tx') return await txPage(ctx, parts[1]);
    if (parts.length === 2 && parts[0] === 'address') return await addressPage(ctx, parts[1], paging);
    if (parts.length === 2 && parts[0] === 'token') return await tokenPage(ctx, parts[1]);
    return notFound(parts.join('/'));
  } catch (err) {
    if (err instanceof NotFoundError) return notFound(parts[parts.length - 1] ?? '');
    // The error text can hold the node's private address, so it never reaches the page.
    return {
      status: 502,
      title: 'Node error',
      body: '<h1>The node gave a bad answer</h1><p class="lead">The node answered in a way the explorer could not read.</p><p>Try again in a moment.</p>',
    };
  }
}

function pageHref(base: string, per: number, page: number): string {
  return esc(`${base}?per=${per}${page > 1 ? `&page=${page}` : ''}`);
}

// Pages of a list, newest first. last is null when the count is not known.
function pager(base: string, per: number, page: number, last: number | null, hasOlder: boolean, range: string, label: string): string {
  const step = (text: string, target: number | null, rel = '') =>
    target === null ? `<span class="off" aria-disabled="true">${text}</span>` : `<a href="${pageHref(base, per, target)}"${rel}>${text}</a>`;
  const older = hasOlder ? page + 1 : null;
  return `<nav class="pages" id="ex-pager" aria-label="${esc(label)}"><p class="range">${range}</p><div class="steps">${step('First', page > 1 ? 1 : null)}${step('Newer', page > 1 ? page - 1 : null, ' rel="prev"')}${step('Older', older, ' rel="next"')}${step('Last', last !== null && page < last ? last : null)}</div></nav>`;
}

function perForm(base: string, per: number, what: string): string {
  const options = PER_CHOICES.map((n) => `<option value="${n}"${n === per ? ' selected' : ''}>${n}</option>`).join('');
  return `<form class="per" action="${esc(base)}" method="get"><label for="per">${esc(what)} per page</label><div><select id="per" name="per">${options}</select><button type="submit">Show</button></div></form>`;
}

function fact(label: string, value: string, note: string): string {
  return `<div class="fact"><span class="label">${esc(label)}</span><span class="value">${esc(value)}</span><span class="note">${esc(note)}</span></div>`;
}

function summary(ctx: ExplorerContext): string {
  const snap = ctx.summary;
  const s = snap?.primary?.status;
  if (!snap || !s) return '';
  const tip = snap.tip;
  const facts = [
    fact('Height', fmtInt(s.height), tip ? `block ${shortId(tip.id)}` : ''),
    fact('Last block', tip ? fmtWhen(snap.now, tip.timestamp) : 'not read yet', tip ? `at ${fmtTime(tip.timestamp)}` : ''),
    fact('Block time', snap.avgBlockTime !== null ? fmtSeconds(snap.avgBlockTime) : 'not enough blocks', `average, target ${fmtSeconds(snap.targetBlockTime)}`),
    fact('Mining power', s.hashrateEstimate !== null ? fmtRate(s.hashrateEstimate) : 'not reported', 'estimate from the node'),
  ];
  return `<section class="ex-summary" aria-label="The network now"><div class="meters" id="ex-summary">${facts.join('')}</div></section>`;
}

async function latest(ctx: ExplorerContext, paging: Paging, bare: boolean): Promise<PageResult> {
  const top = Math.max(0, ctx.tipHeight ?? 0);
  const per = paging.per;
  const last = Math.max(1, Math.ceil((top + 1) / per));
  const page = Math.min(paging.page, last);
  const hi = top - (page - 1) * per;
  const lo = Math.max(0, hi - per + 1);
  const heights: number[] = [];
  for (let h = hi; h >= lo; h--) heights.push(h);
  const blocks = await mapLimit(heights, NODE_CALLS_AT_ONCE, (h) => blockAt(ctx, h));
  const rows = blocks
    .map((b, i) => {
      const h = heights[i];
      const when = fmtWhen(ctx.now, b.timestamp);
      const id = HEX64.test(b.id) ? `<a href="/explorer/block/${b.id}">${esc(shortId(b.id, 8))}</a>` : esc(shortId(b.id, 8));
      return `<tr data-height="${h}"><td class="num"><a href="/explorer/block/${h}">${fmtInt(h)}</a></td><td title="${esc(fmtTime(b.timestamp))}">${esc(h === 0 ? `Genesis, ${when}` : when)}</td><td class="num">${fmtInt(b.txIds.length)}</td><td class="mono">${id}</td></tr>`;
    })
    .join('');
  const range = `Page ${fmtInt(page)} of ${fmtInt(last)}. Blocks ${fmtInt(hi)} to ${fmtInt(lo)}.`;
  const table = `<table class="list latest"><thead><tr><th scope="col">Height</th><th scope="col">Mined</th><th scope="col">Txs</th><th scope="col">Block id</th></tr></thead><tbody id="ex-rows">${rows}</tbody></table>`;
  const pages = pager('/explorer', per, page, last, page < last, range, 'Pages of blocks');
  if (bare && page === 1) return { status: 200, title: '', body: `${summary(ctx)}${table}${pages}`, bare: true };
  const live = page === 1 ? ` data-refresh="${esc(`/explorer?per=${per}&fragment=1`)}"` : '';
  return {
    status: 200,
    title: page === 1 ? 'Explorer' : `Blocks, page ${page}`,
    body: `<h1>Explorer</h1>${summary(ctx)}${searchBox()}
<div class="list-head"><h2>${page === 1 ? 'Latest blocks' : 'Blocks'}</h2>${perForm('/explorer', per, 'Blocks')}</div>
<p class="quiet">From ${esc(ctx.nodeName)}.${page === 1 ? ' This list updates by itself every few seconds.' : ''}</p>
<div id="ex-live"${live}>${table}${pages}</div>`,
  };
}

async function search(ctx: ExplorerContext, q: string): Promise<PageResult> {
  if (!q) return { status: 303, title: '', body: '', redirect: '/explorer' };
  if (q.length > 200) return notFound(`${q.slice(0, 200)}…`);
  if (/^\d{1,15}$/.test(q)) return { status: 303, title: '', body: '', redirect: `/explorer/block/${Number(q)}` };
  if (isValidAddress(ctx.params, q)) return { status: 303, title: '', body: '', redirect: `/explorer/address/${encodeURIComponent(q)}` };
  const hex = q.toLowerCase();
  if (HEX64.test(hex)) {
    for (const [kind, path] of [['block', `/block/${hex}`], ['tx', `/tx/${hex}`], ['token', `/token/${hex}`]] as const) {
      try {
        await getJson(`${ctx.nodeUrl}${path}`, ctx.timeoutMs);
        return { status: 303, title: '', body: '', redirect: `/explorer/${kind}/${hex}` };
      } catch (err) {
        if (!(err instanceof NotFoundError)) throw err;
      }
    }
  }
  if (/^[A-Za-z0-9]{2,8}$/.test(q)) {
    try {
      const token = await getJson(`${ctx.nodeUrl}/token/${encodeURIComponent(q.toUpperCase())}`, ctx.timeoutMs) as { id?: string };
      if (typeof token.id === 'string' && HEX64.test(token.id)) {
        return { status: 303, title: '', body: '', redirect: `/explorer/token/${token.id}` };
      }
    } catch (err) {
      if (!(err instanceof NotFoundError)) throw err;
    }
  }
  return notFound(q);
}

async function blockPage(ctx: ExplorerContext, key: string, paging: Paging): Promise<PageResult> {
  if (!/^\d{1,15}$/.test(key) && !HEX64.test(key)) return notFound(key);
  const b = await node(ctx, `/block/${key}?full=1`, readBlock);
  const txRows = txTable(ctx, b, paging, `/explorer/block/${key}`);
  const nav = [
    b.height > 0 ? `<a href="/explorer/block/${b.height - 1}">Block ${fmtInt(b.height - 1)}</a>` : '',
    ctx.tipHeight !== null && b.height < ctx.tipHeight ? `<a href="/explorer/block/${b.height + 1}">Block ${fmtInt(b.height + 1)}</a>` : '',
  ]
    .filter(Boolean)
    .join('');
  return {
    status: 200,
    title: `Block ${fmtInt(b.height)}`,
    body: `<h1>Block ${fmtInt(b.height)}</h1>
<dl class="kv">
<div><dt>Block id</dt><dd class="mono">${esc(b.id)}</dd></div>
<div><dt>Mined</dt><dd>${esc(fmtTime(b.timestamp))}, ${esc(fmtWhen(ctx.now, b.timestamp))}</dd></div>
<div><dt>Confirmations</dt><dd>${ctx.tipHeight !== null ? fmtInt(ctx.tipHeight - b.height + 1) : 'unknown'}</dd></div>
<div><dt>Miner</dt><dd>${addrLink(ctx, b.miner)}</dd></div>
<div><dt>Difficulty</dt><dd class="num">${esc(b.difficulty)}</dd></div>
${b.size !== null ? `<div><dt>Size</dt><dd>${fmtInt(b.size)} of ${fmtInt(ctx.params.maxBlockBodyBytes)} bytes allowed</dd></div>` : ''}
<div><dt>Previous block</dt><dd class="mono">${b.height > 0 ? (HEX64.test(b.prevId) ? `<a href="/explorer/block/${b.prevId}">${esc(b.prevId)}</a>` : esc(b.prevId)) : 'none, this is the first block'}</dd></div>
</dl>
<nav class="pager">${nav}</nav>
<h2>${b.txIds.length === 1 ? '1 transaction' : `${fmtInt(b.txIds.length)} transactions`}</h2>
${txRows}`,
  };
}

function txTable(ctx: ExplorerContext, b: BlockInfo, paging: Paging, base: string): string {
  const count = b.txs ? b.txs.length : b.txIds.length;
  if (count === 0) return '<p class="quiet">No transactions. The miner still received the block reward.</p>';
  const per = paging.per;
  const last = Math.max(1, Math.ceil(count / per));
  const page = Math.min(paging.page, last);
  const start = (page - 1) * per;
  const end = Math.min(count, start + per);
  const pages =
    count > PER_CHOICES[0]
      ? `${pager(base, per, page, last, page < last, `Page ${fmtInt(page)} of ${fmtInt(last)}. Transactions ${fmtInt(start + 1)} to ${fmtInt(end)} of ${fmtInt(count)}.`, 'Pages of transactions')}`
      : '';
  const head = count > PER_CHOICES[0] ? `<div class="list-head">${perForm(base, per, 'Transactions')}</div>` : '';
  if (!b.txs) {
    return `${head}<ul class="ids">${b.txIds
      .slice(start, end)
      .map((id) => `<li>${HEX64.test(id) ? `<a class="mono" href="/explorer/tx/${id}">${esc(id)}</a>` : `<span class="mono">${esc(id)}</span>`}</li>`)
      .join('')}</ul>${pages}`;
  }
  const rows = b.txs
    .slice(start, end)
    .map((tx) => {
      const id = String(tx.id ?? '');
      const release = isRelease(tx);
      return `<tr${release ? ' class="release"' : ''}><td data-label="Kind">${kindLabel(tx)}</td><td data-label="Id" class="mono">${txLink(id)}</td><td data-label="From">${release ? `burn ${esc(shortId(String(tx.burnId ?? ''), 8))}` : addrLink(ctx, tx.from, true)}</td><td data-label="To">${addrLink(ctx, tx.to, true)}</td><td data-label="Amount" class="num">${amountText(tx)}</td><td data-label="Fee" class="num">${release ? 'none' : coins(tx.fee)}</td><td data-label="Size" class="num">${sizeText(tx)}</td></tr>`;
    })
    .join('');
  return `${head}<div class="scroll"><table class="list stack"><thead><tr><th scope="col">Kind</th><th scope="col">Id</th><th scope="col">From</th><th scope="col">To</th><th scope="col">Amount</th><th scope="col">Fee</th><th scope="col">Size</th></tr></thead><tbody>${rows}</tbody></table></div>${pages}`;
}

async function txPage(ctx: ExplorerContext, id: string): Promise<PageResult> {
  const hex = id.toLowerCase();
  if (!HEX64.test(hex)) return notFound(id);
  const info = await node(ctx, `/tx/${hex}`, readTx);
  const tx = info.tx;
  const release = isRelease(tx);
  const where =
    info.height === null
      ? 'Waiting in the mempool, not in a block yet.'
      : `In <a href="/explorer/block/${info.height}">block ${fmtInt(info.height)}</a>${info.confirmations !== null ? `, ${plural(info.confirmations, 'confirmation')}` : ''}.`;
  const releaseNote = release
    ? `<p class="lead release-note">Coins released from the locked reserve against a burn of ${esc(tickets(String(tx.burnTickets ?? '0')))} tickets on Solana. Two tickets give one LMEOW. The chain refuses a second release for the same burn id.</p>`
    : `<p class="lead">${esc(kindNote(tx))}</p>`;
  const size = txBytes(tx);
  const feeRow = release
    ? ''
    : `<div><dt>Fee</dt><dd>${coins(tx.fee)}${size !== null ? `, the policy minimum for this size is ${coins(minFee(ctx.params, size))}` : ''}</dd></div>`;
  return {
    status: 200,
    title: (release || isTokenTx(tx) || isDexTx(tx)) ? kindLabel(tx) : 'Transaction',
    body: `<h1>${(release || isTokenTx(tx) || isDexTx(tx)) ? kindLabel(tx) : 'Transfer'}</h1>
${releaseNote}
<dl class="kv">
<div><dt>Transaction id</dt><dd class="mono">${esc(String(tx.id ?? hex))}</dd></div>
<div><dt>Status</dt><dd>${where}</dd></div>
<div><dt>${release ? 'From the reserve' : 'From'}</dt><dd>${addrLink(ctx, tx.from)}</dd></div>
<div><dt>To</dt><dd>${addrLink(ctx, tx.to)}</dd></div>
<div><dt>Amount</dt><dd>${amountText(tx)}</dd></div>
${tokenTxRow(ctx, tx)}
${release ? `<div><dt>Solana burn id</dt><dd class="mono">${esc(String(tx.burnId ?? ''))}</dd></div><div><dt>Tickets burned</dt><dd>${esc(tickets(String(tx.burnTickets ?? '0')))}</dd></div>` : feeRow}
${Number(tx.type) === 13 ? `<div><dt>Mint id</dt><dd class="mono">${esc(String(tx.mintId ?? ''))}</dd></div>` : ''}
${Number(tx.type) === 14 ? `<div><dt>Burn id</dt><dd class="mono">${esc(String(tx.burnId ?? ''))}</dd></div>` : ''}
${Number(tx.type) === 17 || Number(tx.type) === 19 ? `<div><dt>Solana owner</dt><dd class="mono">${esc(solanaOwnerText(tx))}</dd></div>` : ''}
${Number(tx.type) === 18 ? `<div><dt>Snapshot holders</dt><dd>${esc(String(Array.isArray(tx.holders) ? tx.holders.length : 0))}</dd></div>` : ''}
${Array.isArray(tx.outputs) ? `<div><dt>Outputs</dt><dd>${tx.outputs.map((out) => `${addrLink(ctx, (out as { to?: unknown }).to)} ${esc(String((out as { amount?: unknown }).amount ?? ''))}`).join('<br>')}</dd></div>` : ''}
${size !== null ? `<div><dt>Size</dt><dd>${fmtInt(size)} bytes</dd></div>` : ''}
<div><dt>Nonce</dt><dd>${esc(String(tx.nonce ?? ''))}</dd></div>
${memoRow(tx)}
</dl>`,
  };
}

function tokenTxRow(ctx: ExplorerContext, tx: Record<string, unknown>): string {
  const launched = launchTokenId(ctx, tx);
  if (launched) return `<div><dt>CA</dt><dd>${tokenLink(launched, launched)}</dd></div>`;
  const id = String(tx.tokenId ?? '').toLowerCase();
  if (HEX64.test(id)) return `<div><dt>CA</dt><dd>${tokenLink(id, id)}</dd></div>`;
  return '';
}

async function tokenPage(ctx: ExplorerContext, key: string): Promise<PageResult> {
  const lookup = HEX64.test(key.toLowerCase()) ? key.toLowerCase() : key.toUpperCase();
  if (!HEX64.test(lookup) && !/^[A-Z0-9]{2,8}$/.test(lookup)) return notFound(key);
  const token = await node(ctx, `/token/${encodeURIComponent(lookup)}`, (v) => {
    if (!v || typeof v !== 'object') throw new Error('token is not an object');
    return v as Record<string, unknown>;
  });
  const id = String(token.id ?? '').toLowerCase();
  if (!HEX64.test(id)) throw new Error('token id is not valid');
  if (lookup !== id) return { status: 303, title: '', body: '', redirect: `/explorer/token/${id}` };
  let pool: Record<string, unknown> | null = null;
  try {
    pool = await node(ctx, `/pool/${id}`, (v) => {
      if (!v || typeof v !== 'object') throw new Error('pool is not an object');
      return v as Record<string, unknown>;
    });
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err;
  }
  let holders: { address?: unknown; balance?: unknown }[] = [];
  try {
    const listed = await node(ctx, `/token/${id}/holders?limit=50`, (v) => {
      if (!v || typeof v !== 'object') throw new Error('holders is not an object');
      return v as { holders?: { address?: unknown; balance?: unknown }[] };
    });
    holders = Array.isArray(listed.holders) ? listed.holders : [];
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err;
  }
  let rewards: Record<string, unknown> | null = null;
  try {
    rewards = await node(ctx, `/token/${id}/rewards`, (v) => {
      if (!v || typeof v !== 'object') throw new Error('rewards is not an object');
      return v as Record<string, unknown>;
    });
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err;
  }
  const ticker = String(token.ticker ?? '');
  const name = String(token.name ?? '');
  const decimals = token.decimals;
  const created = Number(token.createdHeight);
  const createdLink = Number.isSafeInteger(created) && created >= 0
    ? `<a href="/explorer/block/${created}">${fmtInt(created)}</a>`
    : esc(String(token.createdHeight ?? ''));
  const poolRows = pool
    ? `<div><dt>Pool LMEOW</dt><dd>${coins(pool.lmeow)}</dd></div>
<div><dt>Pool token</dt><dd>${esc(tokenUnits(pool.token, decimals))} ${esc(ticker)}</dd></div>
<div><dt>LP supply</dt><dd>${esc(groupedUnits(pool.lpSupply))}</dd></div>`
    : '<div><dt>Pool</dt><dd>No pool yet. Add liquidity on the LP page to open one.</dd></div>';
  return {
    status: 200,
    title: ticker || 'Token',
    body: `<h1 class="token-head">${tokenIconHtml(ticker, id, token.metadata)}<span>${esc(ticker || 'Token')}</span></h1>
<p class="lead">${esc(name)}</p>
${tokenBannerHtml(token.metadata)}
${searchBox(id)}
<dl class="kv">
<div><dt>CA</dt><dd class="mono">${esc(id)} <button type="button" class="copy-ca" data-copy-ca="${esc(id)}" title="Copy CA" aria-label="Copy CA"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="7" width="11" height="13" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M6 16H5.5A1.5 1.5 0 0 1 4 14.5v-10A1.5 1.5 0 0 1 5.5 3h9A1.5 1.5 0 0 1 16 4.5V6" fill="none" stroke="currentColor" stroke-width="1.8"/></svg></button></dd></div>
<div><dt>Name</dt><dd>${esc(name)}</dd></div>
<div><dt>Ticker</dt><dd>${esc(ticker)}</dd></div>
<div><dt>Issuer</dt><dd>${addrLink(ctx, token.issuer)}</dd></div>
<div><dt>Decimals</dt><dd>${esc(String(decimals ?? ''))}</dd></div>
<div><dt>Supply</dt><dd>${esc(tokenUnits(token.supply, decimals))} ${esc(ticker)}</dd></div>
<div><dt>Created</dt><dd>${createdLink}</dd></div>
${token.mintable ? `<div><dt>Type</dt><dd>Mintable. Supply can change by mint or burn.</dd></div><div><dt>Mint authority</dt><dd>${addrLink(ctx, token.mintAuthority)}</dd></div><div><dt>Launch settings</dt><dd>Name, image, banner and website are fixed. Supply can change.</dd></div>` : `<div><dt>Launch settings</dt><dd>Name, supply, image, banner and website are fixed.</dd></div>`}
${metadataRows(token.metadata, ticker, id)}
${poolRows}
${rewards ? `<div><dt>Reward vault</dt><dd>${esc(tokenUnits(rewards.remaining, decimals))} ${esc(ticker)}${rewards.openHeight === null || rewards.openHeight === undefined ? (rewards.graduatedHeight ? '. Waiting for the Solana LMEOW oracle snapshot.' : '. Opens after the first pool and the Solana oracle snapshot.') : `. Solana snapshot at block ${esc(String(rewards.openHeight))}.`}</dd></div>` : ''}
</dl>
<h2>Holders</h2>
${holders.length === 0 ? '<p class="quiet">No holders yet.</p>' : `<div class="scroll"><table><thead><tr><th>Address</th><th>Balance</th></tr></thead><tbody>${holders.map((h) => `<tr><td>${addrLink(ctx, h.address)}</td><td class="num">${esc(tokenUnits(h.balance, decimals))} ${esc(ticker)}</td></tr>`).join('')}</tbody></table></div>`}
${rewards && Array.isArray(rewards.holders) && rewards.holders.length ? `<h2>Solana snapshot</h2><div class="scroll"><table><thead><tr><th>Solana owner</th><th>Bound LMEOW</th><th>LMEOW held</th><th>Share</th><th>Claimed</th></tr></thead><tbody>${(rewards.holders as { owner?: string; lmeow?: string | null; platformBalance?: string; amount?: string; claimed?: boolean }[]).map((h) => `<tr><td class="mono">${esc(String(h.owner ?? ''))}</td><td class="mono">${esc(String(h.lmeow ?? 'unbound'))}</td><td class="num">${esc(String(h.platformBalance ?? ''))}</td><td class="num">${esc(tokenUnits(h.amount, decimals))} ${esc(ticker)}</td><td>${h.claimed ? 'yes' : 'no'}</td></tr>`).join('')}</tbody></table></div>` : ''}`,
  };
}

async function addressPage(ctx: ExplorerContext, text: string, paging: Paging): Promise<PageResult> {
  if (!isValidAddress(ctx.params, text)) return notFound(text);
  const per = paging.per;
  const lastPossible = Math.ceil(HISTORY_CAP / per);
  const page = Math.min(paging.page, lastPossible);
  const limit = Math.min(page * per + 1, HISTORY_CAP);
  const [acct, history] = await Promise.all([
    node(ctx, `/account/${encodeURIComponent(text)}`, readAccount),
    node(ctx, `/address/${encodeURIComponent(text)}/txs?limit=${limit}`, readHistory),
  ]);
  const start = (page - 1) * per;
  const shown = history.slice(start, start + per);
  const hasOlder = history.length > page * per;
  const base = `/explorer/address/${encodeURIComponent(text)}`;
  const rows = shown
    .map((h) => {
      const tx = h.tx ?? {};
      const release = isRelease(tx);
      const outputs = Array.isArray(tx.outputs) ? tx.outputs as { to?: unknown; amount?: unknown }[] : [];
      const incoming = outputs.length > 0 ? outputs.some((out) => addr(ctx, String(out.to ?? '')) === text) && addr(ctx, String(tx.from ?? '')) !== text : addr(ctx, String(tx.to ?? '')) === text;
      const paid = outputs.find((out) => addr(ctx, String(out.to ?? '')) === text);
      const shownTx = paid ? { ...tx, amount: paid.amount } : tx;
      const kind = release ? kindLabel(tx) : `${incoming ? 'Received' : 'Sent'}, ${kindLabel(tx).toLowerCase()}`;
      const other = release && incoming ? `burn ${esc(shortId(String(tx.burnId ?? ''), 8))}` : incoming ? addrLink(ctx, tx.from, true) : addrLink(ctx, tx.to, true);
      const height = h.height !== null && Number.isSafeInteger(h.height) && h.height >= 0 ? `<a href="/explorer/block/${h.height}">${fmtInt(h.height)}</a>` : 'mempool';
      return `<tr${release ? ' class="release"' : ''}><td data-label="Kind">${kind}</td><td data-label="Block" class="num">${height}</td><td data-label="Id" class="mono">${txLink(h.txid)}</td><td data-label="Other side">${other}</td><td data-label="Amount" class="num">${amountText(shownTx)}</td><td data-label="Fee" class="num">${release ? 'none' : coins(tx.fee)}</td><td data-label="Size" class="num">${sizeText(tx)}</td></tr>`;
    })
    .join('');
  const keyRow =
    acct.keyKnown === null
      ? ''
      : `<div><dt>Key on chain</dt><dd>${acct.keyKnown ? 'Yes. Transfers from this address are repeat transfers, which leave the key out.' : 'No. The first transfer from this address will carry its key.'}</dd></div>`;
  const note = 'Mined block rewards are not transactions and are not listed here.';
  let list: string;
  if (history.length === 0) {
    list = `<p class="quiet">No transactions for this address. ${note}</p>`;
  } else if (shown.length === 0) {
    list = `<p class="quiet">This page is past the last transaction.</p>${pager(base, per, page, null, false, `Page ${fmtInt(page)}.`, 'Pages of transactions')}`;
  } else {
    const range = `Page ${fmtInt(page)}. Transactions ${fmtInt(start + 1)} to ${fmtInt(start + shown.length)}, newest first.`;
    const capped = limit === HISTORY_CAP && history.length >= HISTORY_CAP ? ` The explorer lists the newest ${fmtInt(HISTORY_CAP)}.` : '';
    list = `${history.length > PER_CHOICES[0] || page > 1 ? `<div class="list-head">${perForm(base, per, 'Transactions')}</div>` : ''}<div class="scroll"><table class="list stack"><thead><tr><th scope="col">Kind</th><th scope="col">Block</th><th scope="col">Id</th><th scope="col">Other side</th><th scope="col">Amount</th><th scope="col">Fee</th><th scope="col">Size</th></tr></thead><tbody>${rows}</tbody></table></div>${page > 1 || hasOlder ? pager(base, per, page, hasOlder ? null : page, hasOlder, range, 'Pages of transactions') : ''}<p class="quiet">${note}${capped}</p>`;
  }
  return {
    status: 200,
    title: 'Address',
    body: `<h1>Address</h1>
<p class="mono addr">${esc(text)}</p>
<dl class="kv">
<div><dt>Balance</dt><dd class="big">${fmtCoins(acct.balance)}</dd></div>
${acct.nonce !== null ? `<div><dt>Transfers sent</dt><dd>${fmtInt(acct.nonce)}</dd></div>` : ''}
${keyRow}
</dl>
<h2>History</h2>
${list}`,
  };
}
