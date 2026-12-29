import { createEngine, webStorage } from './engine.js';

const engine = createEngine(webStorage());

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

async function prepare() {
  const cfg = await engine.settings();
  const localRpc = location.origin + '/rpc';
  if (!cfg.nodeUrl.startsWith(location.origin)) {
    await engine.saveSettings({ network: cfg.network, nodeUrl: localRpc });
  }
  if (!localStorage.getItem('lmeow-wallet-vault')) {
    const legacy = localStorage.getItem('lmeow-web-vault');
    if (legacy) localStorage.setItem('lmeow-wallet-vault', legacy);
  }
}

window.lmeowHost = {
  async call(message) {
    await prepare();
    return popup(message);
  },
};

await prepare();
