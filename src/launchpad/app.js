const path = location.pathname;
const tab = path === '/lp' ? 'lp' : path === '/swap' || path === '/dex' ? 'swap' : path === '/bridge' ? 'bridge' : path === '/faucet' ? 'faucet' : path === '/wallet' ? 'wallet' : path.startsWith('/explorer') ? 'explorer' : 'launch';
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
  let active = !savedActive
    ? 'ext'
    : savedActive === 'ext' || savedActive === 'mine' || /^mine:\d+$/.test(savedActive)
      ? (savedActive === 'mine' ? 'mine:0' : savedActive)
      : Number(savedActive);
  if (typeof active === 'number' && (!Number.isInteger(active) || active < 0 || active >= SLOT_COUNT)) active = 0;
  const savedAddress = store.get('lmeow-active-address');
  if (typeof active === 'number' && savedAddress) {
    const match = slots.findIndex((wallet) => wallet.address === savedAddress);
    if (match >= 0) active = match;
  }
  if (typeof active === 'number' && !slots[active].address) {
    const first = slots.findIndex((w) => w.address);
    if (first >= 0) active = first;
    else if (!savedActive) active = 'ext';
  }
  return { slots, active };
}

const loaded = loadWallets();
const state = { slots: loaded.slots, active: loaded.active };
let testToolsOpen = false;
let extAddress = '';

function usingExt() {
  return state.active === 'ext';
}

function hasExtProvider() {
  return Boolean(window.lmeow && window.lmeow.isLmeow);
}

async function connectExt() {
  if (!hasExtProvider()) throw new Error('Install the LMEOW Wallet from the Wallet tab, reload this page, then connect.');
  const accounts = await window.lmeow.request({ method: 'lmeow_requestAccounts' });
  extAddress = Array.isArray(accounts) && accounts[0] ? String(accounts[0]) : '';
  if (!extAddress) throw new Error('The LMEOW wallet did not share an address.');
  return extAddress;
}

function renderConnectExt() {
  const btn = el('connectExtBtn');
  const hint = el('connectExtHint');
  if (btn) {
    btn.textContent = usingExt() && extAddress ? 'LMEOW Wallet connected' : 'Connect LMEOW Wallet';
  }
  if (!hint) return;
  if (usingExt() && extAddress) hint.textContent = extAddress;
  else if (hasExtProvider()) hint.textContent = 'Approve the connection in the LMEOW Wallet window.';
  else hint.innerHTML = 'Create a wallet on the <a href="/wallet">Wallet</a> tab, or install the Chrome extension. On Android, open this site in the wallet dApp browser.';
}

async function submitExt(kind, fields) {
  await connectExt();
  return window.lmeow.request({ method: 'lmeow_signAndSend', params: { kind, fields } });
}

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
  if (usingExt()) {
    return { session: '', address: extAddress, mnemonic: '', mine: false, ext: true };
  }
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
  if (!state.slots.some((wallet) => wallet.address)) return;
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
    const name = wallet.ext ? 'LMEOW Wallet' : wallet.mine ? mineName(Math.max(0, mineIndex())) : shortAddr(wallet.address);
    const locked = wallet.mine && !mineKey ? ' · locked' : '';
    label.textContent = (bal ? name + ' · ' + bal.replace(' LMEOW', '') : name) + locked;
    button.title = wallet.address;
  } else {
    label.textContent = 'Connect wallet';
    button.title = wallet.ext ? 'Connect LMEOW Wallet' : wallet.mine ? 'Create MyWallet' : 'Connect wallet';
  }
  if (typeof paintBridge === 'function') paintBridge();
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

