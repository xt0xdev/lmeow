const path = location.pathname;
const tab = path === '/lp' ? 'lp' : path === '/swap' || path === '/dex' ? 'swap' : path === '/faucet' ? 'faucet' : path === '/wallet' ? 'wallet' : path.startsWith('/explorer') ? 'explorer' : 'launch';
document.body.dataset.tab = tab;
for (const link of document.querySelectorAll('[data-tab-link]')) {
  if (link.getAttribute('data-tab-link') === tab) link.setAttribute('aria-current', 'page');
}

const store = {
  get(key) {
    try { return localStorage.getItem(key) || ''; } catch { return ''; }
  },
  set(key, value) {
    try { localStorage.setItem(key, value); } catch { /* private mode can block storage */ }
  },
};

const SLOT_COUNT = 3;
const notice = document.getElementById('notice');
const logBox = document.getElementById('log');
const pending = new Set();
let queue = Promise.resolve();
let market = { tokens: [], pools: [], account: null };
let mineCrypto = null;
let mineKey = null;
let chainNetwork = 'regtest';
let chainHeight = 1;
let minFeePerByte = 1000n;
let faucetReserve = '0';
let selectedTokenId = 'lmeow';

function el(id) {
  return document.getElementById(id);
}

function emptySlots() {
  return Array.from({ length: SLOT_COUNT }, () => ({ session: '', address: '', mnemonic: '' }));
}

function loadWallets() {
  const slots = emptySlots();
  try {
    const saved = JSON.parse(store.get('lmeow-wallets') || '[]');
    if (Array.isArray(saved)) {
      for (let i = 0; i < SLOT_COUNT; i++) {
        const row = saved[i] || {};
        slots[i] = { session: String(row.session || ''), address: String(row.address || ''), mnemonic: String(row.mnemonic || '') };
      }
    }
  } catch { /* keep empty slots */ }
  if (!slots.some((w) => w.address)) {
    const session = store.get('lmeow-session');
    const address = store.get('lmeow-address');
    if (address) slots[0] = { session, address, mnemonic: '' };
  }
  const savedActive = store.get('lmeow-active');
  let active = savedActive === 'mine' || /^mine:\d+$/.test(savedActive) ? (savedActive === 'mine' ? 'mine:0' : savedActive) : Number(savedActive || '0');
  if (typeof active === 'number' && (!Number.isInteger(active) || active < 0 || active >= SLOT_COUNT)) active = 0;
  const savedAddress = store.get('lmeow-active-address');
  if (typeof active === 'number' && savedAddress) {
    const match = slots.findIndex((wallet) => wallet.address === savedAddress);
    if (match >= 0) active = match;
  }
  if (typeof active === 'number' && !slots[active].address) {
    const first = slots.findIndex((w) => w.address);
    if (first >= 0) active = first;
  }
  return { slots, active };
}

const loaded = loadWallets();
const state = { slots: loaded.slots, active: loaded.active };
let testToolsOpen = false;

function selectedIndex() {
  return state.active;
}

function mineIndex(active = state.active) {
  if (active === 'mine') return 0;
  const match = /^mine:(\d+)$/.exec(String(active ?? ''));
  return match ? Number(match[1]) : -1;
}

function mineName(index) {
  return 'MyWallet ' + String(index + 1).padStart(2, '0');
}

function testName(index) {
  return 'Test Wallet ' + (index + 1);
}

function myVaults() {
  try {
    const listed = JSON.parse(store.get('lmeow-web-vaults') || 'null');
    if (Array.isArray(listed)) return listed.filter((vault) => vault && vault.address);
  } catch { /* fall through to the older single vault */ }
  try {
    const raw = store.get('lmeow-web-vault');
    const vault = raw ? JSON.parse(raw) : null;
    if (vault && vault.address) {
      store.set('lmeow-web-vaults', JSON.stringify([vault]));
      return [vault];
    }
  } catch { /* no saved wallet */ }
  return [];
}

function myVault() {
  const vaults = myVaults();
  const index = mineIndex();
  if (index >= 0) return vaults[index] || null;
  return vaults[0] || null;
}

function usingMine() {
  return mineIndex() >= 0;
}

function current() {
  if (usingMine()) {
    const vault = myVault();
    return { session: '', address: vault && vault.address ? String(vault.address) : '', mnemonic: '', mine: true };
  }
  return state.slots[state.active] || { session: '', address: '', mnemonic: '' };
}

function saveWallets() {
  store.set('lmeow-wallets', JSON.stringify(state.slots));
  store.set('lmeow-active', String(state.active));
  const wallet = current();
  if (!usingMine()) {
    store.set('lmeow-session', wallet.session);
    store.set('lmeow-address', wallet.address);
  }
  store.set('lmeow-active-address', wallet.address);
}

function syncWalletPick() {
  const pick = el('walletPick');
  if (pick) pick.value = String(state.active);
}

async function persistOpen() {
  const addresses = state.slots.map((wallet) => wallet.address).filter(Boolean);
  if (!addresses.length) return;
  try { await api('/api/open', { addresses }); } catch { /* the launchpad keeps the last open set */ }
}

async function adoptOpen() {
  const open = await api('/api/open');
  const wallets = open.wallets || [];
  if (!wallets.length) return;
  if (!state.slots.some((wallet) => wallet.address)) {
    for (let i = 0; i < Math.min(SLOT_COUNT, wallets.length); i++) {
      state.slots[i] = { session: wallets[i].session || '', address: wallets[i].address || '', mnemonic: wallets[i].mnemonic || '' };
    }
    state.active = 0;
    saveWallets();
    return;
  }
  for (const wallet of state.slots) {
    const match = wallets.find((row) => row.address === wallet.address);
    if (!match) continue;
    wallet.session = match.session || wallet.session;
    wallet.mnemonic = match.mnemonic || wallet.mnemonic;
  }
  saveWallets();
}

function shortAddr(address) {
  return address ? address.slice(0, 10) + '…' + address.slice(-6) : 'empty';
}

function paintAvatar(address) {
  const avatar = el('walletAvatar');
  if (!avatar) return;
  if (!address) {
    avatar.style.background = '#2a2744';
    avatar.textContent = '';
    return;
  }
  let hash = 0;
  for (const ch of address) hash = (hash * 33 + ch.charCodeAt(0)) >>> 0;
  avatar.style.background = `linear-gradient(135deg, hsl(${hash % 360} 80% 62%), hsl(${(hash >> 8) % 360} 75% 42%))`;
  avatar.textContent = address.slice(-2);
}

function renderWalletChip() {
  const wallet = current();
  const label = el('walletLabel');
  const button = el('walletBtn');
  if (!label || !button) return;
  paintAvatar(wallet.address);
  if (wallet.address) {
    const bal = market.account && market.account.balance ? coins(market.account.balance) : '';
    const name = wallet.mine ? mineName(Math.max(0, mineIndex())) : shortAddr(wallet.address);
    const locked = wallet.mine && !mineKey ? ' · locked' : '';
    label.textContent = (bal ? name + ' · ' + bal.replace(' LMEOW', '') : name) + locked;
    button.title = wallet.address;
  } else {
    label.textContent = wallet.mine ? mineName(Math.max(0, mineIndex())) : 'Connect wallet';
    button.title = wallet.mine ? 'Create MyWallet' : 'Connect wallet';
  }
}

function tokenHue(text) {
  let hash = 0;
  for (const ch of String(text)) hash = (hash * 33 + ch.charCodeAt(0)) >>> 0;
  return hash % 360;
}

function paintTokenIcon(node, label, seed) {
  if (!node) return;
  node.textContent = String(label || '?').slice(0, 2).toUpperCase();
  node.style.background = `linear-gradient(135deg, hsl(${tokenHue(seed)} 78% 58%), hsl(${(tokenHue(seed) + 40) % 360} 70% 40%))`;
}

function closePhMenus() {
  for (const menu of document.querySelectorAll('.ph-select-menu')) menu.hidden = true;
  for (const btn of document.querySelectorAll('.ph-select-btn')) btn.setAttribute('aria-expanded', 'false');
}

