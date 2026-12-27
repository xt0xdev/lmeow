import {
  COIN,
  assertKeySelfCheck,
  checkPassword,
  decodeAddress,
  decryptVault,
  encodeAddress,
  encryptVault,
  getParams,
  isValidMnemonic,
  keyFromMnemonic,
  minFeeForTx,
  newMnemonic,
  normalizePhrase,
  serializeTx,
  signPayment,
  toHex,
  unlockVault,
  utf8,
  validateKeystoreShape,
  wipeKey,
} from '/wallet-crypto.js';

const VAULT_KEY = 'lmeow-web-vault';
const VAULTS_KEY = 'lmeow-web-vaults';
const MINE_INDEX_KEY = 'lmeow-mine-index';
const MAX_MINE = 8;
const AUTOLOCK_KEY = 'lmeow-autolock-ms';
const MINE_SESSION_KEY = 'lmeow-mine-session';
const DEFAULT_AUTOLOCK_MS = 5 * 60 * 1000;
const HIDE_WORDS_MS = 30 * 1000;
const MAX_FAILS = 5;

function autoLockMs() {
  try {
    const raw = Number(localStorage.getItem(AUTOLOCK_KEY) || DEFAULT_AUTOLOCK_MS);
    return Number.isFinite(raw) && raw >= 60_000 ? raw : DEFAULT_AUTOLOCK_MS;
  } catch {
    return DEFAULT_AUTOLOCK_MS;
  }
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

const state = {
  params: null,
  vault: null,
  vaults: [],
  mineIndex: 0,
  adding: false,
  words: '',
  key: null,
  address: '',
  pendingWords: '',
  pendingPassword: '',
  confirmAt: [],
  fails: 0,
  lockUntil: 0,
  idleTimer: 0,
  hideTimer: 0,
};

function el(id) {
  return document.getElementById(id);
}

function say(text, bad = false) {
  const notice = el('notice');
  notice.textContent = text;
  notice.classList.toggle('bad', bad);
  el('log').textContent = text;
  el('log').classList.toggle('bad', bad);
}

function storeGet() {
  try { return localStorage.getItem(VAULT_KEY) || ''; } catch { return ''; }
}

function storeSet(value) {
  localStorage.setItem(VAULT_KEY, value);
}

function storeClear() {
  try { localStorage.removeItem(VAULT_KEY); } catch { /* private mode */ }
}

function mineName(index) {
  return 'MyWallet ' + String(index + 1).padStart(2, '0');
}

function readVaultList() {
  try {
    const listed = JSON.parse(localStorage.getItem(VAULTS_KEY) || 'null');
    if (Array.isArray(listed)) return listed.filter((vault) => vault && vault.address);
  } catch { /* use the older single vault */ }
  const raw = storeGet();
  if (!raw) return [];
  try {
    const vault = validateKeystoreShape(JSON.parse(raw));
    localStorage.setItem(VAULTS_KEY, JSON.stringify([vault]));
    return [vault];
  } catch {
    return [];
  }
}

function writeVaultList(vaults, index) {
  state.vaults = vaults;
  state.mineIndex = Math.max(0, Math.min(index, Math.max(0, vaults.length - 1)));
  state.vault = vaults[state.mineIndex] || null;
  localStorage.setItem(VAULTS_KEY, JSON.stringify(vaults));
  localStorage.setItem(MINE_INDEX_KEY, String(state.mineIndex));
  if (state.vault) storeSet(JSON.stringify(state.vault));
  else storeClear();
  try { localStorage.setItem('lmeow-active', 'mine:' + state.mineIndex); } catch { /* private mode */ }
}

function withCommas(value) {
  const text = String(value ?? '0');
  const [whole, frac] = text.split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return grouped + (frac !== undefined ? '.' + frac : '');
}

function coins(units) {
  const n = BigInt(units);
  const whole = n / COIN;
  const frac = (n % COIN).toString().padStart(8, '0').replace(/0+$/, '');
  return frac ? `${withCommas(whole.toString())}.${frac} LMEOW` : `${withCommas(whole.toString())} LMEOW`;
}

const esc = (value) => String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

function formatTokenAmount(units, decimals) {
  const raw = String(units ?? '0');
  const d = Number(decimals) || 0;
  if (d <= 0) return withCommas(raw);
  const padded = raw.padStart(d + 1, '0');
  const whole = padded.slice(0, -d);
  const frac = padded.slice(-d).replace(/0+$/, '');
  return frac ? withCommas(whole) + '.' + frac : withCommas(whole);
}

function parseCoins(text) {
  const value = String(text || '').trim().replace(/,/g, '');
  if (!/^\d+(\.\d{1,8})?$/.test(value)) throw new Error('amount must be a LMEOW number with up to 8 decimals');
  const [whole, frac = ''] = value.split('.');
  return BigInt(whole) * COIN + BigInt((frac + '00000000').slice(0, 8));
}

function short(address) {
  return address ? `${address.slice(0, 10)}…${address.slice(-6)}` : 'No wallet';
}

async function api(path, body) {
  const res = await fetch(path, body ? {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  } : undefined);
  const data = await res.json();
  if (!res.ok || data.error) throw new Error(data.error || `request failed: ${res.status}`);
  return data;
}

function show(id, on) {
  el(id).hidden = !on;
}

function clearSecrets() {
  if (state.key) wipeKey(state.key);
  state.key = null;
  state.words = '';
  state.pendingWords = '';
  state.pendingPassword = '';
  state.confirmAt = [];
  el('wordList').replaceChildren();
  el('exportList').replaceChildren();
  el('exportList').hidden = true;
  el('hideWords').hidden = true;
  el('confirmWords').replaceChildren();
  for (const id of ['createPassword', 'createPassword2', 'unlockPassword', 'exportPassword', 'restorePassword', 'restorePassword2', 'myRestoreWords']) {
    if (el(id)) el(id).value = '';
  }
}

function render() {
  const locked = Boolean(state.vault) && !state.key;
  const open = Boolean(state.key);
  const creating = Boolean(state.pendingWords);
  const showCreate = (!state.vaults.length || state.adding) && !creating;
  show('mineListPanel', state.vaults.length > 0 && !creating);
  show('createPanel', showCreate);
  show('restorePanel', showCreate);
  show('backupPanel', creating);
  show('unlockPanel', locked && !state.adding);
  show('openPanel', open && !state.adding);
  show('securePanel', Boolean(state.vault) && !creating && !state.adding);
  if (el('cancelAddMine')) el('cancelAddMine').hidden = !state.adding;
  if (el('addMineWallet')) el('addMineWallet').hidden = state.adding || state.vaults.length >= MAX_MINE;
  if (el('mineList')) {
    el('mineList').innerHTML = state.vaults.map((vault, i) =>
      `<button type="button" class="ph-option" data-mine="${i}" aria-selected="${i === state.mineIndex && !state.adding}">
        <span class="ph-select-copy"><strong>${mineName(i)}</strong><small>${esc(short(vault.address))}</small></span>
      </button>`
    ).join('');
  }
  if (!el('walletBtn')) el('walletLabel').textContent = open ? short(state.address) : state.vault ? 'Wallet locked' : 'No wallet';
  el('lockedAddress').textContent = state.vault?.address || 'none';
  el('myAddress').textContent = state.address || 'none';
}

function armIdle() {
  clearTimeout(state.idleTimer);
  if (!state.key) return;
  const session = readMineSession();
  const wait = Math.max(1000, (session && session.expires ? session.expires : Date.now() + autoLockMs()) - Date.now());
  state.idleTimer = setTimeout(() => {
    const live = readMineSession();
    if (live && live.expires > Date.now()) {
      armIdle();
      return;
    }
    lock('Wallet locked after the auto-lock timer.');
  }, wait);
}

function touchSession() {
  if (!state.key || !state.words || !state.address) return;
  writeMineSession(state.address, state.words);
  armIdle();
}

function lock(message) {
  clearSecrets();
  clearMineSession();
  state.address = state.vault?.address || '';
  render();
  window.dispatchEvent(new Event('lmeow-wallet-changed'));
  if (message) say(message);
}

async function restoreSession() {
  const session = readMineSession();
  if (!state.vault || !session || !session.words || session.expires <= Date.now() || session.address !== state.vault.address) {
    if (session && session.expires <= Date.now()) clearMineSession();
    return false;
  }
  state.words = session.words;
  state.key = keyFromMnemonic(session.words, 0);
  state.address = session.address;
  armIdle();
  return true;
}

function loadVault() {
  const vaults = readVaultList().map((vault) => validateKeystoreShape(vault));
  let index = Number(localStorage.getItem(MINE_INDEX_KEY) || '0');
  if (!Number.isInteger(index) || index < 0 || index >= vaults.length) index = 0;
  state.adding = new URLSearchParams(location.search).get('add') === '1' && vaults.length > 0 && vaults.length < MAX_MINE;
  writeVaultList(vaults, index);
  if (state.adding) {
    state.vault = null;
    state.address = '';
  }
}

function saveVault(file) {
  const vaults = state.vaults.slice();
  const existing = vaults.findIndex((vault) => vault.address === file.address);
  if (existing >= 0) vaults[existing] = file;
  else {
    if (vaults.length >= MAX_MINE) throw new Error('This browser already has 8 My wallets.');
    vaults.push(file);
  }
  state.adding = false;
  writeVaultList(vaults, existing >= 0 ? existing : vaults.length - 1);
  window.dispatchEvent(new Event('lmeow-wallet-changed'));
}

function selectMine(index) {
  if (!state.vaults[index]) return;
  lock();
  state.adding = false;
  writeVaultList(state.vaults, index);
  render();
  say(mineName(index) + ' selected. Unlock it with its password.');
}

function startAddMine() {
  if (state.vaults.length >= MAX_MINE) throw new Error('This browser already has 8 My wallets.');
  lock();
  state.adding = true;
  state.vault = null;
  state.address = '';
  render();
  say('Create or restore another MyWallet. The wallets already saved stay in this browser.');
}

function cancelAddMine() {
  history.replaceState({}, '', '/wallet');
  state.adding = false;
  loadVault();
  render();
}

function requireMatch(a, b) {
  if (a !== b) throw new Error('The two passwords do not match.');
}

function pickConfirm(words) {
  const idx = new Set();
  const buf = new Uint32Array(8);
  crypto.getRandomValues(buf);
  for (const n of buf) {
    idx.add(n % words.length);
    if (idx.size === 3) break;
  }
  while (idx.size < 3) idx.add(idx.size);
  return [...idx].sort((a, b) => a - b);
}

function fillWords(list, words) {
  list.replaceChildren();
  words.forEach((word, i) => {
    const item = document.createElement('li');
    item.textContent = `${i + 1}. ${word}`;
    list.append(item);
  });
}

function fillConfirm(words) {
  const box = el('confirmWords');
  box.replaceChildren();
  for (const i of state.confirmAt) {
    const label = document.createElement('label');
    label.htmlFor = `confirm-${i}`;
    label.textContent = `Word ${i + 1}`;
    const input = document.createElement('input');
    input.id = `confirm-${i}`;
    input.autocomplete = 'off';
    input.spellcheck = false;
    box.append(label, input);
  }
}

async function refreshChain() {
  const info = await api('/api/status');
  if (!state.params) state.params = getParams(info.status.network);
  el('chain').textContent = `${info.status.network} height ${withCommas(info.status.height)} · mempool ${withCommas(info.status.mempoolSize)} · faucet ${coins(info.faucetBalance)}`;
  return info;
}

async function refreshBalance() {
  if (!state.address) return;
  const data = await api(`/api/account/${state.address}`);
  el('myBalance').textContent = coins(data.account.balance);
  const tokens = (data.tokens || []).filter((t) => {
    try { return BigInt(t.balance || '0') > 0n; } catch { return false; }
  });
  el('myTokenBalances').textContent = tokens.length
    ? tokens.map((t) => `${t.ticker}: ${formatTokenAmount(t.balance, t.decimals)}`).join(' · ')
    : 'No tokens with a balance yet.';
}

async function createWallet() {
  const password = el('createPassword').value;
  requireMatch(password, el('createPassword2').value);
  checkPassword(password);
  assertKeySelfCheck();
  const extra = el('extraEntropy').value;
  const words = extra ? newMnemonic(utf8(extra)) : newMnemonic();
  state.pendingWords = words;
  state.pendingPassword = password;
  state.confirmAt = pickConfirm(words.split(' '));
  fillWords(el('wordList'), words.split(' '));
  fillConfirm(words.split(' '));
  el('createPassword').value = '';
  el('createPassword2').value = '';
  el('extraEntropy').value = '';
  render();
  say('Write the 24 words down, then confirm three of them. Nothing is saved until that check passes.');
}

async function confirmBackup() {
  const words = state.pendingWords.split(' ');
  for (const i of state.confirmAt) {
    const typed = (el(`confirm-${i}`)?.value || '').trim().toLowerCase();
    if (typed !== words[i]) throw new Error(`Word ${i + 1} does not match. Check the paper copy.`);
  }
  say('Encrypting the wallet. This takes a moment.');
  const file = await encryptVault(state.params, state.pendingWords, state.pendingPassword);
  saveVault(file);
  const opened = await unlockVault(state.params, file, state.pendingPassword);
  state.words = opened.words;
  state.key = opened.key;
  state.address = opened.address;
  state.pendingWords = '';
  state.pendingPassword = '';
  writeMineSession(state.address, state.words);
  render();
  armIdle();
  await refreshBalance();
  say('Wallet created and encrypted. Download the wallet file and keep the 24 words offline.');
}

async function unlockWallet() {
  if (Date.now() < state.lockUntil) throw new Error('Too many wrong passwords. Wait and try again.');
  const password = el('unlockPassword').value;
  say('Unlocking. This takes a moment.');
  try {
    const opened = await unlockVault(state.params, state.vault, password);
    state.fails = 0;
    state.words = opened.words;
    state.key = opened.key;
    state.address = opened.address;
    el('unlockPassword').value = '';
    writeMineSession(state.address, state.words);
    render();
    armIdle();
    window.dispatchEvent(new Event('lmeow-wallet-changed'));
    await refreshBalance();
    say('Wallet unlocked.');
  } catch (err) {
    state.fails += 1;
    if (state.fails >= MAX_FAILS) {
      state.lockUntil = Date.now() + Math.min(60_000, 2000 * 2 ** (state.fails - MAX_FAILS));
    }
    throw err;
  }
}

async function exportWords() {
  if (!state.vault) throw new Error('Create or import a wallet first.');
  const password = el('exportPassword').value;
  say('Checking the password. This takes a moment.');
  const words = await decryptVault(state.vault, password);
  if (state.vault.address) {
    const key = keyFromMnemonic(words, state.vault.accountIndex);
    const derived = encodeAddress(state.params, key.address);
    wipeKey(key);
    if (derived !== state.vault.address) throw new Error('The password is right, but this wallet file no longer matches its address.');
  }
  fillWords(el('exportList'), words.split(' '));
  el('exportList').hidden = false;
  el('hideWords').hidden = false;
  el('exportPassword').value = '';
  clearTimeout(state.hideTimer);
  state.hideTimer = setTimeout(hideWords, HIDE_WORDS_MS);
  say('The 24 words are shown for 30 seconds. Write them down, then hide them.');
}

function hideWords() {
  el('exportList').replaceChildren();
  el('exportList').hidden = true;
  el('hideWords').hidden = true;
}

function downloadVault() {
  if (!state.vault) throw new Error('Create or import a wallet first.');
  const blob = new Blob([JSON.stringify(state.vault, null, 2) + '\n'], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `lmeow-wallet-${state.vault.address.slice(0, 12)}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  say('Encrypted wallet file downloaded. It still needs the password.');
}

async function importVault(file) {
  const raw = JSON.parse(await file.text());
  const vault = validateKeystoreShape(raw);
  if (vault.network !== state.params.name) throw new Error(`This wallet file is for the ${vault.network} network.`);
  decodeAddress(state.params, vault.address);
  if (state.vaults.some((item) => item.address === vault.address)) throw new Error('That wallet is already saved in this browser.');
  lock();
  saveVault(vault);
  render();
  say('Encrypted wallet imported. Unlock it with its password.');
}

async function restoreWallet() {
  const words = normalizePhrase(el('myRestoreWords').value);
  if (!isValidMnemonic(words)) throw new Error('That recovery phrase is not valid. Check each of the 24 words.');
  const password = el('restorePassword').value;
  requireMatch(password, el('restorePassword2').value);
  checkPassword(password);
  say('Encrypting the restored wallet. This takes a moment.');
  const file = await encryptVault(state.params, words, password);
  saveVault(file);
  el('myRestoreWords').value = '';
  el('restorePassword').value = '';
  el('restorePassword2').value = '';
  const opened = await unlockVault(state.params, file, password);
  state.words = opened.words;
  state.key = opened.key;
  state.address = opened.address;
  writeMineSession(state.address, state.words);
  render();
  armIdle();
  await refreshBalance();
  say('Wallet restored and encrypted.');
}

function confirmSend(rows) {
  const root = el('txConfirm');
  const body = el('txConfirmBody');
  if (!root || !body) return Promise.resolve();
  if (el('txConfirmTitle')) el('txConfirmTitle').textContent = 'Confirm send';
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

async function send() {
  if (!state.key) throw new Error('Unlock the wallet first.');
  const to = el('mySendTo').value.trim();
  decodeAddress(state.params, to);
  const amount = parseCoins(el('mySendAmount').value.trim());
  const info = await refreshChain();
  const feeGuess = BigInt(info.status.minFeePerByte || 1000) * 5600n;
  await confirmSend([
    ['Send', coins(amount)],
    ['To', to],
    ['Network fee', coins(feeGuess)],
    ['Wallet', state.address],
  ]);
  const acct = await api(`/api/account/${state.address}`);
  const at = { height: Number(info.status.height) + 1, keyKnown: Boolean(acct.account.keyKnown) };
  const draft = signPayment(state.params, state.key, at, {
    nonce: Number(acct.account.pendingNonce),
    to: decodeAddress(state.params, to),
    amount,
    fee: 0n,
  });
  const tx = signPayment(state.params, state.key, at, {
    nonce: Number(acct.account.pendingNonce),
    to: decodeAddress(state.params, to),
    amount,
    fee: minFeeForTx(state.params, draft),
  });
  const paid = await api('/api/tx', { hex: toHex(serializeTx(tx)) });
  await refreshBalance();
  say(`Sent. Transaction ${paid.txid}`);
}

async function faucet() {
  if (!state.address) throw new Error('Unlock the wallet first.');
  const paid = await api('/api/faucet', { address: state.address });
  say(`Faucet sent 500 LMEOW. Transaction ${paid.txid}`);
  setTimeout(() => refreshBalance().catch(() => {}), 2000);
}

function deleteWallet() {
  if (el('deleteConfirm').value !== 'DELETE') throw new Error('Type DELETE to remove the wallet from this browser.');
  lock();
  const vaults = state.vaults.filter((_, i) => i !== state.mineIndex);
  writeVaultList(vaults, Math.max(0, state.mineIndex - 1));
  state.address = state.vault?.address || '';
  el('deleteConfirm').value = '';
  render();
  say(vaults.length ? 'Wallet removed from this browser. The other My wallets are still here.' : 'Wallet removed from this browser. The 24 words still restore it.');
}

function bind(id, fn) {
  el(id).addEventListener('click', () => {
    Promise.resolve()
      .then(fn)
      .catch((err) => { if (!err.quiet) say(err.message || String(err), true); });
  });
}

bind('createWallet', createWallet);
bind('confirmBackup', confirmBackup);
bind('unlockWallet', unlockWallet);
bind('lockWallet', () => lock('Wallet locked.'));
if (el('pageAutoLock')) {
  el('pageAutoLock').value = String(autoLockMs());
  el('pageAutoLock').onchange = () => {
    try { localStorage.setItem(AUTOLOCK_KEY, el('pageAutoLock').value); } catch { /* private mode */ }
    touchSession();
    say('Auto-lock set to ' + el('pageAutoLock').selectedOptions[0].textContent + '.');
  };
}
bind('exportWords', exportWords);
bind('hideWords', hideWords);
bind('downloadVault', downloadVault);
bind('downloadLocked', downloadVault);
bind('restoreWallet', restoreWallet);
bind('mySend', send);
bind('myFaucet', faucet);
bind('deleteWallet', deleteWallet);
if (el('addMineWallet')) bind('addMineWallet', startAddMine);
if (el('cancelAddMine')) bind('cancelAddMine', cancelAddMine);
if (el('mineList')) {
  el('mineList').addEventListener('click', (event) => {
    const row = event.target.closest('[data-mine]');
    if (!row) return;
    selectMine(Number(row.dataset.mine));
  });
}
el('importVault').addEventListener('change', (event) => {
  const file = event.target.files?.[0];
  event.target.value = '';
  if (!file) return;
  importVault(file).catch((err) => say(err.message || String(err), true));
});

for (const ev of ['click', 'keydown', 'mousemove']) {
  document.addEventListener(ev, () => touchSession(), { passive: true });
}

try {
  assertKeySelfCheck();
  await refreshChain();
  loadVault();
  const restored = await restoreSession();
  render();
  if (restored) {
    await refreshBalance();
    say('Wallet unlocked. It stays open until the auto-lock timer runs out.');
  } else {
    say(state.vault ? 'Wallet is locked. Enter the password to open it.' : 'Create a wallet. The keys are made in this browser and encrypted with your password.');
  }
} catch (err) {
  say(err.message || String(err), true);
}