function tokenImageCid(token) {
  try {
    const meta = JSON.parse(String(token && token.metadata || ''));
    const match = /^ipfs:\/\/(b[a-z2-7]{50,120})$/i.exec(String(meta && meta.image || '').trim());
    return match ? match[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

function tokenIconHtml(token) {
  const ticker = String(token && token.ticker || '?');
  const id = String(token && token.id || ticker);
  const letters = esc(ticker.slice(0, 2).toUpperCase());
  const hue = tokenHue(id);
  const placeholder = `<span class="token-icon placeholder" style="background:linear-gradient(135deg, hsl(${hue} 78% 58%), hsl(${(hue + 40) % 360} 70% 40%))" aria-hidden="true">${letters}</span>`;
  const cid = tokenImageCid(token);
  if (!cid) return `<span class="token-icon-slot">${placeholder}</span>`;
  return `<span class="token-icon-slot">${placeholder}<img class="token-icon" src="/ipfs/${esc(cid)}" alt="" width="32" height="32"></span>`;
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
  const extRow = { value: 'ext', name: 'LMEOW Wallet', meta: extAddress ? shortAddr(extAddress) : (hasExtProvider() ? 'connect wallet' : 'open wallet'), icon: 'LW', seed: extAddress || 'ext' };
  renderConnectExt();
  pick.innerHTML = `<option value="ext">LMEOW Wallet — ${extRow.meta}</option>`
    + mineRows.map((row) => `<option value="${row.value}">${row.name} — ${row.meta}</option>`).join('')
    + state.slots.map((wallet, i) =>
      `<option value="${i}">${testName(i)} — ${wallet.address ? shortAddr(wallet.address) : 'empty'}</option>`
    ).join('');
  pick.value = String(state.active);
  if (el('testWalletToggle')) el('testWalletToggle').hidden = usingMine() || usingExt();
  if (el('testWalletTools')) el('testWalletTools').hidden = usingMine() || usingExt() || !testToolsOpen;
  if (el('mineWalletTools')) el('mineWalletTools').hidden = !usingMine();
  if (el('showWords')) el('showWords').hidden = usingMine() || usingExt() || !testToolsOpen;
  const currentName = usingExt() ? 'LMEOW Wallet' : usingMine() ? mineName(Math.max(0, mineIndex())) : testName(Number(state.active) || 0);
  const currentMeta = current().address ? shortAddr(current().address) : (usingExt() ? extRow.meta : usingMine() ? 'not created' : 'empty');
  if (el('walletSelectName')) el('walletSelectName').textContent = currentName;
  if (el('walletSelectMeta')) el('walletSelectMeta').textContent = currentMeta;
  paintTokenIcon(el('walletSelectIcon'), usingExt() ? 'LW' : usingMine() ? String(Math.max(0, mineIndex()) + 1).padStart(2, '0') : String(Number(state.active) + 1), current().address || currentName);
  const walletMenu = el('walletSelectMenu');
  if (walletMenu) {
    const rows = [extRow].concat(mineRows).concat(state.slots.map((wallet, i) => ({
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
const IMAGE_SPECS = {
  tokenImage: { kind: 'image', width: 512, height: 512, note: 'Square 512×512. PNG, JPG, WEBP, or GIF. Up to 2 MB.' },
  tokenBanner: { kind: 'banner', width: 1500, height: 500, note: 'Wide 1500×500. PNG, JPG, WEBP, or GIF. Up to 2 MB.' },
};
const cropState = {
  kind: '',
  emptyHint: '',
  sourceType: '',
  bitmap: null,
  scale: 1,
  minScale: 1,
  x: 0,
  y: 0,
  drag: null,
  resolve: null,
};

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
      if (note) note.textContent = IMAGE_SPECS[kind].note;
    };
  }
  file.onchange = () => {
    const chosen = file.files && file.files[0];
    file.value = '';
    if (!chosen) return;
    imageUploads[kind] = cropThenUpload(kind, emptyHint, chosen);
  };
}

function cropView() {
  const stage = el('cropStage');
  const canvas = el('cropCanvas');
  const width = Math.max(1, Math.round(stage.clientWidth));
  const height = Math.max(1, Math.round(stage.clientHeight));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  return { canvas, width, height };
}

function clampCrop() {
  const view = cropView();
  const bitmap = cropState.bitmap;
  if (!bitmap) return;
  const drawW = bitmap.width * cropState.scale;
  const drawH = bitmap.height * cropState.scale;
  cropState.x = Math.min(0, Math.max(view.width - drawW, cropState.x));
  cropState.y = Math.min(0, Math.max(view.height - drawH, cropState.y));
}

function drawCrop() {
  const bitmap = cropState.bitmap;
  if (!bitmap) return;
  clampCrop();
  const view = cropView();
  const ctx = view.canvas.getContext('2d');
  ctx.fillStyle = '#070612';
  ctx.fillRect(0, 0, view.width, view.height);
  ctx.drawImage(bitmap, cropState.x, cropState.y, bitmap.width * cropState.scale, bitmap.height * cropState.scale);
}

function fitCrop() {
  const bitmap = cropState.bitmap;
  if (!bitmap) return;
  const view = cropView();
  cropState.minScale = Math.max(view.width / bitmap.width, view.height / bitmap.height);
  const zoom = Number(el('cropZoom').value) || 1;
  cropState.scale = cropState.minScale * zoom;
  cropState.x = (view.width - bitmap.width * cropState.scale) / 2;
  cropState.y = (view.height - bitmap.height * cropState.scale) / 2;
  drawCrop();
}

function closeCrop(result) {
  const modal = el('cropModal');
  if (modal) modal.hidden = true;
  if (cropState.bitmap) cropState.bitmap.close();
  cropState.bitmap = null;
  cropState.drag = null;
  const resolve = cropState.resolve;
  cropState.resolve = null;
  if (resolve) resolve(result);
}

async function openCrop(kind, file) {
  const spec = IMAGE_SPECS[kind];
  const modal = el('cropModal');
  const stage = el('cropStage');
  const title = el('cropTitle');
  const hint = el('cropHint');
  if (!modal || !stage) throw new Error('crop picker is missing');
  if (cropState.bitmap) cropState.bitmap.close();
  cropState.kind = kind;
  cropState.sourceType = file.type || '';
  cropState.bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  stage.classList.toggle('banner', kind === 'tokenBanner');
  stage.classList.toggle('square', kind !== 'tokenBanner');
  if (title) title.textContent = kind === 'tokenBanner' ? 'Crop banner' : 'Crop token image';
  if (hint) hint.textContent = `Drag to move. Zoom to fill the ${spec.width}×${spec.height} frame.`;
  el('cropZoom').value = '1';
  modal.hidden = false;
  await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  fitCrop();
  return new Promise((resolve) => {
    cropState.resolve = resolve;
  });
}

function canvasBlob(canvas, type) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (!blob) reject(new Error('could not crop the image'));
      else resolve(blob);
    }, type, 0.92);
  });
}

async function croppedBlob(kind, sourceType) {
  const spec = IMAGE_SPECS[kind];
  const bitmap = cropState.bitmap;
  const view = cropView();
  const canvas = document.createElement('canvas');
  canvas.width = spec.width;
  canvas.height = spec.height;
  const ctx = canvas.getContext('2d');
  const sx = -cropState.x / cropState.scale;
  const sy = -cropState.y / cropState.scale;
  const sw = view.width / cropState.scale;
  const sh = view.height / cropState.scale;
  ctx.fillStyle = '#070612';
  ctx.fillRect(0, 0, spec.width, spec.height);
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, spec.width, spec.height);
  const preferJpeg = sourceType === 'image/jpeg';
  let blob = await canvasBlob(canvas, preferJpeg ? 'image/jpeg' : 'image/png');
  if (blob.size > 2 * 1024 * 1024) blob = await canvasBlob(canvas, 'image/jpeg');
  if (blob.size > 2 * 1024 * 1024) throw new Error('image must be 2 MB or smaller');
  return blob;
}

async function cropThenUpload(kind, emptyHint, chosen) {
  const hidden = el(kind);
  const note = el(kind + 'Note');
  try {
    const cropped = await openCrop(kind, chosen);
    if (!cropped) {
      if (note && !hidden.value) note.textContent = IMAGE_SPECS[kind].note;
      return;
    }
    const local = URL.createObjectURL(cropped);
    setPickPreview(kind, local, emptyHint);
    if (note) note.textContent = 'Saving image…';
    const res = await fetch('/api/ipfs?kind=' + IMAGE_SPECS[kind].kind, {
      method: 'POST',
      headers: { 'content-type': cropped.type || 'application/octet-stream' },
      body: cropped,
    });
    const data = await res.json();
    if (!res.ok || data.error) throw new Error(data.error || 'could not save the image');
    hidden.value = data.uri;
    setPickPreview(kind, '/ipfs/' + data.cid, emptyHint);
    if (note) note.textContent = 'Image ready.';
    URL.revokeObjectURL(local);
  } catch (err) {
    hidden.value = '';
    setPickPreview(kind, '', emptyHint);
    if (note) note.textContent = err.message;
    say(err.message, true);
    throw err;
  }
}

