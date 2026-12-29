import { createEngine, webStorage } from './engine.js';

const engine = createEngine(webStorage());
const pending = new Map();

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

async function dapp(message) {
  const origin = message.origin || '';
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
    if (!state.hasVault) throw new Error('Create a wallet in the LMEOW app first.');
    if (state.locked) await ask({ kind: 'unlock', origin, title: 'Unlock to connect', rows: [['Site', origin]] });
    if (already.length) return already;
    await ask({ kind: 'connect', origin, title: 'Connect this site', rows: [['Site', origin], ['Wallet', (await engine.status()).address || '']] });
    const connected = await engine.connectOrigin(origin);
    return [connected.address];
  }
  if (method === 'lmeow_signAndSend') {
    const accounts = await engine.accountsFor(origin);
    if (!accounts.length) throw new Error('Connect this site to the LMEOW wallet first.');
    const state = await engine.status();
    if (state.locked) await ask({ kind: 'unlock', origin, title: 'Unlock to sign', rows: [['Site', origin]] });
    const preview = await engine.preview(params.kind, params.fields || {});
    await ask({ kind: 'sign', origin, title: preview.title, rows: [['Site', origin], ...preview.rows] });
    return engine.signAndSend(params.kind, params.fields || {});
  }
  throw new Error('unknown wallet method');
}

function ask(payload) {
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID();
    pending.set(id, { resolve, reject, payload });
    if (window.LmeowAndroid && window.LmeowAndroid.approve) {
      window.LmeowAndroid.approve(id, JSON.stringify(payload));
      return;
    }
    reject(new Error('Android approval UI is missing.'));
  });
}

if (!(globalThis.chrome && chrome.runtime && chrome.runtime.id)) {
  window.lmeowHost = {
    async call(message) {
      return popup(message);
    },
  };
}

window.lmeowAndroidHandle = (raw, id) => {
  const message = typeof raw === 'string' ? JSON.parse(raw) : raw;
  Promise.resolve()
    .then(() => (message.type === 'dapp' ? dapp(message) : popup(message)))
    .then((result) => {
      if (window.LmeowAndroid && window.LmeowAndroid.engineResult) window.LmeowAndroid.engineResult(id, JSON.stringify({ result }));
    })
    .catch((err) => {
      if (window.LmeowAndroid && window.LmeowAndroid.engineResult) window.LmeowAndroid.engineResult(id, JSON.stringify({ error: err.message || String(err) }));
    });
};

window.lmeowAndroidApproveData = (id) => {
  const row = pending.get(id);
  return JSON.stringify(row ? row.payload : {});
};

window.lmeowAndroidApproveResult = async (id, ok, password) => {
  const row = pending.get(id);
  pending.delete(id);
  if (!row) return;
  try {
    if (!ok) throw new Error('Rejected in the LMEOW wallet.');
    if (row.payload.kind === 'unlock') await engine.unlock(password || '');
    row.resolve(true);
  } catch (err) {
    row.reject(err);
  }
};
