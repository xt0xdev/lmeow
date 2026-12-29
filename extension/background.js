import { chromeStorage, createEngine } from './engine.js';

const engine = createEngine(chromeStorage());
const pending = new Map();

function originOf(sender, fallback) {
  if (fallback) return fallback;
  try { return new URL(sender.tab?.url || sender.origin || '').origin; } catch { return ''; }
}

async function openApprove(payload) {
  const id = crypto.randomUUID();
  const done = new Promise((resolve, reject) => pending.set(id, { resolve, reject, payload }));
  await chrome.storage.session.set({ ['approve:' + id]: payload });
  await chrome.windows.create({
    url: chrome.runtime.getURL('approve.html?id=' + id),
    type: 'popup',
    width: 380,
    height: 620,
  });
  return done;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handle(message, sender).then((result) => sendResponse({ result })).catch((err) => sendResponse({ error: err.message || String(err) }));
  return true;
});

async function handle(message, sender) {
  if (!message || typeof message !== 'object') throw new Error('bad wallet message');
  if (message.type === 'popup') return popup(message);
  if (message.type === 'approve-data') {
    const row = pending.get(message.id);
    if (row) return row.payload;
    const stored = await chrome.storage.session.get('approve:' + message.id);
    return stored['approve:' + message.id];
  }
  if (message.type === 'approve-result') {
    const row = pending.get(message.id);
    pending.delete(message.id);
    await chrome.storage.session.remove('approve:' + message.id);
    if (!row) throw new Error('that approval is no longer waiting');
    if (!message.ok) {
      row.reject(new Error('Rejected in the LMEOW wallet.'));
      return { ok: false };
    }
    row.resolve(message.value || true);
    return { ok: true };
  }
  if (message.type === 'dapp') return dapp(message, sender);
  throw new Error('unknown wallet message');
}

async function popup(message) {
  const action = message.action;
  if (action === 'status') return engine.status();
  if (action === 'create') return engine.create(message.password, message.extra || '');
  if (action === 'restore') return engine.restore(message.phrase, message.password);
  if (action === 'unlock') return engine.unlock(message.password);
  if (action === 'lock') { await engine.lock(); return { ok: true }; }
  if (action === 'settings') return engine.saveSettings(message.settings || {});
  if (action === 'send') return engine.sendLmeow(message.to, message.amount);
  if (action === 'sendToken') return engine.sendToken(message);
  if (action === 'maxSend') return engine.maxSend();
  if (action === 'addAccount') return engine.addAccount();
  if (action === 'selectAccount') return engine.selectAccount(Number(message.index));
  if (action === 'renameAccount') return engine.renameAccount(Number(message.index), message.name);
  if (action === 'reveal') return engine.revealPhrase(message.password);
  if (action === 'export') return engine.exportVault();
  if (action === 'import') return engine.importVault(message.file);
  if (action === 'disconnect') return engine.disconnectOrigin(message.origin);
  throw new Error('unknown wallet action');
}

async function dapp(message, sender) {
  const origin = originOf(sender, message.origin);
  if (!origin) throw new Error('dApp origin is missing');
  const method = message.method;
  const params = message.params || {};
  if (method === 'lmeow_network') {
    const cfg = await engine.settings();
    return { network: cfg.network, nodeUrl: cfg.nodeUrl };
  }
  if (method === 'lmeow_accounts') return engine.accountsFor(origin);
  if (method === 'lmeow_disconnect') return engine.disconnectOrigin(origin);
  if (method === 'lmeow_requestAccounts') {
    const already = await engine.accountsFor(origin);
    const state = await engine.status();
    if (!state.hasVault) throw new Error('Create a wallet in the LMEOW extension first.');
    if (state.locked) {
      await openApprove({ kind: 'unlock', origin, title: 'Unlock to connect', rows: [['Site', origin]] });
    }
    if (already.length) return already;
    await openApprove({
      kind: 'connect',
      origin,
      title: 'Connect this site',
      rows: [['Site', origin], ['Wallet', (await engine.status()).address || '']],
    });
    const connected = await engine.connectOrigin(origin);
    return [connected.address];
  }
  if (method === 'lmeow_signAndSend') {
    const accounts = await engine.accountsFor(origin);
    if (!accounts.length) throw new Error('Connect this site to the LMEOW wallet first.');
    const state = await engine.status();
    if (state.locked) {
      await openApprove({ kind: 'unlock', origin, title: 'Unlock to sign', rows: [['Site', origin]] });
    }
    const preview = await engine.preview(params.kind, params.fields || {});
    await openApprove({
      kind: 'sign',
      origin,
      title: preview.title,
      rows: [['Site', origin], ...preview.rows],
      action: params.kind,
      fields: params.fields || {},
    });
    return engine.signAndSend(params.kind, params.fields || {});
  }
  throw new Error('unknown wallet method');
}