function bindCropModal() {
  const modal = el('cropModal');
  const stage = el('cropStage');
  const zoom = el('cropZoom');
  if (!modal || !stage || !zoom) return;
  el('cropCancel').onclick = () => closeCrop(null);
  el('cropOk').onclick = async () => {
    try {
      const blob = await croppedBlob(cropState.kind, cropState.sourceType);
      closeCrop(blob);
    } catch (err) {
      say(err.message, true);
    }
  };
  zoom.oninput = () => {
    const bitmap = cropState.bitmap;
    if (!bitmap) return;
    const view = cropView();
    const cx = view.width / 2;
    const cy = view.height / 2;
    const imgX = (cx - cropState.x) / cropState.scale;
    const imgY = (cy - cropState.y) / cropState.scale;
    cropState.scale = cropState.minScale * (Number(zoom.value) || 1);
    cropState.x = cx - imgX * cropState.scale;
    cropState.y = cy - imgY * cropState.scale;
    drawCrop();
  };
  stage.onpointerdown = (ev) => {
    if (!cropState.bitmap) return;
    stage.setPointerCapture(ev.pointerId);
    stage.classList.add('dragging');
    cropState.drag = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, ox: cropState.x, oy: cropState.y };
  };
  stage.onpointermove = (ev) => {
    if (!cropState.drag || cropState.drag.id !== ev.pointerId) return;
    cropState.x = cropState.drag.ox + (ev.clientX - cropState.drag.x);
    cropState.y = cropState.drag.oy + (ev.clientY - cropState.drag.y);
    drawCrop();
  };
  const endDrag = (ev) => {
    if (!cropState.drag || cropState.drag.id !== ev.pointerId) return;
    cropState.drag = null;
    stage.classList.remove('dragging');
  };
  stage.onpointerup = endDrag;
  stage.onpointercancel = endDrag;
  modal.addEventListener('click', (ev) => {
    if (ev.target === modal) closeCrop(null);
  });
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

function rawTokenSupply(whole, decimals, mintable = false) {
  const d = Number(decimals);
  if (d !== TOKEN_DECIMALS) throw new Error('tokens use 6 decimals');
  if (!/^\d+$/.test(String(whole))) throw new Error('starting supply must be a whole number');
  const raw = BigInt(whole) * 10n ** BigInt(d);
  if (!mintable && raw <= 0n) throw new Error('starting supply must be above zero');
  if (raw > 18446744073709551615n) throw new Error('that supply is too large for these decimals');
  return raw;
}

function randomOpId() {
  const bytes = new Uint8Array(64);
  crypto.getRandomValues(bytes);
  return bytes;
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
  refreshBridgeNote().catch(() => {});
  const poolById = Object.fromEntries(market.pools.map((p) => [p.tokenId, p]));
  if (el('tokenRows')) {
    const rows = market.tokens.map((t) => {
      const p = poolById[t.id];
      const href = '/explorer/token/' + encodeURIComponent(t.id);
      return `<tr class="token-row" data-open-token="${esc(t.id)}"><td><a class="token-list-id" href="${href}">${tokenIconHtml(t)}<span>${esc(t.ticker)}</span></a></td><td><a href="${href}">${esc(t.name)}</a></td><td>${copyCaButton(t.id)}</td><td>${esc(formatTokenAmount(t.supply, t.decimals))}</td><td>${p ? coins(p.lmeow) : '—'}</td><td>${p ? formatTokenAmount(p.token, t.decimals) : '—'}</td></tr>`;
    }).join('');
    el('tokenRows').innerHTML = rows || '<tr><td colspan="6">No tokens yet.</td></tr>';
  }
  const options = market.tokens.map((t) => `<option value="${esc(t.id)}">${esc(t.ticker)}</option>`).join('');
  if (el('mintToken')) {
    const keepMint = el('mintToken').value;
    const mintable = market.tokens.filter((t) => t.mintable).map((t) => `<option value="${esc(t.id)}">${esc(t.ticker)}</option>`).join('');
    el('mintToken').innerHTML = mintable || '<option value="">No mintable token yet</option>';
    if ([...el('mintToken').options].some((o) => o.value === keepMint)) el('mintToken').value = keepMint;
  }
  if (el('airdropAsset')) {
    const keepAir = el('airdropAsset').value;
    el('airdropAsset').innerHTML = '<option value="lmeow">LMEOW</option>' + options;
    if ([...el('airdropAsset').options].some((o) => o.value === keepAir)) el('airdropAsset').value = keepAir;
  }
  if (el('claimToken')) {
    const keepClaim = el('claimToken').value;
    el('claimToken').innerHTML = options || '<option value="">No token yet</option>';
    if ([...el('claimToken').options].some((o) => o.value === keepClaim)) el('claimToken').value = keepClaim;
  }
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
    return;
  }
  if (!wallet.session) return;
  const live = await api('/api/reopen', { session: wallet.session });
  wallet.session = live.session;
  wallet.address = live.address;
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
if (el('connectExtBtn')) {
  el('connectExtBtn').onclick = (event) => {
    event.stopPropagation();
    chooseWallet('ext');
  };
}
window.addEventListener('lmeow#initialized', () => {
  renderWalletPick();
  if (usingExt() && hasExtProvider() && !extAddress) {
    window.lmeow.request({ method: 'lmeow_accounts' }).then((accounts) => {
      extAddress = Array.isArray(accounts) && accounts[0] ? String(accounts[0]) : '';
      return refresh();
    }).catch(() => {});
  }
});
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
  if (next === 'ext') {
    state.active = 'ext';
    saveWallets();
    showWalletHome();
    try {
      await connectExt();
      await refresh();
      say('Connected LMEOW Wallet.');
    } catch (e) {
      await refresh();
      say(e.message, true);
    }
    return;
  }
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
    if (usingExt()) {
      const r = asset.id === 'lmeow'
        ? await submitExt('send', { to, amount: amountText })
        : await submitExt('tokenSend', { to, tokenId: asset.id, amount: amountText, decimals: asset.decimals });
      watch(r.txid, 'Sent ' + asset.ticker + ' in ' + r.txid);
      return;
    }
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
    const mintable = Boolean(el('mintable') && el('mintable').checked);
    const rawSupply = rawTokenSupply(supply, decimals, mintable);
    await imageUploads.tokenImage;
    await imageUploads.tokenBanner;
    const metadata = packTokenMetadata();
    if (usingExt()) {
      const r = await submitExt('launch', { ticker, name, decimals, supply, metadata, mintable });
      watch(r.txid, 'Launched ' + String(ticker).toUpperCase() + ' in ' + r.txid);
      return;
    }
    if (usingMine()) {
      const r = await submitMine((lib, params, key, acct, fee) => {
        const fields = {
          nonce: Number(acct.pendingNonce),
          ticker: lib.utf8(String(ticker).toUpperCase()),
          name: lib.utf8(name),
          decimals,
          supply: rawSupply,
          fee,
          metadata: lib.utf8(metadata),
        };
        return mintable ? lib.signMintableTokenCreate(params, key, fields) : lib.signTokenCreate(params, key, fields);
      });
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
      mintable,
    });
    watch(r.txid, 'Launched ' + r.ticker + ' in ' + r.txid);
  }, async () => {
    const ticker = el('ticker').value;
    const name = el('name').value;
    const mintable = Boolean(el('mintable') && el('mintable').checked);
    rawTokenSupply(el('supply').value, TOKEN_DECIMALS, mintable);
    await imageUploads.tokenImage;
    await imageUploads.tokenBanner;
    packTokenMetadata();
    await confirmTx('Confirm launch', [
      ['Token', String(ticker).toUpperCase() + ' · ' + name],
      ['Supply', withCommas(el('supply').value)],
      ['Decimals', String(TOKEN_DECIMALS)],
      ['Type', mintable ? 'Mintable. Supply can change later' : 'Fixed supply'],
      ['Split', mintable ? 'Whole starting supply to the issuer' : '95% issuer, 4% holder rewards, 1% treasury'],
      ['After launch', mintable ? 'Name, image, banner and website stay fixed' : 'Name, supply, image, banner and website stay fixed'],
      ['Network fee', coins(networkFee('launch'))],
      ['Wallet', current().address || ''],
    ]);
  }));
}

