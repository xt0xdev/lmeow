// Same-origin web wallet for the launchpad. The Chrome extension wins when it is present.
import { createEngine, webStorage } from '/wallet-ui/engine.js';

const engine = createEngine(webStorage());

function ask(title, rows, password) {
  return new Promise((resolve, reject) => {
    const root = document.createElement('div');
    root.className = 'lmeow-approve';
    const card = document.createElement('div');
    card.className = 'lmeow-approve-card';
    const heading = document.createElement('h2');
    heading.textContent = title;
    card.append(heading);
    for (const row of rows) {
      const line = document.createElement('p');
      line.textContent = row[0] + ': ' + row[1];
      card.append(line);
    }
    let field = null;
    if (password) {
      field = document.createElement('input');
      field.type = 'password';
      field.autocomplete = 'current-password';
      field.placeholder = 'Wallet password';
      card.append(field);
    }
    const actions = document.createElement('div');
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    const ok = document.createElement('button');
    ok.type = 'button';
    ok.textContent = password ? 'Unlock' : 'Approve';
    actions.append(cancel, ok);
    card.append(actions);
    root.append(card);
    document.body.append(root);
    const finish = (accepted) => {
      const secret = field ? field.value : '';
      if (field) field.value = '';
      root.remove();
      if (accepted) resolve(secret);
      else reject(new Error('Rejected in the LMEOW wallet.'));
    };
    cancel.onclick = () => finish(false);
    ok.onclick = () => finish(true);
  });
}

async function ensureUnlocked(title) {
  const state = await engine.status();
  if (!state.hasVault) throw new Error('Create a wallet on the Wallet page first.');
  if (!state.locked) return;
  const password = await ask(title, [['Site', location.origin]], true);
  await engine.unlock(password);
}

async function request({ method, params } = {}) {
  const origin = location.origin;
  if (method === 'lmeow_network') {
    const cfg = await engine.settings();
    return { network: cfg.network, nodeUrl: cfg.nodeUrl };
  }
  if (method === 'lmeow_accounts') return engine.accountsFor(origin);
  if (method === 'lmeow_disconnect') return engine.disconnectOrigin(origin);
  if (method === 'lmeow_requestAccounts') {
    const already = await engine.accountsFor(origin);
    await ensureUnlocked('Unlock to connect');
    if (already.length) return already;
    const state = await engine.status();
    await ask('Connect this site', [['Site', origin], ['Wallet', state.address || '']]);
    const connected = await engine.connectOrigin(origin);
    return [connected.address];
  }
  if (method === 'lmeow_signAndSend') {
    const accounts = await engine.accountsFor(origin);
    if (!accounts.length) throw new Error('Connect this site to the LMEOW wallet first.');
    await ensureUnlocked('Unlock to sign');
    const preview = await engine.preview(params?.kind, params?.fields || {});
    await ask(preview.title, [['Site', origin], ...preview.rows]);
    return engine.signAndSend(params.kind, params.fields || {});
  }
  throw new Error('unknown wallet method');
}

function install() {
  if (window.lmeow && window.lmeow.isLmeow) return;
  const provider = { isLmeow: true, isWebWallet: true, request };
  Object.defineProperty(window, 'lmeow', { value: provider, configurable: true });
  window.dispatchEvent(new Event('lmeow#initialized'));
}

engine.settings().then((cfg) => {
  if (!String(cfg.nodeUrl || '').startsWith(location.origin)) {
    return engine.saveSettings({ nodeUrl: location.origin + '/rpc' });
  }
}).catch(() => {});

// Give the extension a moment to claim window.lmeow before the page wallet does.
setTimeout(install, 30);
