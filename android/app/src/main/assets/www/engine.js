import {
  checkPassword,
  decodeAddress,
  encodeAddress,
  encryptVault,
  getParams,
  isValidMnemonic,
  keyFromMnemonic,
  minFeeForTx,
  newMnemonic,
  serializeTx,
  signLmeowMultiSend,
  signMintableTokenCreate,
  signPayment,
  signPoolLiquidity,
  signRemoveLiquidity,
  signSwap,
  signTokenBurn,
  signTokenCreate,
  signTokenMint,
  signTokenMultiSend,
  signTokenPayment,
  signTokenRewardBind,
  signTokenRewardClaim,
  toHex,
  fromHex,
  unlockVault,
  utf8,
  validateKeystoreShape,
  wipeKey,
} from './wallet-crypto.js';

export const LOCAL_NODE = 'http://127.0.0.1:29332';
export const PUBLIC_NODE = 'https://legendary.devbyclaw.com/rpc';

export const DEFAULT_SETTINGS = {
  network: 'regtest',
  nodeUrl: PUBLIC_NODE,
  autoLockMs: 5 * 60 * 1000,
};

export const NETWORKS = {
  regtest: { name: 'regtest', label: 'Regtest', nodeUrl: PUBLIC_NODE },
  testnet: { name: 'testnet', label: 'Testnet', nodeUrl: 'http://127.0.0.1:19332' },
  main: { name: 'main', label: 'Mainnet', nodeUrl: 'http://127.0.0.1:9332' },
};

const VAULT_KEY = 'vault';
const SETTINGS_KEY = 'settings';
const SESSION_KEY = 'session';
const ORIGINS_KEY = 'origins';
const ACCOUNTS_KEY = 'accounts';
const MAX_ACCOUNTS = 20;