function availableTokens() {
  const held = (market.account && market.account.tokens) || [];
  const byId = Object.fromEntries(held.map((token) => [token.id, token]));
  const rows = [{
    id: 'lmeow',
    ticker: 'LMEOW',
    name: 'LMEOW',
    decimals: 8,
    balance: market.account ? String(market.account.balance) : '0',
  }];
  for (const token of market.tokens || []) {
    const mine = byId[token.id];
    rows.push({
      id: token.id,
      ticker: token.ticker,
      name: token.name,
      decimals: Number(token.decimals) || 0,
      balance: mine ? String(mine.balance) : '0',
    });
  }
  return rows.filter((token) => {
    try { return BigInt(token.balance || '0') > 0n; } catch { return false; }
  });
}

function selectedAsset() {
  const rows = availableTokens();
  return rows.find((token) => token.id === selectedTokenId) || rows[0] || {
    id: 'lmeow',
    ticker: 'LMEOW',
    name: 'LMEOW',
    decimals: 8,
    balance: '0',
  };
}

function assetBalance(token) {
  if (!token) return '0';
  if (token.id === 'lmeow') return coins(token.balance);
  return formatTokenAmount(token.balance, token.decimals) + ' ' + token.ticker;
}

function renderTokenPick() {
  const asset = selectedAsset();
  selectedTokenId = asset.id;
  paintTokenIcon(el('tokenSelectIcon'), asset.ticker, asset.id);
  if (el('tokenSelectTicker')) el('tokenSelectTicker').textContent = asset.ticker;
  if (el('tokenSelectBal')) el('tokenSelectBal').textContent = assetBalance(asset);
  if (el('balance')) el('balance').textContent = assetBalance(asset);
  const menu = el('tokenSelectMenu');
  if (!menu) return;
  const rows = availableTokens();
  menu.innerHTML = rows.length ? rows.map((token) =>
    `<button type="button" class="ph-option" data-token="${esc(token.id)}" role="option" aria-selected="${token.id === asset.id}">
      <span class="ph-token-icon" style="background:linear-gradient(135deg, hsl(${tokenHue(token.id)} 78% 58%), hsl(${(tokenHue(token.id) + 40) % 360} 70% 40%))">${esc(token.ticker.slice(0, 2))}</span>
      <span class="ph-select-copy"><strong>${esc(token.ticker)}</strong><small>${esc(token.name)}</small></span>
      <span class="ph-option-bal">${esc(assetBalance(token))}</span>
    </button>`
  ).join('') : '<div class="ph-option"><span class="ph-select-copy"><strong>No tokens with a balance</strong><small>Receive LMEOW or a token first</small></span></div>';
}

function renderWalletPick() {
  const pick = el('walletPick');
  if (!pick) return;
  const vaults = myVaults();
  const mineRows = (vaults.length ? vaults : [null]).map((vault, i) => ({
    value: 'mine:' + i,
    name: mineName(i),
    meta: vault && vault.address ? shortAddr(vault.address) : 'not created',
    icon: String(i + 1).padStart(2, '0'),
    seed: (vault && vault.address) || 'mine-' + i,
  }));
  if (vaults.length && vaults.length < 8) {
    mineRows.push({ value: 'add-mine', name: 'Add MyWallet', meta: 'create another', icon: '+', seed: 'add-mine' });
  }
  pick.innerHTML = mineRows.map((row) => `<option value="${row.value}">${row.name} — ${row.meta}</option>`).join('')
    + state.slots.map((wallet, i) =>
      `<option value="${i}">${testName(i)} — ${wallet.address ? shortAddr(wallet.address) : 'empty'}</option>`
    ).join('');
  pick.value = String(state.active);
  if (el('testWalletToggle')) el('testWalletToggle').hidden = usingMine();
  if (el('testWalletTools')) el('testWalletTools').hidden = usingMine() || !testToolsOpen;
  if (el('mineWalletTools')) el('mineWalletTools').hidden = !usingMine();
  if (el('showWords')) el('showWords').hidden = usingMine() || !testToolsOpen;
  const currentName = usingMine() ? mineName(Math.max(0, mineIndex())) : testName(Number(state.active) || 0);
  const currentMeta = current().address ? shortAddr(current().address) : (usingMine() ? 'not created' : 'empty');
  if (el('walletSelectName')) el('walletSelectName').textContent = currentName;
  if (el('walletSelectMeta')) el('walletSelectMeta').textContent = currentMeta;
  paintTokenIcon(el('walletSelectIcon'), usingMine() ? String(Math.max(0, mineIndex()) + 1).padStart(2, '0') : String(Number(state.active) + 1), current().address || currentName);
  const walletMenu = el('walletSelectMenu');
  if (walletMenu) {
    const rows = mineRows.concat(state.slots.map((wallet, i) => ({
      value: String(i),
      name: testName(i),
      meta: wallet.address ? shortAddr(wallet.address) : 'empty',
      icon: String(i + 1),
      seed: wallet.address || 'wallet-' + i,
    })));
    walletMenu.innerHTML = rows.map((row) =>
      `<button type="button" class="ph-option" data-wallet="${esc(row.value)}" role="option" aria-selected="${String(state.active) === row.value}">
        <span class="ph-token-icon" style="background:linear-gradient(135deg, hsl(${tokenHue(row.seed)} 78% 58%), hsl(${(tokenHue(row.seed) + 40) % 360} 70% 40%))">${esc(row.icon)}</span>
        <span class="ph-select-copy"><strong>${esc(row.name)}</strong><small>${esc(row.meta)}</small></span>
      </button>`
    ).join('');
  }
  const sendTo = el('sendTo');
  if (!sendTo) return;
  const others = myVaults()
    .map((item, i) => ({ wallet: { address: item.address }, name: mineName(i) }))
    .filter((row) => row.wallet.address && !(usingMine() && myVault() && row.wallet.address === myVault().address));
  for (const [i, wallet] of state.slots.entries()) {
    if (!wallet.address || (!usingMine() && i === state.active)) continue;
    others.push({ wallet, name: testName(i) });
  }
  sendTo.innerHTML = others.length
    ? others.map((row) => `<option value="${row.wallet.address}">${row.name} — ${shortAddr(row.wallet.address)}</option>`).join('')
    : '<option value="">Paste an address below</option>';
  const sendMenu = el('sendToMenu');
  if (sendMenu) {
    sendMenu.innerHTML = others.length
      ? others.map((row) =>
        `<button type="button" class="ph-option" data-send-to="${esc(row.wallet.address)}" role="option">
          <span class="ph-token-icon">${esc(row.name.replace(/\D/g, '').slice(-2) || 'W')}</span>
          <span class="ph-select-copy"><strong>${esc(row.name)}</strong><small>${esc(shortAddr(row.wallet.address))}</small></span>
        </button>`
      ).join('')
      : '<div class="ph-option"><span class="ph-select-copy"><strong>Paste an address</strong><small>No other wallets yet</small></span></div>';
  }
  if (el('sendToName') && sendTo.value) {
    const chosen = others.find((row) => row.wallet.address === sendTo.value) || others[0];
    if (chosen) {
      sendTo.value = chosen.wallet.address;
      el('sendToName').textContent = chosen.name;
      el('sendToMeta').textContent = shortAddr(chosen.wallet.address);
    }
  }
  renderTokenPick();
}

function say(msg, bad) {
  if (notice) {
    notice.textContent = msg;
    notice.classList.toggle('bad', Boolean(bad));
  }
  if (logBox) {
    logBox.textContent = msg;
    logBox.classList.toggle('bad', Boolean(bad));
  }
}

function enqueue(work) {
  const run = queue.then(work, work);
  queue = run.catch(() => {});
  return run;
}

const api = async (path, body) => {
  const res = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data.error || res.statusText);
  return data;
};
function withCommas(value) {
  const text = String(value ?? '0');
  const neg = text.startsWith('-');
  const raw = neg ? text.slice(1) : text;
  const [whole, frac] = raw.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (neg ? '-' : '') + grouped + (frac !== undefined ? '.' + frac : '');
}

function plainNumber(text) {
  return String(text || '').trim().replace(/,/g, '');
}

const coins = (paws) => {
  const n = BigInt(paws || 0);
  const whole = n / 100000000n;
  const frac = (n % 100000000n).toString().padStart(8, '0').slice(0, 4);
  return withCommas(whole.toString()) + '.' + frac + ' LMEOW';
};
const esc = (value) => String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
function tokenUnits(units, decimals) {
  const raw = String(units ?? '0');
  const d = Number(decimals) || 0;
  if (d <= 0) return withCommas(raw) + ' units';
  const padded = raw.padStart(d + 1, '0');
  return withCommas(padded.slice(0, -d)) + '.' + padded.slice(-d) + ' (' + withCommas(raw) + ' units)';
}