if (el('mintable')) {
  el('mintable').onchange = () => {
    const on = el('mintable').checked;
    if (el('supplyZero')) el('supplyZero').hidden = !on;
    if (!on && el('supply').value === '0') el('supply').value = '1000000';
    if (el('launchNote')) {
      el('launchNote').textContent = on
        ? 'After launch, the name, image, banner and website cannot be changed. Supply can change by mint or burn.'
        : 'After launch, the name, supply, image, banner and website cannot be changed.';
    }
  };
}

async function mintOrBurn(kind) {
  const tokenId = el('mintToken').value;
  const token = market.tokens.find((item) => item.id === tokenId);
  if (!token || !token.mintable) throw new Error('choose a mintable token');
  const amount = el('mintAmount').value;
  const raw = parseTokenAmount(amount, token.decimals);
  if (raw <= 0n) throw new Error('enter a token amount');
  const to = kind === 'mint' ? (el('mintTo').value.trim() || current().address) : current().address;
  if (usingExt()) {
    const r = await submitExt(kind, kind === 'mint'
      ? { tokenId, to, amount: raw.toString() }
      : { tokenId, amount: raw.toString() });
    watch(r.txid, (kind === 'mint' ? 'Minted ' : 'Burned ') + token.ticker + ' in ' + r.txid);
    return;
  }
  if (usingMine()) {
    const r = await submitMine((lib, params, key, acct, fee) => {
      if (kind === 'mint') {
        return lib.signTokenMint(params, key, {
          nonce: Number(acct.pendingNonce),
          to: lib.decodeAddress(params, to),
          tokenId: lib.fromHex(tokenId),
          amount: raw,
          mintId: randomOpId(),
          fee,
        });
      }
      return lib.signTokenBurn(params, key, {
        nonce: Number(acct.pendingNonce),
        tokenId: lib.fromHex(tokenId),
        amount: raw,
        burnId: randomOpId(),
        fee,
      });
    });
    watch(r.txid, (kind === 'mint' ? 'Minted ' : 'Burned ') + token.ticker + ' in ' + r.txid);
    return;
  }
  const wallet = await unlock();
  const r = await api(kind === 'mint' ? '/api/mint' : '/api/burn', {
    ...signer(wallet),
    tokenId,
    amount,
    ...(kind === 'mint' ? { to } : {}),
  });
  watch(r.txid, (kind === 'mint' ? 'Minted ' : 'Burned ') + token.ticker + ' in ' + r.txid);
}

if (el('mintBtn')) {
  el('mintBtn').onclick = () => enqueue(() => withButton('mintBtn', 'Minting…', () => mintOrBurn('mint'), async () => {
    const token = market.tokens.find((item) => item.id === el('mintToken').value);
    await confirmTx('Confirm mint', [
      ['Token', token ? token.ticker : ''],
      ['Amount', el('mintAmount').value],
      ['To', el('mintTo').value.trim() || current().address || ''],
      ['Network fee', coins(networkFee('send'))],
      ['Wallet', current().address || ''],
    ]);
  }));
}

if (el('burnBtn')) {
  el('burnBtn').onclick = () => enqueue(() => withButton('burnBtn', 'Burning…', () => mintOrBurn('burn'), async () => {
    const token = market.tokens.find((item) => item.id === el('mintToken').value);
    await confirmTx('Confirm burn', [
      ['Token', token ? token.ticker : ''],
      ['Amount', el('mintAmount').value],
      ['Network fee', coins(networkFee('send'))],
      ['Wallet', current().address || ''],
    ]);
  }));
}

function airdropOutputs(lib, params) {
  const asset = el('airdropAsset').value;
  const token = market.tokens.find((item) => item.id === asset);
  const lines = el('airdropLines').value.split(/\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) throw new Error('enter at least two recipients');
  return lines.map((line) => {
    const parts = line.split(/\s+/);
    if (parts.length !== 2) throw new Error('each airdrop line needs an address and an amount');
    return {
      to: lib.decodeAddress(params, parts[0]),
      amount: asset === 'lmeow' ? parseLmeow(parts[1]) : parseTokenAmount(parts[1], token ? token.decimals : 6),
    };
  });
}

async function sendAirdrop() {
  const asset = el('airdropAsset').value;
  const lines = el('airdropLines').value;
  if (usingExt()) {
    const lib = await mineLib();
    const params = lib.getParams(chainNetwork);
    const outputs = airdropOutputs(lib, params).map((row) => ({ to: lib.encodeAddress(params, row.to), amount: row.amount.toString() }));
    const r = await submitExt('airdrop', { asset, outputs });
    watch(r.txid, 'Airdrop sent in ' + r.txid);
    return;
  }
  if (usingMine()) {
    const r = await submitMine((lib, params, key, acct, fee) => {
      const outputs = airdropOutputs(lib, params);
      const fields = { nonce: Number(acct.pendingNonce), outputs, fee };
      return asset === 'lmeow' ? lib.signLmeowMultiSend(params, key, fields) : lib.signTokenMultiSend(params, key, { ...fields, tokenId: lib.fromHex(asset) });
    });
    watch(r.txid, 'Airdrop sent in ' + r.txid);
    return;
  }
  const wallet = await unlock();
  const r = await api('/api/airdrop', { ...signer(wallet), asset, lines });
  watch(r.txid, 'Airdrop sent in ' + r.txid);
}

let solanaOwnerText = '';

function solanaProvider() {
  const provider = window.phantom?.solana || window.solana;
  if (!provider || typeof provider.signMessage !== 'function') {
    throw new Error('Connect a Solana wallet that can sign, such as Phantom.');
  }
  return provider;
}