export function coins(amount) {
  const n = BigInt(amount);
  const whole = n / 100_000_000n;
  const frac = (n % 100_000_000n).toString().padStart(8, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac} LMEOW` : `${whole} LMEOW`;
}

export function parseLmeow(text) {
  const value = String(text ?? '').trim().replace(/,/g, '');
  if (!/^\d+(\.\d{1,8})?$/.test(value)) throw new Error('amount must be a LMEOW number with up to 8 decimals');
  const [whole, frac = ''] = value.split('.');
  return BigInt(whole) * 100_000_000n + BigInt((frac + '00000000').slice(0, 8));
}

export function parseTokenAmount(text, decimals) {
  const value = String(text ?? '').trim().replace(/,/g, '');
  const places = Number(decimals) || 0;
  if (places === 0) {
    if (!/^\d+$/.test(value)) throw new Error('token amount must be a whole number of units');
    return BigInt(value);
  }
  const re = new RegExp('^\\d+(\\.\\d{1,' + places + '})?$');
  if (!re.test(value)) throw new Error('token amount must have up to ' + places + ' decimals');
  const [whole, frac = ''] = value.split('.');
  return BigInt(whole) * 10n ** BigInt(places) + BigInt((frac + '0'.repeat(places)).slice(0, places));
}

export function formatTokenAmount(raw, decimals) {
  const places = Number(decimals) || 0;
  const n = BigInt(raw);
  if (places === 0) return n.toString();
  const base = 10n ** BigInt(places);
  const whole = n / base;
  const frac = (n % base).toString().padStart(places, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}

function nodeCandidates(nodeUrl) {
  const urls = [];
  for (const value of [nodeUrl, LOCAL_NODE, PUBLIC_NODE]) {
    const url = String(value || '').replace(/\/$/, '');
    if (url && !urls.includes(url)) urls.push(url);
  }
  return urls;
}

async function rpcOnce(nodeUrl, path, body) {
  let res;
  try {
    res = await fetch(nodeUrl.replace(/\/$/, '') + path, body
      ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      : undefined);
  } catch {
    const err = new Error('Node is not reachable. Check the node URL.');
    err.unreachable = true;
    throw err;
  }
  let data;
  try {
    data = await res.json();
  } catch {
    const err = new Error('Node is not reachable. Check the node URL.');
    err.unreachable = true;
    throw err;
  }
  if (res.status === 502 || res.status === 503 || res.status === 504) {
    const err = new Error(data.error || data.message || 'Node is not reachable. Check the node URL.');
    err.unreachable = true;
    throw err;
  }
  if (!res.ok) throw new Error(data.error || data.message || ('node request failed: ' + path));
  return data;
}

async function rpc(nodeUrl, path, body) {
  let last;
  for (const url of nodeCandidates(nodeUrl)) {
    try {
      return await rpcOnce(url, path, body);
    } catch (err) {
      last = err;
      if (!err.unreachable) throw err;
    }
  }
  throw last || new Error('Node is not reachable. Check the node URL.');
}

export function createEngine(storage) {
  let key = null;
  let words = '';
  let address = '';
  let accountIndex = 0;

  async function settings() {
    const saved = (await storage.get(SETTINGS_KEY)) || {};
    return { ...DEFAULT_SETTINGS, ...saved };
  }

  function accountName(index) {
    return 'Account ' + (index + 1);
  }

  async function accountsBook() {
    const saved = (await storage.get(ACCOUNTS_KEY)) || null;
    if (saved && Array.isArray(saved.list) && saved.list.length) {
      return {
        selected: Number.isInteger(saved.selected) ? saved.selected : saved.list[0].index,
        list: saved.list.map((row) => ({
          index: Number(row.index) || 0,
          name: String(row.name || accountName(Number(row.index) || 0)),
          address: String(row.address || ''),
        })),
      };
    }
    const file = await vault();
    return {
      selected: 0,
      list: [{ index: 0, name: accountName(0), address: file && file.address ? String(file.address) : '' }],
    };
  }

  async function saveAccounts(book) {
    await storage.set(ACCOUNTS_KEY, book);
    return book;
  }

  function deriveAddress(phrase, index, params) {
    const derived = keyFromMnemonic(phrase, index);
    const text = encodeAddress(params, derived.address);
    wipeKey(derived);
    return text;
  }

  async function fillAccountAddresses(phrase, params) {
    const book = await accountsBook();
    for (const row of book.list) row.address = deriveAddress(phrase, row.index, params);
    if (!book.list.some((row) => row.index === book.selected)) book.selected = book.list[0].index;
    return saveAccounts(book);
  }

  async function useAccount(phrase, index, params) {
    if (key) wipeKey(key);
    key = keyFromMnemonic(phrase, index);
    words = phrase;
    accountIndex = index;
    address = encodeAddress(params, key.address);
    const book = await accountsBook();
    const row = book.list.find((item) => item.index === index);
    if (row) row.address = address;
    book.selected = index;
    await saveAccounts(book);
  }

  async function vault() {
    return (await storage.get(VAULT_KEY)) || null;
  }

  async function origins() {
    return (await storage.get(ORIGINS_KEY)) || {};
  }

  async function saveSession() {
    const cfg = await settings();
    if (!address || !words) {
      await storage.sessionSet(SESSION_KEY, null);
      return;
    }
    await storage.sessionSet(SESSION_KEY, { address, words, accountIndex, expires: Date.now() + cfg.autoLockMs });
  }

  async function restoreSession() {
    if (key) return true;
    const session = await storage.sessionGet(SESSION_KEY);
    const file = await vault();
    if (!session || !file || session.expires <= Date.now()) {
      if (session && session.expires <= Date.now()) await storage.sessionSet(SESSION_KEY, null);
      return false;
    }
    const cfg = await settings();
    const params = getParams(cfg.network);
    const index = Number.isInteger(session.accountIndex) ? session.accountIndex : 0;
    const next = keyFromMnemonic(session.words, index);
    const derived = encodeAddress(params, next.address);
    if (session.address && session.address !== derived && index === 0 && session.address !== file.address) {
      wipeKey(next);
      await storage.sessionSet(SESSION_KEY, null);
      return false;
    }
    key = next;
    words = session.words;
    accountIndex = index;
    address = derived;
    return true;
  }

  function lock() {
    if (key) wipeKey(key);
    key = null;
    words = '';
    address = '';
    accountIndex = 0;
    return storage.sessionSet(SESSION_KEY, null);
  }

  async function requireKey() {
    if (key) return key;
    if (await restoreSession()) return key;
    throw new Error('Unlock the LMEOW wallet first.');
  }

  async function status() {
    const cfg = await settings();
    const file = await vault();
    await restoreSession();
    const book = await accountsBook();
    const selected = book.list.find((row) => row.index === book.selected) || book.list[0];
    const shown = address || (selected && selected.address) || (file ? file.address : '');
    let chain = null;
    try { chain = await rpc(cfg.nodeUrl, '/status'); } catch { chain = null; }
    let account = null;
    let tokens = [];
    if (shown) {
      try { account = await rpc(cfg.nodeUrl, '/account/' + shown); } catch { account = null; }
      try { tokens = (await rpc(cfg.nodeUrl, '/account/' + shown + '/tokens')).tokens || []; } catch { tokens = []; }
    }
    return {
      hasVault: Boolean(file),
      locked: !key,
      address: shown,
      accountIndex: selected ? selected.index : 0,
      accountName: selected ? selected.name : accountName(0),
      accounts: book.list,
      vaultNetwork: file ? file.network : cfg.network,
      network: cfg.network,
      nodeUrl: cfg.nodeUrl,
      autoLockMs: cfg.autoLockMs,
      networks: NETWORKS,
      chain,
      account,
      tokens,
      origins: await origins(),
    };
  }

  async function create(password, extra) {
    checkPassword(password);
    const cfg = await settings();
    const params = getParams(cfg.network);
    const phrase = extra ? newMnemonic(utf8(extra)) : newMnemonic();
    const file = await encryptVault(params, phrase, password);
    await storage.set(VAULT_KEY, file);
    wipeKey((await unlockVault(params, file, password)).key);
    await fillAccountAddresses(phrase, params);
    await useAccount(phrase, 0, params);
    await saveSession();
    return { address, words: phrase };
  }

  async function restore(phrase, password) {
    checkPassword(password);
    const normalized = String(phrase || '').trim().toLowerCase().split(/\s+/).join(' ');
    if (!isValidMnemonic(normalized)) throw new Error('Enter a valid 24 word LMEOW phrase.');
    const cfg = await settings();
    const params = getParams(cfg.network);
    const file = await encryptVault(params, normalized, password);
    await storage.set(VAULT_KEY, file);
    wipeKey((await unlockVault(params, file, password)).key);
    await fillAccountAddresses(normalized, params);
    await useAccount(normalized, 0, params);
    await saveSession();
    return { address };
  }

  let unlockFails = 0;
  let unlockBlockedUntil = 0;

  function guardUnlock() {
    if (Date.now() < unlockBlockedUntil) throw new Error('Too many wrong passwords. Wait a minute and try again.');
  }

  function noteUnlockFailure(err) {
    unlockFails += 1;
    if (unlockFails >= 5) {
      unlockFails = 0;
      unlockBlockedUntil = Date.now() + 60_000;
    }
    throw err;
  }

  async function unlock(password) {
    guardUnlock();
    const file = await vault();
    if (!file) throw new Error('Create or restore a wallet first.');
    const cfg = await settings();
    const params = getParams(cfg.network);
    try {
      const opened = await unlockVault(params, validateKeystoreShape(file), password);
      const book = await fillAccountAddresses(opened.words, params);
      await useAccount(opened.words, book.selected, params);
      wipeKey(opened.key);
      unlockFails = 0;
      await saveSession();
      return { address };
    } catch (err) {
      noteUnlockFailure(err);
    }
  }

  async function saveSettings(next) {
    const current = await settings();
    const cfg = { ...current, ...next };
    if (!['main', 'testnet', 'regtest'].includes(cfg.network)) throw new Error('unknown network');
    if (next.network && !next.nodeUrl && NETWORKS[cfg.network]) cfg.nodeUrl = NETWORKS[cfg.network].nodeUrl;
    if (!/^https?:\/\//.test(cfg.nodeUrl)) throw new Error('node URL must start with http:// or https://');
    const file = await vault();
    if (file && file.network !== cfg.network) {
      throw new Error('This wallet is on ' + file.network + '. Restore the 24 words on ' + cfg.network + ' to use that network.');
    }
    await storage.set(SETTINGS_KEY, cfg);
    return cfg;
  }

  async function addAccount() {
    await requireKey();
    const cfg = await settings();
    const params = getParams(cfg.network);
    const book = await accountsBook();
    if (book.list.length >= MAX_ACCOUNTS) throw new Error('This wallet already has ' + MAX_ACCOUNTS + ' accounts.');
    const index = Math.max(...book.list.map((row) => row.index)) + 1;
    const nextAddress = deriveAddress(words, index, params);
    book.list.push({ index, name: accountName(index), address: nextAddress });
    book.selected = index;
    await saveAccounts(book);
    await useAccount(words, index, params);
    await saveSession();
    return { address, accountIndex: index, accounts: book.list };
  }

  async function selectAccount(index) {
    await requireKey();
    const cfg = await settings();
    const book = await accountsBook();
    if (!book.list.some((row) => row.index === index)) throw new Error('That account is not in this wallet.');
    await useAccount(words, index, getParams(cfg.network));
    await saveSession();
    return { address, accountIndex: index };
  }

  async function renameAccount(index, name) {
    const book = await accountsBook();
    const row = book.list.find((item) => item.index === index);
    if (!row) throw new Error('That account is not in this wallet.');
    const next = String(name || '').trim();
    if (!next || next.length > 24) throw new Error('Use an account name of 1 to 24 characters.');
    row.name = next;
    await saveAccounts(book);
    return book;
  }

  async function revealPhrase(password) {
    guardUnlock();
    const file = await vault();
    if (!file) throw new Error('Create or restore a wallet first.');
    const cfg = await settings();
    try {
      const opened = await unlockVault(getParams(cfg.network), validateKeystoreShape(file), password);
      const phrase = opened.words;
      wipeKey(opened.key);
      unlockFails = 0;
      return { words: phrase };
    } catch (err) {
      noteUnlockFailure(err);
    }
  }

  async function exportVault() {
    const file = await vault();
    if (!file) throw new Error('Create or restore a wallet first.');
    return validateKeystoreShape(file);
  }

  async function importVault(raw) {
    const file = validateKeystoreShape(raw);
    const cfg = await settings();
    if (file.network !== cfg.network) {
      throw new Error('This wallet file is for ' + file.network + '. Switch the wallet network first.');
    }
    decodeAddress(getParams(cfg.network), file.address);
    await lock();
    await storage.set(VAULT_KEY, file);
    await storage.set(ACCOUNTS_KEY, { selected: 0, list: [{ index: 0, name: accountName(0), address: file.address }] });
    return { address: file.address };
  }

  async function maxSend() {
    await requireKey();
    const cfg = await settings();
    const params = getParams(cfg.network);
    const acct = await rpc(cfg.nodeUrl, '/account/' + address);
    const balance = BigInt(acct.balance || '0');
    const draft = signPayment(params, key, { height: 1, keyKnown: Boolean(acct.keyKnown) }, {
      nonce: Number(acct.pendingNonce) || 0,
      to: key.address,
      amount: 1n,
      fee: 0n,
    });
    const fee = minFeeForTx(params, draft);
    return { amount: coins(balance > fee ? balance - fee : 0n).replace(' LMEOW', ''), fee: fee.toString() };
  }

  async function connectOrigin(origin) {
    await requireKey();
    const map = await origins();
    map[origin] = { address, connectedAt: Date.now() };
    await storage.set(ORIGINS_KEY, map);
    return { address, network: (await settings()).network };
  }

  async function disconnectOrigin(origin) {
    const map = await origins();
    delete map[origin];
    await storage.set(ORIGINS_KEY, map);
    return { ok: true };
  }

  async function accountsFor(origin) {
    const map = await origins();
    const row = map[origin];
    if (!row) return [];
    await restoreSession();
    const book = await accountsBook();
    const selected = book.list.find((item) => item.index === book.selected);
    const current = address || (selected && selected.address) || '';
    if (!current) return [];
    if (row.address !== current) {
      map[origin] = { ...row, address: current };
      await storage.set(ORIGINS_KEY, map);
    }
    return [current];
  }

  async function preview(kind, fields) {
    const cfg = await settings();
    const params = getParams(cfg.network);
    const rows = [];
    if (kind === 'send') {
      decodeAddress(params, fields.to);
      rows.push(['Send', fields.amount + ' LMEOW'], ['To', fields.to]);
    } else if (kind === 'tokenSend') {
      decodeAddress(params, fields.to);
      rows.push(['Send', fields.amount + ' tokens'], ['To', fields.to], ['Token', fields.tokenId]);
    } else if (kind === 'launch') {
      rows.push(['Ticker', String(fields.ticker || '').toUpperCase()], ['Name', fields.name], ['Supply', String(fields.supply)]);
    } else if (kind === 'mint') {
      rows.push(['Mint', String(fields.amount)], ['To', fields.to], ['Token', fields.tokenId]);
    } else if (kind === 'burn') {
      rows.push(['Burn', String(fields.amount)], ['Token', fields.tokenId]);
    } else if (kind === 'airdrop') {
      rows.push(['Recipients', String((fields.outputs || []).length)], ['Asset', fields.asset]);
    } else if (kind === 'bind') {
      rows.push(['Bind', 'Solana holder to this LMEOW address']);
    } else if (kind === 'claim') {
      rows.push(['Claim', 'Holder reward'], ['Token', fields.tokenId]);
    } else if (kind === 'liquidity') {
      rows.push(['Add liquidity', fields.lmeow + ' LMEOW'], ['Token', fields.tokenId]);
    } else if (kind === 'removeLiquidity') {
      rows.push(['Remove LP', String(fields.lp)], ['Token', fields.tokenId]);
    } else if (kind === 'swap') {
      rows.push(['Swap', String(fields.amount)], ['Side', Number(fields.side) === 0 ? 'LMEOW to token' : 'Token to LMEOW']);
    } else {
      throw new Error('unknown wallet action');
    }
    rows.push(['Wallet', address || (await status()).address || '']);
    return { title: 'Confirm ' + kind, rows };
  }

  async function signAndSend(kind, fields) {
    const walletKey = await requireKey();
    const cfg = await settings();
    const params = getParams(cfg.network);
    const statusNow = await rpc(cfg.nodeUrl, '/status');
    const acct = await rpc(cfg.nodeUrl, '/account/' + address);
    const nonce = Number(acct.pendingNonce);
    const height = Number(statusNow.height) + 1;
    const keyKnown = Boolean(acct.keyKnown);

    const build = (fee) => {
      if (kind === 'send') {
        return signPayment(params, walletKey, { height, keyKnown }, {
          nonce, to: decodeAddress(params, fields.to), amount: parseLmeow(fields.amount), fee,
        });
      }
      if (kind === 'tokenSend') {
        return signTokenPayment(params, walletKey, { keyKnown }, {
          nonce, to: decodeAddress(params, fields.to), tokenId: fromHex(fields.tokenId), amount: parseTokenAmount(fields.amount, fields.decimals), fee,
        });
      }
      if (kind === 'launch') {
        const decimals = Number(fields.decimals ?? 6);
        const supplyText = String(fields.supply ?? '0');
        const supply = parseTokenAmount(supplyText, decimals);
        const payload = {
          nonce,
          ticker: utf8(String(fields.ticker || '').toUpperCase()),
          name: utf8(String(fields.name || '')),
          decimals,
          supply,
          fee,
          metadata: utf8(String(fields.metadata || '')),
        };
        return fields.mintable ? signMintableTokenCreate(params, walletKey, payload) : signTokenCreate(params, walletKey, payload);
      }
      if (kind === 'mint') {
        return signTokenMint(params, walletKey, {
          nonce, to: decodeAddress(params, fields.to), tokenId: fromHex(fields.tokenId), amount: BigInt(fields.amount), mintId: randomId(), fee,
        });
      }
      if (kind === 'burn') {
        const burnId = fields.burnId ? fromHex(fields.burnId) : randomId();
        if (burnId.length !== 64) throw new Error('burn id must be 64 bytes');
        return signTokenBurn(params, walletKey, {
          nonce, tokenId: fromHex(fields.tokenId), amount: BigInt(fields.amount), burnId, fee,
        });
      }
      if (kind === 'airdrop') {
        const outputs = (fields.outputs || []).map((row) => ({ to: decodeAddress(params, row.to), amount: BigInt(row.amount) }));
        return fields.asset === 'lmeow'
          ? signLmeowMultiSend(params, walletKey, { nonce, outputs, fee })
          : signTokenMultiSend(params, walletKey, { nonce, outputs, fee, tokenId: fromHex(fields.asset) });
      }
      if (kind === 'bind') {
        return signTokenRewardBind(params, walletKey, {
          nonce, fee, solanaOwner: fromHex(fields.solanaOwner), solanaSignature: fromHex(fields.solanaSignature),
        });
      }
      if (kind === 'claim') {
        return signTokenRewardClaim(params, walletKey, {
          nonce, tokenId: fromHex(fields.tokenId), amount: BigInt(fields.amount), fee,
          solanaOwner: fromHex(fields.solanaOwner), solanaSignature: fromHex(fields.solanaSignature),
        });
      }
      if (kind === 'liquidity') {
        return signPoolLiquidity(params, walletKey, {
          nonce, tokenId: fromHex(fields.tokenId), lmeowAmount: parseLmeow(fields.lmeow), tokenAmount: BigInt(fields.token), minLp: BigInt(fields.minLp || '1'), fee,
        });
      }
      if (kind === 'removeLiquidity') {
        return signRemoveLiquidity(params, walletKey, {
          nonce, tokenId: fromHex(fields.tokenId), lpAmount: BigInt(fields.lp), minLmeow: 1n, minToken: 1n, fee,
        });
      }
      if (kind === 'swap') {
        return signSwap(params, walletKey, {
          nonce, tokenId: fromHex(fields.tokenId), side: Number(fields.side), amount: BigInt(fields.amount), minOut: BigInt(fields.minOut), fee,
        });
      }
      throw new Error('unknown wallet action');
    };

    const draft = build(0n);
    const tx = build(minFeeForTx(params, draft));
    const hex = toHex(serializeTx(tx));
    const sent = await rpc(cfg.nodeUrl, '/tx', { hex });
    await saveSession();
    return { txid: sent.txid, hex };
  }

  async function sendLmeow(to, amount) {
    return signAndSend('send', { to, amount });
  }

  async function sendToken(fields) {
    return signAndSend('tokenSend', fields);
  }

  return {
    settings,
    status,
    create,
    restore,
    unlock,
    lock,
    saveSettings,
    addAccount,
    selectAccount,
    renameAccount,
    revealPhrase,
    exportVault,
    importVault,
    maxSend,
    connectOrigin,
    disconnectOrigin,
    accountsFor,
    preview,
    signAndSend,
    sendLmeow,
    sendToken,
    vault,
    currentAddress: () => address,
  };
}

function randomId() {
  const out = new Uint8Array(32);
  crypto.getRandomValues(out);
  return out;
}

export function chromeStorage() {
  return {
    async get(key) {
      const row = await chrome.storage.local.get(key);
      return row[key];
    },
    async set(key, value) {
      await chrome.storage.local.set({ [key]: value });
    },
    async sessionGet(key) {
      if (!chrome.storage.session) return null;
      const row = await chrome.storage.session.get(key);
      return row[key];
    },
    async sessionSet(key, value) {
      if (!chrome.storage.session) return;
      if (value == null) await chrome.storage.session.remove(key);
      else await chrome.storage.session.set({ [key]: value });
    },
  };
}

export function webStorage() {
  // The unlocked phrase stays in this page only. A reload locks the wallet.
  const memory = new Map();
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('lmeow-wallet-session-')) localStorage.removeItem(key);
    }
    for (const key of Object.keys(sessionStorage)) {
      if (key.startsWith('lmeow-wallet-session-')) sessionStorage.removeItem(key);
    }
  } catch { /* storage can be blocked */ }
  return {
    async get(key) {
      const raw = localStorage.getItem('lmeow-wallet-' + key);
      return raw ? JSON.parse(raw) : null;
    },
    async set(key, value) {
      localStorage.setItem('lmeow-wallet-' + key, JSON.stringify(value));
    },
    async sessionGet(key) {
      return memory.has(key) ? memory.get(key) : null;
    },
    async sessionSet(key, value) {
      if (value == null) memory.delete(key);
      else memory.set(key, value);
    },
  };
}