function formatTokenAmount(units, decimals) {
  const raw = String(units ?? '0');
  const d = Number(decimals) || 0;
  if (d <= 0) return withCommas(raw);
  const padded = raw.padStart(d + 1, '0');
  const whole = padded.slice(0, -d);
  const frac = padded.slice(-d).replace(/0+$/, '');
  return frac ? withCommas(whole) + '.' + frac : withCommas(whole);
}

const TOKEN_DECIMALS = 6;

const imageUploads = { tokenImage: Promise.resolve(), tokenBanner: Promise.resolve() };

function setPickPreview(kind, src, hint) {
  const preview = el(kind + 'Preview');
  const label = el(kind + 'Hint');
  const clear = el(kind + 'Clear');
  if (preview) {
    preview.hidden = !src;
    if (src) preview.src = src;
    else preview.removeAttribute('src');
  }
  if (label) label.hidden = Boolean(src);
  if (label && hint) label.textContent = hint;
  if (clear) clear.hidden = !src;
}

function bindImagePick(kind, emptyHint) {
  const pick = el(kind + 'Pick');
  const file = el(kind + 'File');
  const hidden = el(kind);
  const note = el(kind + 'Note');
  const clear = el(kind + 'Clear');
  if (!pick || !file || !hidden) return;
  pick.onclick = () => file.click();
  if (clear) {
    clear.onclick = () => {
      hidden.value = '';
      file.value = '';
      setPickPreview(kind, '', emptyHint);
      if (note) note.textContent = kind === 'tokenBanner' ? 'Wide image for the token page. Up to 2 MB.' : 'PNG, JPG, WEBP, or GIF. Up to 2 MB.';
    };
  }
  file.onchange = () => {
    const chosen = file.files && file.files[0];
    if (!chosen) return;
    const local = URL.createObjectURL(chosen);
    setPickPreview(kind, local, emptyHint);
    if (note) note.textContent = 'Saving image…';
    imageUploads[kind] = (async () => {
      const res = await fetch('/api/ipfs', { method: 'POST', headers: { 'content-type': chosen.type || 'application/octet-stream' }, body: chosen });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || 'could not save the image');
      hidden.value = data.uri;
      setPickPreview(kind, '/ipfs/' + data.cid, emptyHint);
      if (note) note.textContent = 'Image ready.';
      URL.revokeObjectURL(local);
    })().catch((err) => {
      hidden.value = '';
      setPickPreview(kind, '', emptyHint);
      if (note) note.textContent = err.message;
      say(err.message, true);
    });
  };
}

function packTokenMetadata() {
  const image = String(el('tokenImage')?.value || '').trim();
  const banner = String(el('tokenBanner')?.value || '').trim();
  const uri = String(el('tokenMeta')?.value || '').trim();
  const meta = {};
  if (image) meta.image = image;
  if (banner) meta.banner = banner;
  if (uri) meta.uri = uri;
  const text = Object.keys(meta).length ? JSON.stringify(meta) : '';
  if (new TextEncoder().encode(text).length > 256) throw new Error('metadata must be 256 bytes or less');
  return text;
}

function rawTokenSupply(whole, decimals) {
  const d = Number(decimals);
  if (d !== TOKEN_DECIMALS) throw new Error('tokens use 6 decimals');
  if (!/^\d+$/.test(String(whole))) throw new Error('starting supply must be a whole number');
  const raw = BigInt(whole) * 10n ** BigInt(d);
  if (raw <= 0n) throw new Error('starting supply must be above zero');
  if (raw > 18446744073709551615n) throw new Error('that supply is too large for these decimals');
  return raw;
}

function copyIcon() {
  return '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="7" width="11" height="13" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M6 16H5.5A1.5 1.5 0 0 1 4 14.5v-10A1.5 1.5 0 0 1 5.5 3h9A1.5 1.5 0 0 1 16 4.5V6" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>';
}

function copyCaButton(id) {
  return `<button type="button" class="copy-ca" data-copy-ca="${esc(id)}" title="Copy CA" aria-label="Copy CA">${copyIcon()}</button>`;
}

async function copyCa(id, button) {
  const text = String(id || '');
  if (!/^[0-9a-f]{64}$/.test(text)) throw new Error('CA is not valid');
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const box = document.createElement('textarea');
    box.value = text;
    box.setAttribute('readonly', '');
    document.body.appendChild(box);
    box.select();
    document.execCommand('copy');
    box.remove();
  }
  if (button) {
    button.classList.add('copied');
    button.title = 'Copied';
    setTimeout(() => {
      button.classList.remove('copied');
      button.title = 'Copy CA';
    }, 1200);
  }
  say('CA copied.');
}