function showSolanaWallet() {
  const text = solanaOwnerText ? 'Solana wallet ' + solanaOwnerText : 'No Solana wallet connected.';
  if (el('solWalletNote')) el('solWalletNote').textContent = text;
  if (typeof paintBridge === 'function') paintBridge();
}

async function connectSolanaWallet() {
  const provider = solanaProvider();
  const connected = await provider.connect();
  const key = connected?.publicKey || provider.publicKey;
  if (!key) throw new Error('The Solana wallet did not share an address.');
  solanaOwnerText = key.toString();
  showSolanaWallet();
  say('Connected Solana wallet ' + solanaOwnerText + '.');
}

async function signSolanaMessage(message) {
  const lib = await mineLib();
  const provider = solanaProvider();
  if (!provider.publicKey) await connectSolanaWallet();
  const ownerText = provider.publicKey.toString();
  solanaOwnerText = ownerText;
  showSolanaWallet();
  const signed = await provider.signMessage(message, 'utf8');
  const signature = signed?.signature || signed;
  if (!signature || signature.length !== 64) throw new Error('The Solana wallet did not return a signature.');
  const solanaOwner = lib.decodeSolanaOwner(ownerText);
  if (!lib.verifySolanaClaim(solanaOwner, message, signature)) throw new Error('The Solana signature did not match this wallet.');
  return { solanaOwner, solanaSignature: signature };
}

async function signBindInBrowser(payoutAddress) {
  const lib = await mineLib();
  const params = lib.getParams(chainNetwork);
  const provider = solanaProvider();
  if (!provider.publicKey) await connectSolanaWallet();
  const solanaOwner = lib.decodeSolanaOwner(provider.publicKey.toString());
  const payout = lib.decodeAddress(params, payoutAddress);
  const message = lib.rewardBindMessage(params, payout, solanaOwner);
  return signSolanaMessage(message);
}

async function signClaimInBrowser(tokenId, payoutAddress) {
  const lib = await mineLib();
  const params = lib.getParams(chainNetwork);
  const rewards = await api('/api/rewards?token=' + encodeURIComponent(tokenId));
  if (rewards.openHeight === null || rewards.openHeight === undefined) throw new Error('the oracle has not published the Legendary snapshot yet');
  const provider = solanaProvider();
  if (!provider.publicKey) await connectSolanaWallet();
  const solanaOwner = lib.decodeSolanaOwner(provider.publicKey.toString());
  const ownerText = lib.encodeSolanaOwner(solanaOwner);
  const row = (rewards.holders || []).find((item) => item.owner === ownerText);
  if (!row) throw new Error('this Solana wallet was not in the Legendary holder snapshot');
  if (row.claimed) throw new Error('this Solana wallet already claimed that reward');
  if (!row.lmeow) throw new Error('bind this Solana wallet to a LMEOW address first');
  if (row.lmeow !== payoutAddress) throw new Error('this reward pays the LMEOW address bound to that Solana wallet');
  const amount = BigInt(String(row.amount));
  if (amount <= 0n) throw new Error('this snapshot share rounds to zero');
  const payout = lib.decodeAddress(params, payoutAddress);
  const message = lib.rewardClaimMessage(params, lib.fromHex(tokenId), payout, amount, solanaOwner);
  const signed = await signSolanaMessage(message);
  return { amount, solanaOwner: signed.solanaOwner, solanaSignature: signed.solanaSignature };
}

async function bindReward() {
  if (usingExt()) {
    const signed = await signBindInBrowser(current().address);
    const lib = await mineLib();
    const r = await submitExt('bind', { solanaOwner: lib.toHex(signed.solanaOwner), solanaSignature: lib.toHex(signed.solanaSignature) });
    watch(r.txid, 'Bound Solana holder to ' + current().address + ' in ' + r.txid);
    return;
  }
  if (usingMine()) {
    const signed = await signBindInBrowser(current().address);
    const r = await submitMine((lib, params, key, acct, fee) => lib.signTokenRewardBind(params, key, {
      nonce: Number(acct.pendingNonce),
      fee,
      solanaOwner: signed.solanaOwner,
      solanaSignature: signed.solanaSignature,
    }));
    watch(r.txid, 'Bound Solana holder to ' + current().address + ' in ' + r.txid);
    return;
  }
  const wallet = await unlock();
  const signed = await signBindInBrowser(wallet.address);
  const lib = await mineLib();
  const r = await api('/api/bind', {
    ...signer(wallet),
    solanaOwner: lib.toHex(signed.solanaOwner),
    solanaSignature: lib.toHex(signed.solanaSignature),
  });
  watch(r.txid, 'Bound Solana holder to ' + wallet.address + ' in ' + r.txid);
}

async function claimReward() {
  const tokenId = el('claimToken').value;
  if (!tokenId) throw new Error('choose a token');
  if (usingExt()) {
    const signed = await signClaimInBrowser(tokenId, current().address);
    const lib = await mineLib();
    const r = await submitExt('claim', {
      tokenId,
      amount: signed.amount.toString(),
      solanaOwner: lib.toHex(signed.solanaOwner),
      solanaSignature: lib.toHex(signed.solanaSignature),
    });
    watch(r.txid, 'Reward claimed in ' + r.txid);
    return;
  }
  if (usingMine()) {
    const signed = await signClaimInBrowser(tokenId, current().address);
    const r = await submitMine((lib, params, key, acct, fee) => lib.signTokenRewardClaim(params, key, {
      nonce: Number(acct.pendingNonce),
      tokenId: lib.fromHex(tokenId),
      amount: signed.amount,
      fee,
      solanaOwner: signed.solanaOwner,
      solanaSignature: signed.solanaSignature,
    }));
    watch(r.txid, 'Reward claimed in ' + r.txid);
    return;
  }
  const wallet = await unlock();
  const signed = await signClaimInBrowser(tokenId, wallet.address);
  const lib = await mineLib();
  const r = await api('/api/claim', {
    ...signer(wallet),
    tokenId,
    solanaOwner: lib.toHex(signed.solanaOwner),
    solanaSignature: lib.toHex(signed.solanaSignature),
  });
  watch(r.txid, 'Reward claimed in ' + r.txid);
}

if (el('airdropBtn')) {
  el('airdropBtn').onclick = () => enqueue(() => withButton('airdropBtn', 'Sending airdrop…', sendAirdrop, async () => {
    await confirmTx('Confirm airdrop', [
      ['Asset', el('airdropAsset').value === 'lmeow' ? 'LMEOW' : (market.tokens.find((t) => t.id === el('airdropAsset').value) || {}).ticker || ''],
      ['Recipients', String(el('airdropLines').value.split(/\n/).map((line) => line.trim()).filter(Boolean).length)],
      ['Network fee', coins(networkFee('send'))],
      ['Wallet', current().address || ''],
    ]);
  }));
}