function parseTokenAmount(text, decimals) {
  const d = Number(decimals) || 0;
  const value = plainNumber(text);
  if (d <= 0) {
    if (!/^\d+$/.test(value)) return 0n;
    return BigInt(value);
  }
  if (!new RegExp('^\\d+(\\.\\d{1,' + d + '})?$').test(value)) return 0n;
  const [whole, frac = ''] = value.split('.');
  return BigInt(whole) * 10n ** BigInt(d) + BigInt((frac + '0'.repeat(d)).slice(0, d));
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const FEE_BYTES = { swap: 5600, lp: 5600, remove: 5600, send: 5600, launch: 6000 };
const LAUNCH_FEE = 100000000n;

function networkFee(kind) {
  const fee = minFeePerByte * BigInt(FEE_BYTES[kind] || 5600);
  return kind === 'launch' ? fee + LAUNCH_FEE : fee;
}

function pawsToInput(paws) {
  const n = BigInt(paws < 0n ? 0n : paws);
  const whole = n / 100000000n;
  const frac = (n % 100000000n).toString().padStart(8, '0').replace(/0+$/, '');
  return withCommas(whole.toString()) + (frac ? '.' + frac : '');
}

function lmeowBalance() {
  try { return BigInt((market.account && market.account.balance) || '0'); } catch { return 0n; }
}

function heldRaw(tokenId) {
  const held = (market.account && market.account.tokens) || [];
  const row = held.find((token) => token.id === tokenId);
  try { return BigInt(row ? row.balance : '0'); } catch { return 0n; }
}

function maxLmeow(kind) {
  const bal = lmeowBalance();
  const fee = networkFee(kind);
  return bal > fee ? bal - fee : 0n;
}

function confirmTx(title, rows) {
  const root = el('txConfirm');
  const body = el('txConfirmBody');
  if (!root || !body) return Promise.resolve(true);
  if (el('txConfirmTitle')) el('txConfirmTitle').textContent = title;
  body.innerHTML = rows.map((row) => `<div><dt>${esc(row[0])}</dt><dd>${esc(row[1])}</dd></div>`).join('');
  root.hidden = false;
  return new Promise((resolve, reject) => {
    const finish = (ok) => {
      root.hidden = true;
      el('txOk').onclick = null;
      el('txCancel').onclick = null;
      if (ok) resolve();
      else {
        const err = new Error('Cancelled.');
        err.quiet = true;
        reject(err);
      }
    };
    el('txOk').onclick = () => finish(true);
    el('txCancel').onclick = () => finish(false);
  });
}

function parseLmeow(text) {
  const value = plainNumber(text);
  if (!/^\d+(\.\d{1,8})?$/.test(value)) return 0n;
  const [whole, frac = ''] = value.split('.');
  return BigInt(whole) * 100000000n + BigInt((frac + '00000000').slice(0, 8));
}

function quoteOut(amountIn, reserveIn, reserveOut) {
  if (amountIn <= 0n || reserveIn <= 0n || reserveOut <= 0n) return 0n;
  const inWithFee = amountIn * 997n;
  return (inWithFee * reserveOut) / (reserveIn * 1000n + inWithFee);
}

function selectedToken() {
  const id = el('swapToken') && el('swapToken').value;
  return (market.tokens || []).find((token) => token.id === id);
}

function selectedPool() {
  const token = selectedToken();
  return token ? (market.pools || []).find((pool) => pool.tokenId === token.id) : undefined;
}

function heldToken(tokenId) {
  const held = (market.account && market.account.tokens) || [];
  const row = held.find((token) => token.id === tokenId);
  const token = (market.tokens || []).find((item) => item.id === tokenId);
  return formatTokenAmount(row ? row.balance : '0', token ? token.decimals : 0);
}

function placeSwapTokens() {
  const select = el('swapToken');
  const payRow = el('swapPayRow');
  const recvRow = el('swapRecvRow');
  const payLmeow = el('swapPayToken');
  const recvLmeow = el('swapRecvToken');
  if (!select || !payRow || !recvRow || !payLmeow || !recvLmeow) return;
  const side = Number(el('side') && el('side').value || '0');
  if (side === 0) {
    payLmeow.hidden = false;
    recvLmeow.hidden = true;
    select.hidden = false;
    recvRow.appendChild(select);
  } else {
    payLmeow.hidden = true;
    recvLmeow.hidden = false;
    select.hidden = false;
    payRow.appendChild(select);
  }
}

function fillLpFromLmeow(lmeowRaw) {
  const token = el('poolToken') && market.tokens.find((item) => item.id === el('poolToken').value);
  const pool = token && (market.pools || []).find((item) => item.tokenId === token.id);
  let lmeow = lmeowRaw;
  let tokenRaw = token ? heldRaw(token.id) : 0n;
  if (pool && BigInt(pool.lmeow) > 0n) {
    const needed = (lmeow * BigInt(pool.token)) / BigInt(pool.lmeow);
    if (needed > tokenRaw && tokenRaw > 0n) lmeow = (tokenRaw * BigInt(pool.lmeow)) / BigInt(pool.token);
    else tokenRaw = needed;
  }
  if (el('liqLmeow')) el('liqLmeow').value = pawsToInput(lmeow);
  if (el('liqToken') && token) el('liqToken').value = formatTokenAmount(tokenRaw, token.decimals);
}

function fillLpFromToken(tokenRaw) {
  const token = el('poolToken') && market.tokens.find((item) => item.id === el('poolToken').value);
  const pool = token && (market.pools || []).find((item) => item.tokenId === token.id);
  let tokens = tokenRaw;
  let lmeow = maxLmeow('lp');
  if (pool && BigInt(pool.token) > 0n) {
    const needed = (tokens * BigInt(pool.lmeow)) / BigInt(pool.token);
    if (needed > lmeow && lmeow > 0n) tokens = (lmeow * BigInt(pool.token)) / BigInt(pool.lmeow);
    else lmeow = needed;
  }
  if (el('liqLmeow')) el('liqLmeow').value = pawsToInput(lmeow);
  if (el('liqToken') && token) el('liqToken').value = formatTokenAmount(tokens, token.decimals);
}

function updateSwapQuote() {
  const payToken = el('swapPayToken');
  const payBal = el('swapPayBal');
  const recvBal = el('swapRecvBal');
  const outBox = el('swapOut');
  const rate = el('swapRate');
  const swapBtn = el('swap');
  if (!payToken || !outBox || !rate || !swapBtn) return;
  placeSwapTokens();
  const token = selectedToken();
  const pool = selectedPool();
  const side = Number(el('side') && el('side').value || '0');
  const ticker = token ? token.ticker : 'Token';
  payToken.textContent = 'LMEOW';
  if (el('swapRecvToken')) el('swapRecvToken').textContent = 'LMEOW';
  if (payBal) payBal.textContent = side === 0
    ? (market.account ? coins(market.account.balance) : '0 LMEOW')
    : (token ? heldToken(token.id) + ' ' + ticker : '0');
  if (recvBal) recvBal.textContent = side === 0
    ? (token ? heldToken(token.id) + ' ' + ticker : '0')
    : (market.account ? coins(market.account.balance) : '0 LMEOW');
  const amountText = (el('swapAmount') && el('swapAmount').value) || '0';
  const decimals = token ? Number(token.decimals) || 0 : 0;
  let out = 0n;
  if (pool && token) {
    if (side === 0) out = quoteOut(parseLmeow(amountText), BigInt(pool.lmeow), BigInt(pool.token));
    else out = quoteOut(parseTokenAmount(amountText, decimals), BigInt(pool.token), BigInt(pool.lmeow));
    const oneToken = 10n ** BigInt(decimals);
    const one = side === 0
      ? quoteOut(100000000n, BigInt(pool.lmeow), BigInt(pool.token))
      : quoteOut(oneToken, BigInt(pool.token), BigInt(pool.lmeow));
    rate.textContent = side === 0
      ? `1 LMEOW ≈ ${formatTokenAmount(one, decimals)} ${ticker}`
      : `1 ${ticker} ≈ ${coins(one)}`;
  } else {
    rate.textContent = token ? 'This token has no pool yet. Add liquidity first.' : 'Select a token with a pool to see the rate.';
  }
  outBox.value = side === 0 ? formatTokenAmount(out, decimals) : withCommas((Number(out) / 1e8).toFixed(4));
  if (el('swapAmount')) el('swapAmount').inputMode = side === 0 ? 'decimal' : 'numeric';
  const wallet = current();
  if (!swapBtn.disabled) swapBtn.textContent = wallet.address ? 'Swap' : 'Connect wallet';
  if (el('swapFee')) el('swapFee').textContent = 'Network fee about ' + coins(networkFee('swap'));
}

async function waitMined(txid) {
  for (let i = 0; i < 180; i++) {
    try {
      const t = await api('/api/tx/' + txid);
      if (t.mempool === false && Number(t.confirmations) > 0) return t;
    } catch {
      // The transaction may not be indexed for a moment.
    }
    await sleep(1000);
  }
  throw new Error('still waiting for a block. The transaction may still confirm.');
}

function watch(txid, done) {
  pending.add(txid);
  say(pending.size + ' waiting for the next 1-minute block. You can send more now.');
  void waitMined(txid).then(async () => {
    pending.delete(txid);
    await refresh();
    say(pending.size ? pending.size + ' still waiting for the next block.' : done);
  }).catch((e) => {
    pending.delete(txid);
    say(e.message, true);
  });
}

function showEmptyWallet() {
  if (el('address')) el('address').textContent = 'none';
  if (el('balance')) el('balance').textContent = '0 LMEOW';
  if (el('tokenBalances')) el('tokenBalances').textContent = 'Create a wallet to see token balances.';
  if (el('receiveAddress')) el('receiveAddress').textContent = 'none';
  renderTokenPick();
  if (el('lpBalances')) el('lpBalances').textContent = 'Create a wallet to see LP balances.';
}

async function refresh() {
  renderWalletPick();
  const info = await api('/api/status');
  chainNetwork = info.status.network;
  try { minFeePerByte = BigInt(info.status.minFeePerByte || 1000); } catch { minFeePerByte = 1000n; }
  chainHeight = Number(info.status.height) || 1;
  faucetReserve = info.faucetBalance;
  const chain = `${info.status.network} height ${withCommas(info.status.height)} · mempool ${withCommas(info.status.mempoolSize)} · faucet ${coins(info.faucetBalance)}`;
  if (el('chain')) el('chain').textContent = chain;
  if (el('faucetReserve')) el('faucetReserve').textContent = coins(info.faucetBalance);
  const tokens = await api('/api/tokens');
  const pools = await api('/api/pools');
  market.tokens = tokens.tokens || [];
  market.pools = pools.pools || [];
  const poolById = Object.fromEntries(market.pools.map((p) => [p.tokenId, p]));
  if (el('tokenRows')) {
    const rows = market.tokens.map((t) => {
      const p = poolById[t.id];
      const href = '/explorer/token/' + encodeURIComponent(t.id);
      return `<tr class="token-row" data-open-token="${esc(t.id)}"><td><a href="${href}">${esc(t.ticker)}</a></td><td><a href="${href}">${esc(t.name)}</a></td><td>${copyCaButton(t.id)}</td><td>${esc(formatTokenAmount(t.supply, t.decimals))}</td><td>${p ? coins(p.lmeow) : '—'}</td><td>${p ? formatTokenAmount(p.token, t.decimals) : '—'}</td></tr>`;
    }).join('');
    el('tokenRows').innerHTML = rows || '<tr><td colspan="6">No tokens yet.</td></tr>';
  }
  const options = market.tokens.map((t) => `<option value="${esc(t.id)}">${esc(t.ticker)}</option>`).join('');
  for (const id of ['poolToken', 'swapToken']) {
    const select = el(id);
    if (!select) continue;
    const keep = select.value;
    select.innerHTML = options;
    if ([...select.options].some((o) => o.value === keep)) select.value = keep;
  }
  const wallet = current();
  if (wallet.address) {
    if (el('address')) el('address').textContent = wallet.address;
    if (el('receiveAddress')) el('receiveAddress').textContent = wallet.address;
    const acct = await api('/api/account/' + wallet.address);
    market.account = { ...acct.account, tokens: acct.tokens || [], lp: acct.lp || [] };
    if (el('balance')) el('balance').textContent = coins(acct.account.balance);
    if (el('faucetAddress')) el('faucetAddress').textContent = wallet.address;
    if (el('faucetWalletBalance')) el('faucetWalletBalance').textContent = coins(acct.account.balance);
    if (el('lpLmeowBal')) el('lpLmeowBal').textContent = coins(acct.account.balance);
    const held = acct.tokens || [];
    if (el('tokenBalances')) {
      const rows = availableTokens();
      el('tokenBalances').innerHTML = rows.length
        ? rows.map((token) =>
          `<button type="button" class="ph-token-row" data-token="${esc(token.id)}">
            <span class="ph-token-icon" style="background:linear-gradient(135deg, hsl(${tokenHue(token.id)} 78% 58%), hsl(${(tokenHue(token.id) + 40) % 360} 70% 40%))">${esc(token.ticker.slice(0, 2))}</span>
            <span class="ph-select-copy"><strong>${esc(token.ticker)}</strong><small>${esc(token.name)}</small></span>
            <span class="ph-option-bal">${esc(assetBalance(token))}</span>
          </button>`
        ).join('')
        : 'No tokens with a balance yet.';
    }
    const tickerById = Object.fromEntries(market.tokens.map((t) => [t.id, t.ticker]));
    const lp = (acct.lp || []).filter((row) => {
      try { return BigInt(row.balance || '0') > 0n; } catch { return false; }
    });
    if (el('lpBalances')) {
      el('lpBalances').innerHTML = lp.length
        ? lp.map((row) => `<div><strong>${esc(tickerById[row.tokenId] || 'LP')}</strong> · ${esc(withCommas(row.balance))} LP</div>`).join('')
        : 'No LP yet.';
    }
    const poolToken = el('poolToken') && market.tokens.find((t) => t.id === el('poolToken').value);
    if (el('lpTokenBal')) el('lpTokenBal').textContent = poolToken ? heldToken(poolToken.id) + ' ' + poolToken.ticker : '0';
    if (el('lpFee')) el('lpFee').textContent = 'Network fee about ' + coins(networkFee('lp'));
  } else {
    market.account = null;
    showEmptyWallet();
    if (el('faucetAddress')) el('faucetAddress').textContent = 'none';
    if (el('faucetWalletBalance')) el('faucetWalletBalance').textContent = '0 LMEOW';
  }
  renderWalletChip();
  renderTokenPick();
  updateSwapQuote();
}

async function withButton(id, busyText, work, confirm) {
  const button = el(id);
  if (!button) return;
  const idle = button.textContent;
  if (confirm) {
    try {
      await confirm();
    } catch (e) {
      if (!e.quiet) say(e.message, true);
      return;
    }
  }
  button.disabled = true;
  button.textContent = busyText;
  try {
    await work();
  } catch (e) {
    if (!e.quiet) say(e.message, true);
  } finally {
    button.disabled = false;
    button.textContent = idle;
    if (id === 'swap') updateSwapQuote();
  }
}

function placeWallet(wallet) {
  selectedIndex();
  if (usingMine()) {
    const empty = state.slots.findIndex((row) => !row.address);
    if (empty < 0) throw new Error('already have 3 wallets, switch with the pull down');
    state.active = empty;
  }
  const match = state.slots.findIndex((row) => row.address === wallet.address);
  let slot = match;
  if (slot < 0 && (!state.slots[state.active].address || !state.slots[state.active].session)) slot = state.active;
  if (slot < 0) slot = state.slots.findIndex((row) => !row.address);
  if (slot < 0) throw new Error('already have 3 wallets, switch with the pull down');
  state.slots[slot] = { session: wallet.session, address: wallet.address, mnemonic: wallet.mnemonic || state.slots[slot].mnemonic || '' };
  state.active = slot;
  saveWallets();
  syncWalletPick();
}

async function reopenWallet(wallet) {
  if (wallet.mnemonic) {
    const live = await api('/api/restore', { mnemonic: wallet.mnemonic });
    wallet.session = live.session;
    wallet.address = live.address;
    wallet.mnemonic = live.mnemonic || wallet.mnemonic;
    return;
  }
  if (!wallet.address) return;
  const live = await api('/api/reopen', { address: wallet.address });
  wallet.session = live.session;
  wallet.address = live.address;
  wallet.mnemonic = live.mnemonic || '';
}

function signer(wallet) {
  return { session: wallet.session, address: wallet.address };
}

async function checkSessions() {
  try { await adoptOpen(); } catch { /* local slots still reopen below */ }
  for (const wallet of state.slots) {
    if (wallet.session || wallet.address) {
      try {
        const live = await api('/api/session', { session: wallet.session, address: wallet.address });
        if (live.session) wallet.session = live.session;
        if (live.address) wallet.address = live.address;
        if (live.mnemonic) wallet.mnemonic = live.mnemonic;
        continue;
      } catch {
        wallet.session = '';
      }
    }
    if (wallet.address || wallet.mnemonic) {
      try { await reopenWallet(wallet); } catch { wallet.session = ''; }
    }
  }
  saveWallets();
  await persistOpen();
}

function showWords() {
  const wallet = current();
  const box = el('mnemonic');
  if (!box) return;
  if (wallet.mine) {
    box.textContent = 'Export My wallet words on the Wallet page. That page asks for the password.';
    return;
  }
  if (!wallet.mnemonic) {
    box.textContent = 'No stored words for this wallet yet.';
    return;
  }
  box.textContent = testName(state.active) + ' words: ' + wallet.mnemonic;
}

async function mineLib() {
  if (!mineCrypto) mineCrypto = await import('/wallet-crypto.js');
  return mineCrypto;
}

const AUTOLOCK_KEY = 'lmeow-autolock-ms';
const MINE_SESSION_KEY = 'lmeow-mine-session';
const DEFAULT_AUTOLOCK_MS = 5 * 60 * 1000;
let mineIdleTimer = 0;

function autoLockMs() {
  const raw = Number(store.get(AUTOLOCK_KEY) || DEFAULT_AUTOLOCK_MS);
  return Number.isFinite(raw) && raw >= 60_000 ? raw : DEFAULT_AUTOLOCK_MS;
}

function readMineSession() {
  try {
    const raw = sessionStorage.getItem(MINE_SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeMineSession(address, words) {
  try {
    sessionStorage.setItem(MINE_SESSION_KEY, JSON.stringify({
      address,
      words,
      expires: Date.now() + autoLockMs(),
    }));
  } catch { /* private mode */ }
}

function clearMineSession() {
  try { sessionStorage.removeItem(MINE_SESSION_KEY); } catch { /* private mode */ }
}

function armMineIdle() {
  clearTimeout(mineIdleTimer);
  if (!mineKey) return;
  const session = readMineSession();
  const wait = Math.max(1000, (session && session.expires ? session.expires : Date.now() + autoLockMs()) - Date.now());
  mineIdleTimer = setTimeout(() => {
    const live = readMineSession();
    if (live && live.expires > Date.now()) {
      armMineIdle();
      return;
    }
    lockMine('My wallet locked after the auto-lock timer.');
  }, wait);
}

function touchMineSession() {
  const session = readMineSession();
  if (!mineKey || !session || !session.words) return;
  writeMineSession(session.address, session.words);
  armMineIdle();
}

function wipeMine() {
  if (mineKey && mineCrypto) mineCrypto.wipeKey(mineKey);
  mineKey = null;
}

function lockMine(message) {
  wipeMine();
  clearMineSession();
  clearTimeout(mineIdleTimer);
  renderWalletChip();
  if (message) say(message);
}

async function restoreMineSession() {
  if (mineKey) return mineKey;
  const vault = myVault();
  const session = readMineSession();
  if (!vault || !session || !session.words || session.expires <= Date.now() || session.address !== vault.address) {
    if (session && session.expires <= Date.now()) clearMineSession();
    return null;
  }
  const lib = await mineLib();
  mineKey = lib.keyFromMnemonic(session.words, 0);
  armMineIdle();
  return mineKey;
}

async function unlockMine() {
  if (mineKey) return mineKey;
  if (await restoreMineSession()) return mineKey;
  const vault = myVault();
  if (!vault) throw new Error('Create My wallet on the Wallet page first.');
  const password = (el('minePassword') && el('minePassword').value) || '';
  if (!password) {
    openWalletMenu(true);
    throw new Error('Unlock My wallet with its password.');
  }
  const lib = await mineLib();
  say('Unlocking My wallet. This takes a moment.');
  const opened = await lib.unlockVault(lib.getParams(chainNetwork), lib.validateKeystoreShape(vault), password);
  mineKey = opened.key;
  writeMineSession(opened.address, opened.words);
  opened.words = '';
  if (el('minePassword')) el('minePassword').value = '';
  armMineIdle();
  return mineKey;
}

async function submitMine(build) {
  const lib = await mineLib();
  const key = await unlockMine();
  const params = lib.getParams(chainNetwork);
  const address = lib.encodeAddress(params, key.address);
  const acct = (await api('/api/account/' + address)).account;
  const draft = build(lib, params, key, acct, 0n);
  const tx = build(lib, params, key, acct, lib.minFeeForTx(params, draft));
  return api('/api/tx', { hex: lib.toHex(lib.serializeTx(tx)) });
}

function sendTarget() {
  const pasted = el('sendToAddr') && el('sendToAddr').value.trim();
  if (pasted) return pasted;
  return el('sendTo') ? el('sendTo').value : '';
}

async function unlock() {
  if (usingMine()) {
    await unlockMine();
    return current();
  }
  const wallet = current();
  if (!wallet.address && !wallet.mnemonic) {
    await adoptOpen();
  }
  const selected = current();
  if (!selected.address && !selected.mnemonic) throw new Error('create or restore the selected wallet first');
  try {
    const live = await api('/api/session', { session: selected.session, address: selected.address });
    if (live.session) selected.session = live.session;
    if (live.address) selected.address = live.address;
    if (live.mnemonic) selected.mnemonic = live.mnemonic;
    saveWallets();
    await persistOpen();
    return selected;
  } catch {
    selected.session = '';
  }
  await reopenWallet(selected);
  saveWallets();
  await persistOpen();
  if (!selected.session) throw new Error(testName(state.active) + ' could not be opened. Create a new test wallet.');
  return selected;
}

function openWalletMenu(open) {
  const menu = el('walletMenu');
  const button = el('walletBtn');
  if (!menu || !button) return;
  menu.hidden = !open;
  button.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (!open) closePhMenus();
}

function showWalletHome() {
  if (el('walletHome')) el('walletHome').hidden = false;
  if (el('receivePanel')) el('receivePanel').hidden = true;
  if (el('sendPanel')) el('sendPanel').hidden = true;
}

function showReceive() {
  if (!current().address) throw new Error(usingMine() ? 'Create My wallet on the Wallet page first.' : 'create a wallet first');
  if (el('walletHome')) el('walletHome').hidden = true;
  if (el('sendPanel')) el('sendPanel').hidden = true;
  if (el('receivePanel')) el('receivePanel').hidden = false;
  if (el('receiveAddress')) el('receiveAddress').textContent = current().address;
}

function showSend() {
  if (!current().address) throw new Error(usingMine() ? 'Create My wallet on the Wallet page first.' : 'create a wallet first');
  if (el('walletHome')) el('walletHome').hidden = true;
  if (el('receivePanel')) el('receivePanel').hidden = true;
  if (el('sendPanel')) el('sendPanel').hidden = false;
}

function parseAssetAmount(text, token) {
  const value = plainNumber(text);
  if (token.id === 'lmeow') {
    if (!/^\d+(\.\d{1,8})?$/.test(value)) throw new Error('amount must be a LMEOW number with up to 8 decimals');
    const [whole, frac = ''] = value.split('.');
    return BigInt(whole) * 100000000n + BigInt((frac + '00000000').slice(0, 8));
  }
  const decimals = Number(token.decimals) || 0;
  if (decimals === 0) {
    if (!/^\d+$/.test(value)) throw new Error('token amount must be a whole number of units');
    return BigInt(value);
  }
  const re = new RegExp('^\\d+(\\.\\d{1,' + decimals + '})?$');
  if (!re.test(value)) throw new Error('token amount must have up to ' + decimals + ' decimals');
  const [whole, frac = ''] = value.split('.');
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt((frac + '0'.repeat(decimals)).slice(0, decimals));
}

if (el('walletBtn')) {
  el('walletBtn').onclick = () => {
    const menu = el('walletMenu');
    openWalletMenu(menu && menu.hidden);
  };
}
document.addEventListener('click', (event) => {
  const slot = document.querySelector('.wallet-slot');
  if (slot && !slot.contains(event.target)) openWalletMenu(false);
});

async function chooseWallet(next) {
  if (next === 'add-mine') {
    location.href = '/wallet?add=1';
    return;
  }
  if (el('walletPick')) el('walletPick').value = next;
  const nextMine = mineIndex(next);
  if (nextMine >= 0) {
    const vault = myVaults()[nextMine];
    if (mineKey && (!vault || vault.address !== (readMineSession() && readMineSession().address))) lockMine();
    state.active = 'mine:' + nextMine;
  } else {
    state.active = Number(next);
  }
  saveWallets();
  showWalletHome();
  if (el('mnemonic')) el('mnemonic').textContent = '';
  try {
    if (usingMine()) {
      await restoreMineSession();
      await refresh();
      const name = mineName(mineIndex());
      say(current().address ? (mineKey ? 'Connected ' + name + '.' : name + ' is selected. Unlock it with the password to sign.') : 'Create ' + name + ' on the Wallet page first.');
      return;
    }
    if (current().address || current().mnemonic) await unlock();
    showWords();
    await refresh();
    const wallet = current();
    say(wallet.session ? 'Connected ' + testName(state.active) + '.' : testName(state.active) + ' is empty. Create or restore one.');
  } catch (e) {
    say(e.message, true);
  }
}

if (el('walletPick')) {
  el('walletPick').onchange = () => chooseWallet(el('walletPick').value);
}

function bindPhButton(id, menuId) {
  if (!el(id)) return;
  el(id).onclick = (event) => {
    event.stopPropagation();
    const menu = el(menuId);
    const open = menu && menu.hidden;
    closePhMenus();
    if (menu) menu.hidden = !open;
    el(id).setAttribute('aria-expanded', open ? 'true' : 'false');
  };
}

bindPhButton('walletSelectBtn', 'walletSelectMenu');
bindPhButton('tokenSelectBtn', 'tokenSelectMenu');
bindPhButton('sendToBtn', 'sendToMenu');

document.addEventListener('click', (event) => {
  const option = event.target.closest('[data-wallet], [data-token], [data-send-to], .ph-token-row');
  if (option && option.dataset.wallet) {
    closePhMenus();
    chooseWallet(option.dataset.wallet);
    return;
  }
  if (option && option.dataset.token) {
    selectedTokenId = option.dataset.token;
    renderTokenPick();
    closePhMenus();
    return;
  }
  if (option && option.dataset.sendTo) {
    if (el('sendTo')) el('sendTo').value = option.dataset.sendTo;
    if (el('sendToAddr')) el('sendToAddr').value = '';
    if (el('sendToName')) el('sendToName').textContent = option.querySelector('strong')?.textContent || 'Wallet';
    if (el('sendToMeta')) el('sendToMeta').textContent = option.querySelector('small')?.textContent || '';
    closePhMenus();
    return;
  }
  if (!event.target.closest('.ph-select')) closePhMenus();
});

if (el('receiveBtn')) el('receiveBtn').onclick = () => { try { showReceive(); } catch (e) { say(e.message, true); } };
if (el('sendBtn')) el('sendBtn').onclick = () => { try { showSend(); } catch (e) { say(e.message, true); } };
if (el('receiveBack')) el('receiveBack').onclick = () => showWalletHome();
if (el('sendBack')) el('sendBack').onclick = () => showWalletHome();
if (el('copyAddress')) {
  el('copyAddress').onclick = async () => {
    const address = current().address;
    if (!address) return say('create a wallet first', true);
    try {
      await navigator.clipboard.writeText(address);
      say('Address copied.');
    } catch {
      say(address);
    }
  };
}

if (el('newWallet')) {
  el('newWallet').onclick = () => withButton('newWallet', 'Creating wallet…', async () => {
    selectedIndex();
    if (state.slots.every((wallet) => wallet.address && wallet.session)) throw new Error('already have 3 wallets, switch with the pull down');
    const w = await api('/api/wallet', {});
    placeWallet(w);
    await persistOpen();
    showWords();
    await refresh();
    say(testName(state.active) + ' created and connected.');
  });
}

if (el('restore')) {
  el('restore').onclick = () => withButton('restore', 'Restoring…', async () => {
    const w = await api('/api/restore', { mnemonic: el('restoreWords').value });
    const existing = state.slots.find((wallet) => wallet.address === w.address);
    if (existing && existing.session) throw new Error('that wallet is already connected in the list');
    placeWallet(w);
    await persistOpen();
    await refresh();
    say(testName(state.active) + ' restored and connected.');
  });
}

if (el('testWalletToggle')) {
  el('testWalletToggle').onclick = () => {
    testToolsOpen = !testToolsOpen;
    el('testWalletToggle').textContent = testToolsOpen ? 'Hide test wallet tools' : 'Test wallet tools';
    renderWalletPick();
  };
}
if (el('showWords')) el('showWords').onclick = () => showWords();

if (el('unlockMine')) {
  el('unlockMine').onclick = () => withButton('unlockMine', 'Unlocking…', async () => {
    await unlockMine();
    await refresh();
    say('My wallet unlocked.');
  });
}
if (el('lockMine')) {
  el('lockMine').onclick = () => lockMine('My wallet locked.');
}
if (el('autoLock')) {
  el('autoLock').value = String(autoLockMs());
  el('autoLock').onchange = () => {
    store.set(AUTOLOCK_KEY, el('autoLock').value);
    touchMineSession();
    say('My wallet auto-lock set to ' + el('autoLock').selectedOptions[0].textContent + '.');
  };
}

async function claimFaucet(buttonId) {
  const wallet = current();
  if (!wallet.address) throw new Error(wallet.mine ? 'Create My wallet on the Wallet page first.' : 'create a wallet first');
  const r = await api('/api/faucet', { address: wallet.address });
  const who = wallet.mine ? mineName(Math.max(0, mineIndex())) : testName(state.active);
  watch(r.txid, 'Faucet paid 500 LMEOW to ' + who + '.');
}

if (el('faucetClaim')) {
  el('faucetClaim').onclick = () => enqueue(() => withButton('faucetClaim', 'Sending 500 LMEOW…', () => claimFaucet('faucetClaim')));
}

if (el('send')) {
  el('send').onclick = () => enqueue(() => withButton('send', 'Sending…', async () => {
    const to = sendTarget();
    const asset = selectedAsset();
    const amountText = plainNumber(el('sendAmount').value);
    if (usingMine()) {
      const amount = parseAssetAmount(amountText, asset);
      const r = await submitMine((lib, params, key, acct, fee) => {
        if (asset.id === 'lmeow') {
          return lib.signPayment(params, key, {
            height: chainHeight + 1,
            keyKnown: Boolean(acct.keyKnown),
          }, {
            nonce: Number(acct.pendingNonce),
            to: lib.decodeAddress(params, to),
            amount,
            fee,
          });
        }
        return lib.signTokenPayment(params, key, { keyKnown: Boolean(acct.keyKnown) }, {
          nonce: Number(acct.pendingNonce),
          to: lib.decodeAddress(params, to),
          tokenId: lib.fromHex(asset.id),
          amount,
          fee,
        });
      });
      watch(r.txid, 'Sent ' + asset.ticker + ' in ' + r.txid);
      return;
    }
    const wallet = await unlock();
    const r = asset.id === 'lmeow'
      ? await api('/api/send', { ...signer(wallet), to, amount: amountText })
      : await api('/api/token-send', { ...signer(wallet), to, tokenId: asset.id, amount: amountText });
    watch(r.txid, 'Sent ' + asset.ticker + ' in ' + r.txid);
  }, async () => {
    const to = sendTarget();
    if (!to) throw new Error('choose a wallet or paste an address');
    const asset = selectedAsset();
    const amountText = plainNumber(el('sendAmount').value);
    await confirmTx('Confirm send', [
      ['Send', withCommas(amountText) + ' ' + asset.ticker],
      ['To', to],
      ['Network fee', coins(networkFee('send'))],
      ['Wallet', current().address || ''],
    ]);
  }));
}

if (el('tokenRows')) {
  el('tokenRows').onclick = (event) => {
    const copy = event.target.closest('[data-copy-ca]');
    if (copy) {
      event.preventDefault();
      copyCa(copy.dataset.copyCa, copy).catch((e) => say(e.message, true));
      return;
    }
    const row = event.target.closest('tr[data-open-token]');
    if (!row || event.target.closest('a')) return;
    location.href = '/explorer/token/' + row.dataset.openToken;
  };
}

document.addEventListener('click', (event) => {
  const copy = event.target.closest('[data-copy-ca]');
  if (!copy || copy.closest('#tokenRows')) return;
  event.preventDefault();
  copyCa(copy.dataset.copyCa, copy).catch((e) => say(e.message, true));
});

if (el('launch')) {
  el('launch').onclick = () => enqueue(() => withButton('launch', 'Launching…', async () => {
    const ticker = el('ticker').value;
    const name = el('name').value;
    const decimals = TOKEN_DECIMALS;
    const supply = el('supply').value;
    const rawSupply = rawTokenSupply(supply, decimals);
    await imageUploads.tokenImage;
    await imageUploads.tokenBanner;
    const metadata = packTokenMetadata();
    if (usingMine()) {
      const r = await submitMine((lib, params, key, acct, fee) => lib.signTokenCreate(params, key, {
        nonce: Number(acct.pendingNonce),
        ticker: lib.utf8(String(ticker).toUpperCase()),
        name: lib.utf8(name),
        decimals,
        supply: rawSupply,
        fee,
        metadata: lib.utf8(metadata),
      }));
      watch(r.txid, 'Launched ' + String(ticker).toUpperCase() + ' in ' + r.txid);
      return;
    }
    const wallet = await unlock();
    const r = await api('/api/launch', {
      ...signer(wallet),
      ticker,
      name,
      decimals,
      supply,
      metadata,
    });
    watch(r.txid, 'Launched ' + r.ticker + ' in ' + r.txid);
  }, async () => {
    const ticker = el('ticker').value;
    const name = el('name').value;
    rawTokenSupply(el('supply').value, TOKEN_DECIMALS);
    await imageUploads.tokenImage;
    await imageUploads.tokenBanner;
    packTokenMetadata();
    await confirmTx('Confirm launch', [
      ['Token', String(ticker).toUpperCase() + ' · ' + name],
      ['Supply', withCommas(el('supply').value)],
      ['Decimals', String(TOKEN_DECIMALS)],
      ['Network fee', coins(networkFee('launch'))],
      ['Wallet', current().address || ''],
    ]);
  }));
}

if (el('addLiq')) {
  el('addLiq').onclick = () => enqueue(() => withButton('addLiq', 'Adding liquidity…', async () => {
    const tokenId = el('poolToken').value;
    const lmeow = plainNumber(el('liqLmeow').value);
    const poolToken = market.tokens.find((item) => item.id === tokenId);
    const tokenRaw = parseTokenAmount(el('liqToken').value, poolToken ? poolToken.decimals : 0);
    if (tokenRaw <= 0n) throw new Error('enter a token amount');
    const token = tokenRaw.toString();
    if (usingMine()) {
      const poolRow = (market.pools || []).find((pool) => pool.tokenId === tokenId);
      const r = await submitMine((lib, params, key, acct, fee) => {
        const pool = poolRow ? { tokenId: lib.fromHex(tokenId), lmeow: BigInt(poolRow.lmeow), token: BigInt(poolRow.token), lpSupply: BigInt(poolRow.lpSupply) } : undefined;
        const quote = lib.quoteAdd(pool, parseLmeow(lmeow), tokenRaw);
        return lib.signPoolLiquidity(params, key, {
          nonce: Number(acct.pendingNonce),
          tokenId: lib.fromHex(tokenId),
          lmeowAmount: parseLmeow(lmeow),
          tokenAmount: tokenRaw,
          minLp: quote.lp,
          fee,
        });
      });
      watch(r.txid, 'Pool updated in ' + r.txid);
      return;
    }
    const wallet = await unlock();
    const r = await api('/api/liquidity', {
      ...signer(wallet),
      tokenId,
      lmeow,
      token,
    });
    watch(r.txid, 'Pool updated, LP ' + withCommas(r.lp));
  }, async () => {
    const tokenId = el('poolToken').value;
    const poolToken = market.tokens.find((item) => item.id === tokenId);
    const tokenRaw = parseTokenAmount(el('liqToken').value, poolToken ? poolToken.decimals : 0);
    if (tokenRaw <= 0n) throw new Error('enter a token amount');
    await confirmTx('Confirm liquidity', [
      ['Add', withCommas(plainNumber(el('liqLmeow').value)) + ' LMEOW'],
      ['Token', withCommas(plainNumber(el('liqToken').value)) + ' ' + (poolToken ? poolToken.ticker : '')],
      ['Network fee', coins(networkFee('lp'))],
      ['Wallet', current().address || ''],
    ]);
  }));
}

if (el('removeLiq')) {
  el('removeLiq').onclick = () => enqueue(() => withButton('removeLiq', 'Removing liquidity…', async () => {
    const tokenId = el('poolToken').value;
    const lp = plainNumber(el('removeLp').value);
    if (usingMine()) {
      const r = await submitMine((lib, params, key, acct, fee) => lib.signRemoveLiquidity(params, key, {
        nonce: Number(acct.pendingNonce),
        tokenId: lib.fromHex(tokenId),
        lpAmount: BigInt(lp),
        minLmeow: 1n,
        minToken: 1n,
        fee,
      }));
      watch(r.txid, 'Liquidity removed in ' + r.txid);
      return;
    }
    const wallet = await unlock();
    const r = await api('/api/remove', {
      ...signer(wallet),
      tokenId,
      lp,
    });
    watch(r.txid, 'Liquidity removed in ' + r.txid);
  }, async () => {
    const lp = plainNumber(el('removeLp').value);
    if (!lp) throw new Error('enter an LP amount');
    await confirmTx('Confirm remove liquidity', [
      ['Burn', withCommas(lp) + ' LP'],
      ['Network fee', coins(networkFee('remove'))],
      ['Wallet', current().address || ''],
    ]);
  }));
}

function fillSwapShare(percent) {
  const side = Number(el('side') && el('side').value || '0');
  const share = BigInt(percent);
  if (side === 0) el('swapAmount').value = pawsToInput((maxLmeow('swap') * share) / 100n);
  else {
    const token = selectedToken();
    const held = token ? heldRaw(token.id) : 0n;
    el('swapAmount').value = token ? formatTokenAmount((held * share) / 100n, token.decimals) : '0';
  }
  updateSwapQuote();
}
if (el('swapPct25')) el('swapPct25').onclick = () => fillSwapShare(25);
if (el('swapPct50')) el('swapPct50').onclick = () => fillSwapShare(50);
if (el('swapMax')) el('swapMax').onclick = () => fillSwapShare(100);
if (el('lpLmeowMax')) el('lpLmeowMax').onclick = () => fillLpFromLmeow(maxLmeow('lp'));
if (el('lpTokenMax')) {
  el('lpTokenMax').onclick = () => {
    const token = el('poolToken') && market.tokens.find((item) => item.id === el('poolToken').value);
    fillLpFromToken(token ? heldRaw(token.id) : 0n);
  };
}
if (el('removeLpMax')) {
  el('removeLpMax').onclick = () => {
    const tokenId = el('poolToken') && el('poolToken').value;
    const row = ((market.account && market.account.lp) || []).find((item) => item.tokenId === tokenId);
    if (el('removeLp')) el('removeLp').value = row ? withCommas(row.balance) : '0';
  };
}
if (el('swapAmount')) el('swapAmount').oninput = () => updateSwapQuote();
if (el('swapToken')) el('swapToken').onchange = () => updateSwapQuote();
if (el('poolToken')) el('poolToken').onchange = () => refresh().catch(() => {});
if (el('swapFlip')) {
  el('swapFlip').onclick = () => {
    const side = el('side');
    side.value = side.value === '0' ? '1' : '0';
    updateSwapQuote();
  };
}

if (el('swap')) {
  el('swap').onclick = () => {
    if (!current().address) {
      openWalletMenu(true);
      say('Connect wallet');
      event.stopPropagation();
      return;
    }
    enqueue(() => withButton('swap', 'Swapping…', async () => {
      const tokenId = el('swapToken').value;
      const side = Number(el('side').value);
      const amountText = plainNumber(el('swapAmount').value);
      const token = selectedToken();
      const pool = selectedPool();
      const amount = side === 0 ? parseLmeow(amountText) : parseTokenAmount(amountText, token ? token.decimals : 0);
      const out = pool && amount > 0n
        ? (side === 0 ? quoteOut(amount, BigInt(pool.lmeow), BigInt(pool.token)) : quoteOut(amount, BigInt(pool.token), BigInt(pool.lmeow)))
        : 0n;
      if (usingMine()) {
        if (!pool) throw new Error('this token has no pool yet');
        if (amount <= 0n) throw new Error(side === 0 ? 'enter a LMEOW amount' : 'enter a whole token amount');
        const r = await submitMine((lib, params, key, acct, fee) => lib.signSwap(params, key, {
          nonce: Number(acct.pendingNonce),
          tokenId: lib.fromHex(tokenId),
          side,
          amount,
          minOut: (out * 99n) / 100n,
          fee,
        }));
        watch(r.txid, 'Swap mined, out ' + (side === 0 ? formatTokenAmount(out, token ? token.decimals : 0) : withCommas((Number(out) / 1e8).toFixed(4))));
        return;
      }
      const wallet = await unlock();
      const r = await api('/api/swap', {
        ...signer(wallet),
        tokenId,
        side,
        amount: amountText,
      });
      const shown = side === 0 ? formatTokenAmount(r.out, token ? token.decimals : 0) : withCommas((Number(r.out) / 1e8).toFixed(4));
      watch(r.txid, 'Swap mined, out ' + shown);
    }, async () => {
      const side = Number(el('side').value);
      const amountText = plainNumber(el('swapAmount').value);
      const token = selectedToken();
      const pool = selectedPool();
      const amount = side === 0 ? parseLmeow(amountText) : parseTokenAmount(amountText, token ? token.decimals : 0);
      if (!pool) throw new Error('this token has no pool yet');
      if (amount <= 0n) throw new Error(side === 0 ? 'enter a LMEOW amount' : 'enter a token amount');
      const out = side === 0 ? quoteOut(amount, BigInt(pool.lmeow), BigInt(pool.token)) : quoteOut(amount, BigInt(pool.token), BigInt(pool.lmeow));
      await confirmTx('Confirm swap', [
        ['Pay', withCommas(amountText) + ' ' + (side === 0 ? 'LMEOW' : (token ? token.ticker : 'token'))],
        ['Receive', side === 0 ? formatTokenAmount(out, token ? token.decimals : 0) + ' ' + (token ? token.ticker : '') : pawsToInput(out) + ' LMEOW'],
        ['Network fee', coins(networkFee('swap'))],
        ['Wallet', current().address || ''],
      ]);
    }));
  };
}

syncWalletPick();
saveWallets();
for (const link of document.querySelectorAll('[data-tab-link]')) {
  link.addEventListener('click', () => saveWallets());
}
checkSessions().then(async () => {
  if (!usingMine() && current().address && !current().session) {
    try { await unlock(); } catch { /* refresh still shows the selected wallet */ }
  }
  if (usingMine()) await restoreMineSession();
  await refresh();
  const wallet = current();
  if (wallet.mine) say(wallet.address ? (mineKey ? 'My wallet is unlocked.' : 'My wallet is selected. Unlock it with the password to sign.') : 'Create My wallet on the Wallet page first.');
  else if (wallet.session) say('Connected ' + testName(state.active) + '.');
  else if (wallet.address) say(testName(state.active) + ' could not be opened. Create a new test wallet.', true);
  else say('Connect wallet to launch, swap, or add liquidity.');
  if (wallet.mnemonic) showWords();
}).catch((e) => say(e.message, true));
setInterval(() => {
  const work = usingMine() ? Promise.resolve() : checkSessions();
  work.then(() => refresh()).catch(() => {});
}, 4000);
for (const ev of ['click', 'keydown', 'mousemove']) {
  document.addEventListener(ev, () => touchMineSession(), { passive: true });
}
bindImagePick('tokenImage', 'Choose an image');
bindImagePick('tokenBanner', 'Choose a banner');

window.addEventListener('lmeow-wallet-changed', () => {
  state.active = 'mine';
  saveWallets();
  restoreMineSession().then(() => refresh()).catch(() => {});
});