if (el('connectSolBtn')) {
  el('connectSolBtn').onclick = () => enqueue(() => withButton('connectSolBtn', 'Connecting…', connectSolanaWallet));
}

if (el('bindBtn')) {
  el('bindBtn').onclick = () => enqueue(() => withButton('bindBtn', 'Binding…', bindReward, async () => {
    await confirmTx('Confirm LMEOW bind', [
      ['LMEOW address', current().address || ''],
      ['Solana wallet', solanaOwnerText || 'Connect the Solana wallet'],
      ['Network fee', coins(networkFee('send'))],
    ]);
  }));
}

if (el('claimBtn')) {
  el('claimBtn').onclick = () => enqueue(() => withButton('claimBtn', 'Claiming…', claimReward, async () => {
    const token = market.tokens.find((item) => item.id === el('claimToken').value);
    await confirmTx('Confirm reward claim', [
      ['Token', token ? token.ticker : ''],
      ['Pays', current().address || ''],
      ['Network fee', coins(networkFee('send'))],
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
    if (usingExt()) {
      const poolRow = (market.pools || []).find((pool) => pool.tokenId === tokenId);
      const lib = await mineLib();
      const pool = poolRow ? { tokenId: lib.fromHex(tokenId), lmeow: BigInt(poolRow.lmeow), token: BigInt(poolRow.token), lpSupply: BigInt(poolRow.lpSupply) } : undefined;
      const quote = lib.quoteAdd(pool, parseLmeow(lmeow), tokenRaw);
      const r = await submitExt('liquidity', { tokenId, lmeow, token: tokenRaw.toString(), minLp: quote.lp.toString() });
      watch(r.txid, 'Pool updated in ' + r.txid);
      return;
    }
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
    if (usingExt()) {
      const r = await submitExt('removeLiquidity', { tokenId, lp });
      watch(r.txid, 'Liquidity removed in ' + r.txid);
      return;
    }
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
async function refreshClaimNote() {
  const note = el('claimNote');
  const tokenId = el('claimToken') && el('claimToken').value;
  if (!note) return;
  if (!tokenId) {
    note.textContent = 'Choose a token to see whether the Legendary snapshot is ready.';
    return;
  }
  try {
    const rewards = await api('/api/rewards?token=' + encodeURIComponent(tokenId));
    if (rewards.openHeight !== null && rewards.openHeight !== undefined) {
      note.textContent = 'Legendary snapshot is ready. Bind the Legendary holder to this LMEOW address, then claim once.';
    } else if (rewards.graduatedHeight) {
      note.textContent = 'This token has graduated. Waiting for the Legendary holder snapshot.';
    } else {
      note.textContent = 'Holder rewards open after the first pool and the Legendary snapshot.';
    }
  } catch {
    note.textContent = 'This token has no holder-reward vault.';
  }
}
if (el('claimToken')) el('claimToken').onchange = () => refreshClaimNote().catch(() => {});

function usdcToken() {
  return (market.tokens || []).find((token) => token.ticker === 'USDC' && token.mintable);
}

let bridgeMoves = [];
let bridgeInbound = true;
let bridgeInfo = null;
let solanaUsdcRaw = 0n;

function shortSol(address) {
  return address ? address.slice(0, 4) + '…' + address.slice(-4) : 'Select wallet';
}

function bridgePayRaw() {
  const token = usdcToken();
  if (bridgeInbound) return solanaUsdcRaw;
  return token ? heldRaw(token.id) : 0n;
}

function paintBridge() {
  if (!el('bridgeSubmit')) return;
  const token = usdcToken();
  const lmeowBal = token ? formatTokenAmount(heldRaw(token.id), token.decimals) : '0';
  const solBal = formatTokenAmount(solanaUsdcRaw, 6);
  const payToken = el('bridgePayToken');
  const recvToken = el('bridgeRecvToken');
  if (payToken) payToken.textContent = bridgeInbound ? 'USDC · Solana' : 'USDC · LMEOW';
  if (recvToken) recvToken.textContent = bridgeInbound ? 'USDC · LMEOW' : 'USDC · Solana';
  if (el('bridgePayBal')) el('bridgePayBal').textContent = bridgeInbound ? solBal : lmeowBal;
  if (el('bridgeRecvBal')) el('bridgeRecvBal').textContent = bridgeInbound ? lmeowBal : solBal;
  const from = el('bridgeFromWallet');
  const to = el('bridgeToWallet');
  if (from) from.textContent = bridgeInbound ? (solanaOwnerText ? shortSol(solanaOwnerText) : 'Select wallet') : (current().address ? shortAddr(current().address) : 'Select wallet');
  if (to) to.textContent = bridgeInbound ? (current().address ? shortAddr(current().address) : 'Select wallet') : (solanaOwnerText ? shortSol(solanaOwnerText) : 'Select wallet');
  if (el('bridgeOut') && el('bridgeAmount')) el('bridgeOut').value = el('bridgeAmount').value || '0';
  const submit = el('bridgeSubmit');
  if (submit && !submit.disabled) {
    if (bridgeInbound && !solanaOwnerText) submit.textContent = 'Connect Solana wallet';
    else if (!bridgeInbound && !current().address) submit.textContent = 'Connect LMEOW wallet';
    else if (bridgeInbound && !current().address) submit.textContent = 'Connect LMEOW wallet';
    else if (!bridgeInbound && !solanaOwnerText) submit.textContent = 'Connect Solana wallet';
    else submit.textContent = 'Bridge USDC';
  }
  if (el('bridgeFaucetBtn')) el('bridgeFaucetBtn').hidden = !(bridgeInfo && bridgeInfo.localUsdc && solanaOwnerText);
}

async function refreshSolanaBalance() {
  if (!solanaOwnerText) {
    solanaUsdcRaw = 0n;
    return;
  }
  try {
    const bal = await api('/api/bridge/balance?owner=' + encodeURIComponent(solanaOwnerText));
    solanaUsdcRaw = BigInt(bal.amount || '0');
  } catch {
    solanaUsdcRaw = 0n;
  }
}

function renderBridgeMoves() {
  const rows = el('bridgeConfirmRows');
  const note = el('bridgeConfirmNote');
  if (!rows) return;
  if (!bridgeMoves.length) {
    rows.innerHTML = '<tr><td colspan="4">No pending bridge moves.</td></tr>';
    if (note) note.textContent = 'No bridge move is waiting.';
    return;
  }
  rows.innerHTML = bridgeMoves.map((row) => `<tr><td>${esc(row.kind)}</td><td class="mono">${esc(row.id)}</td><td>${esc(row.confirmations)} / ${esc(row.needed)}</td><td>${esc(row.status)}</td></tr>`).join('');
  if (note) note.textContent = 'A deposit mints after 32 Solana confirmations. A withdrawal releases after 11 LMEOW confirmations.';
}

async function refreshBridgeNote() {
  const note = el('bridgeNote');
  if (!note) return;
  try {
    const bridge = await api('/api/bridge');
    bridgeInfo = bridge;
    note.textContent = bridge.mintable
      ? 'USDC supply on LMEOW is ' + formatTokenAmount(bridge.supply, 6) + '.'
      : 'USDC is not launched on this chain yet. The bridge mints it after a Solana deposit.';
    if (el('bridgeVaultNote')) {
      el('bridgeVaultNote').textContent = bridge.programId && bridge.vaultAta
        ? 'Deposits go through program ' + bridge.programId + ' into vault account ' + bridge.vaultAta + '. The program records ' + bridge.memo + '.'
        : bridge.vaultOwner
          ? 'Send USDC to vault ' + bridge.vaultOwner + (bridge.vaultAta ? ' account ' + bridge.vaultAta : '') + '. Memo: ' + bridge.memo
          : 'The Solana vault is not configured yet. Deposits wait until that vault exists.';
    }
    const pending = [];
    for (const row of bridge.pendingDeposits || []) {
      pending.push({ kind: 'in', id: row.signature, confirmations: row.confirmations, needed: row.needed, status: row.status });
    }
    for (const row of bridge.pendingWithdrawals || []) {
      pending.push({ kind: 'out', id: row.lmeowTx, confirmations: row.confirmations, needed: row.needed, status: row.status });
    }
    for (const row of bridgeMoves) {
      if (!pending.some((item) => item.id === row.id)) pending.push(row);
    }
    bridgeMoves = pending;
    renderBridgeMoves();
    await refreshSolanaBalance();
    paintBridge();
  } catch {
    const token = usdcToken();
    note.textContent = token
      ? 'USDC is on this chain. Burn it to name the Solana wallet that should receive the withdrawal.'
      : 'USDC is not launched on this chain yet. The bridge mints it after a Solana deposit.';
  }
}

async function trackSolanaDeposit(signature) {
  for (let i = 0; i < 90; i++) {
    const view = await api('/api/bridge/solana-tx?signature=' + encodeURIComponent(signature));
    bridgeMoves = bridgeMoves.filter((row) => row.id !== signature).concat([{
      kind: 'in',
      id: signature,
      confirmations: view.confirmations,
      needed: view.needed,
      status: view.status,
    }]);
    renderBridgeMoves();
    if (view.ready) {
      say('Solana deposit finalized. The bridge mints USDC after that confirmation.');
      return;
    }
    if (view.status === 'failed') throw new Error('the Solana deposit failed');
    await sleep(2000);
  }
  throw new Error('still waiting for Solana to finalize the deposit');
}

async function trackLmeowBurn(txid) {
  for (let i = 0; i < 180; i++) {
    const view = await api('/api/bridge/lmeow-tx/' + txid);
    bridgeMoves = bridgeMoves.filter((row) => row.id !== txid).concat([{
      kind: 'out',
      id: txid,
      confirmations: view.confirmations,
      needed: view.needed,
      status: view.status,
    }]);
    renderBridgeMoves();
    if (view.ready) {
      say('LMEOW burn confirmed. The bridge can release USDC on Solana.');
      return;
    }
    await sleep(2000);
  }
  throw new Error('still waiting for LMEOW confirmations');
}

function signedTransactionText(signed) {
  if (!signed) return '';
  if (typeof signed === 'string') return signed;
  if (typeof signed.transaction === 'string') return signed.transaction;
  if (typeof signed.serialize === 'function') {
    const raw = signed.serialize();
    const bytes = raw instanceof Uint8Array ? raw : Uint8Array.from(raw);
    let text = '';
    for (const byte of bytes) text += String.fromCharCode(byte);
    return btoa(text);
  }
  return '';
}

async function signSolanaTransaction(unsigned) {
  const provider = solanaProvider();
  if (!provider.publicKey) await connectSolanaWallet();
  if (typeof provider.request === 'function') {
    const signed = await provider.request({ method: 'signTransaction', params: { message: unsigned } });
    const text = signedTransactionText(signed);
    if (text && text !== unsigned) return { encoding: typeof signed === 'string' || typeof signed?.transaction === 'string' ? 'base58' : 'base64', transaction: text };
  }
  throw new Error('This Solana wallet cannot sign the deposit.');
}

async function bridgeIn() {
  const token = usdcToken();
  if (!token) throw new Error('USDC is not launched on this chain yet');
  if (!current().address) throw new Error('Connect the LMEOW wallet that should receive the USDC.');
  if (!solanaOwnerText) await connectSolanaWallet();
  const built = await api('/api/bridge/deposit', {
    solanaOwner: solanaOwnerText,
    lmeowAddress: current().address,
    amount: el('bridgeAmount').value,
  });
  const signed = await signSolanaTransaction(built.transaction);
  const sent = await api('/api/bridge/submit', { transaction: signed.transaction, encoding: signed.encoding });
  if (!sent.signature) throw new Error('The Solana wallet did not return a deposit signature.');
  say('Deposit sent. Waiting for Solana confirmations.');
  await trackSolanaDeposit(String(sent.signature));
  await refreshSolanaBalance();
  paintBridge();
}

async function bridgeOut() {
  const token = usdcToken();
  if (!token) throw new Error('USDC is not launched on this chain yet');
  if (!current().address) throw new Error('Connect the LMEOW wallet that holds the USDC.');
  if (!solanaOwnerText) await connectSolanaWallet();
  const lib = await mineLib();
  const owner = lib.decodeSolanaOwner(solanaOwnerText);
  const raw = parseTokenAmount(el('bridgeAmount').value, token.decimals);
  if (raw <= 0n) throw new Error('enter a USDC amount');
  const burnId = new Uint8Array(64);
  burnId.set(owner, 0);
  crypto.getRandomValues(burnId.subarray(32));
  const burnHex = lib.toHex(burnId);
  let txid = '';
  if (usingExt() || hasExtProvider()) {
    const r = await submitExt('burn', { tokenId: token.id, amount: raw.toString(), burnId: burnHex });
    txid = r.txid;
  } else if (usingMine()) {
    const r = await submitMine((lib2, params, key, acct, fee) => lib2.signTokenBurn(params, key, {
      nonce: Number(acct.pendingNonce),
      tokenId: lib2.fromHex(token.id),
      amount: raw,
      burnId,
      fee,
    }));
    txid = r.txid;
  } else {
    const wallet = await unlock();
    const r = await api('/api/burn', {
      ...signer(wallet),
      tokenId: token.id,
      amount: el('bridgeAmount').value,
      burnId: burnHex,
    });
    txid = r.txid;
  }
  say('USDC burned. Waiting for LMEOW confirmations.');
  await trackLmeowBurn(txid);
}

async function connectBridgeSide(side) {
  const solanaSide = side === 'from' ? bridgeInbound : !bridgeInbound;
  if (solanaSide) await connectSolanaWallet();
  else openWalletMenu(true);
  paintBridge();
}

async function runBridge() {
  if (bridgeInbound) {
    if (!solanaOwnerText) {
      await connectSolanaWallet();
      return;
    }
    if (!current().address) {
      openWalletMenu(true);
      say('Connect the LMEOW wallet that should receive the USDC.');
      return;
    }
    await bridgeIn();
    return;
  }
  if (!current().address) {
    openWalletMenu(true);
    say('Connect the LMEOW wallet that holds the USDC.');
    return;
  }
  if (!solanaOwnerText) {
    await connectSolanaWallet();
    return;
  }
  await bridgeOut();
}

if (el('bridgeFromWallet')) el('bridgeFromWallet').onclick = () => enqueue(() => connectBridgeSide('from').catch((e) => say(e.message, true)));
if (el('bridgeToWallet')) el('bridgeToWallet').onclick = () => enqueue(() => connectBridgeSide('to').catch((e) => say(e.message, true)));
if (el('bridgeFlip')) {
  el('bridgeFlip').onclick = () => {
    bridgeInbound = !bridgeInbound;
    paintBridge();
  };
}
if (el('bridgeAmount')) {
  el('bridgeAmount').oninput = () => {
    if (el('bridgeOut')) el('bridgeOut').value = el('bridgeAmount').value || '0';
  };
}
if (el('bridgeMax')) {
  el('bridgeMax').onclick = () => {
    const token = usdcToken();
    const raw = bridgePayRaw();
    if (el('bridgeAmount')) el('bridgeAmount').value = formatTokenAmount(raw, token ? token.decimals : 6);
    if (el('bridgeOut')) el('bridgeOut').value = el('bridgeAmount').value;
  };
}
if (el('bridgeFaucetBtn')) {
  el('bridgeFaucetBtn').onclick = () => enqueue(() => withButton('bridgeFaucetBtn', 'Sending test USDC…', async () => {
    if (!solanaOwnerText) await connectSolanaWallet();
    await api('/api/bridge/faucet', { solanaOwner: solanaOwnerText });
    await refreshSolanaBalance();
    paintBridge();
    say('Test USDC sent to the Solana wallet.');
  }));
}
if (el('bridgeSubmit')) {
  el('bridgeSubmit').onclick = () => enqueue(() => withButton('bridgeSubmit', bridgeInbound ? 'Bridging to LMEOW…' : 'Bridging to Solana…', runBridge, async () => {
    const needsConnect = (bridgeInbound && (!solanaOwnerText || !current().address)) || (!bridgeInbound && (!current().address || !solanaOwnerText));
    if (needsConnect) return;
    await confirmTx(bridgeInbound ? 'Confirm bridge to LMEOW' : 'Confirm bridge to Solana', [
      ['Sell', el('bridgeAmount').value + ' USDC on ' + (bridgeInbound ? 'Solana' : 'LMEOW')],
      ['Buy', el('bridgeAmount').value + ' USDC on ' + (bridgeInbound ? 'LMEOW' : 'Solana')],
      ['Solana wallet', solanaOwnerText || 'Connect the Solana wallet'],
      ['LMEOW wallet', current().address || 'Connect the LMEOW wallet'],
      ['Wait for', bridgeInbound ? '32 Solana confirmations' : '11 LMEOW confirmations'],
    ]);
  }));
}
refreshBridgeNote().catch(() => {});
paintBridge();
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
      say(hasExtProvider() ? 'Connect LMEOW Wallet' : 'Connect wallet');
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
      if (usingExt()) {
        if (!pool) throw new Error('this token has no pool yet');
        if (amount <= 0n) throw new Error(side === 0 ? 'enter a LMEOW amount' : 'enter a whole token amount');
        const r = await submitExt('swap', { tokenId, side, amount: amount.toString(), minOut: ((out * 99n) / 100n).toString() });
        watch(r.txid, 'Swap mined, out ' + (side === 0 ? formatTokenAmount(out, token ? token.decimals : 0) : withCommas((Number(out) / 1e8).toFixed(4))));
        return;
      }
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
  if (!usingMine() && !usingExt() && current().address && !current().session) {
    try { await unlock(); } catch { /* refresh still shows the selected wallet */ }
  }
  if (usingMine()) await restoreMineSession();
  if (hasExtProvider() && (typeof state.active === 'number' || (!current().address && !usingMine()))) {
    state.active = 'ext';
    saveWallets();
  }
  if (usingExt() && hasExtProvider()) {
    try {
      const accounts = await window.lmeow.request({ method: 'lmeow_accounts' });
      extAddress = Array.isArray(accounts) && accounts[0] ? String(accounts[0]) : '';
    } catch { extAddress = ''; }
  }
  await refresh();
  const wallet = current();
  if (wallet.ext) say(wallet.address ? 'Connected LMEOW Wallet.' : 'Connect LMEOW Wallet to use this page.');
  else if (wallet.mine) say(wallet.address ? (mineKey ? 'My wallet is unlocked.' : 'My wallet is selected. Unlock it with the password to sign.') : 'Create My wallet on the Wallet page first.');
  else if (wallet.session) say('Connected ' + testName(state.active) + '.');
  else if (wallet.address) say(testName(state.active) + ' could not be opened. Create a new test wallet.', true);
  else say('Connect wallet to launch, swap, or add liquidity.');
  if (wallet.mnemonic) showWords();
}).catch((e) => say(e.message, true));
setInterval(() => {
  const work = usingMine() || usingExt() ? Promise.resolve() : checkSessions();
  work.then(() => refresh()).catch(() => {});
}, 4000);
for (const ev of ['click', 'keydown', 'mousemove']) {
  document.addEventListener(ev, () => touchMineSession(), { passive: true });
}
bindCropModal();
bindImagePick('tokenImage', 'Choose an image');
bindImagePick('tokenBanner', 'Choose a banner');
document.addEventListener('error', (event) => {
  const img = event.target;
  if (img instanceof HTMLImageElement && img.classList.contains('token-icon')) img.remove();
}, true);

window.addEventListener('lmeow-wallet-changed', () => {
  state.active = 'mine';
  saveWallets();
  restoreMineSession().then(() => refresh()).catch(() => {});
});
