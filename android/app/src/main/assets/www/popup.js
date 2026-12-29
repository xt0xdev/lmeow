const $ = (id) => document.getElementById(id);
const views = [
  'welcomeView', 'createView', 'warnView', 'wordsView', 'confirmView', 'restoreView', 'unlockView',
  'homeView', 'sendView', 'receiveView', 'accountsView', 'settingsView', 'networkView', 'sitesView',
  'revealWarnView', 'revealPassView', 'revealWordsView',
];

let pendingWords = '';
let confirmAt = [];
let state = null;
let sendToken = null;
let revealTimer = 0;

if (globalThis.chrome && chrome.runtime && chrome.runtime.id) document.body.classList.add('ext');

function host() {
  if (globalThis.lmeowHost) return globalThis.lmeowHost;
  return {
    call(message) {
      return chrome.runtime.sendMessage({ type: 'popup', ...message }).then((response) => {
        if (response?.error) throw new Error(response.error);
        return response.result;
      });
    },
  };
}

function show(id) {
  for (const view of views) $(view).classList.toggle('hidden', view !== id);
}

function fail(message) {
  $('error').textContent = message || '';
  $('error').classList.toggle('hidden', !message);
}

function ok(message) {
  $('ok').textContent = message || '';
  $('ok').classList.toggle('hidden', !message);
}

function coins(amount) {
  const n = BigInt(amount || '0');
  const whole = n / 100_000_000n;
  const frac = (n % 100_000_000n).toString().padStart(8, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac} LMEOW` : `${whole} LMEOW`;
}

function shortAddr(address) {
  return address ? address.slice(0, 8) + '…' + address.slice(-6) : '';
}

function tokenAmount(token) {
  const places = Number(token.decimals) || 0;
  const n = BigInt(token.balance || '0');
  if (!places) return n.toString();
  const base = 10n ** BigInt(places);
  const whole = n / base;
  const frac = (n % base).toString().padStart(places, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}

function avatarText(name, index) {
  const letters = String(name || '').replace(/[^A-Za-z0-9]/g, '');
  return (letters.slice(0, 2) || ('A' + (index + 1))).toUpperCase();
}

function paintAvatar(id, name, index) {
  const node = $(id);
  if (!node) return;
  node.textContent = avatarText(name, index);
}

async function refresh() {
  state = await host().call({ action: 'status' });
  if (!state.hasVault) {
    show('welcomeView');
    return state;
  }
  if (state.locked) {
    $('lockedAddress').textContent = state.address;
    show('unlockView');
    return state;
  }
  renderHome();
  return state;
}

function renderHome() {
  paintAvatar('homeAvatar', state.accountName, state.accountIndex);
  $('accountName').textContent = state.accountName;
  $('accountShort').textContent = shortAddr(state.address);
  $('copyHomeAddress').textContent = shortAddr(state.address);
  $('balance').textContent = state.account ? coins(state.account.balance) : '0 LMEOW';
  $('netLine').textContent = state.chain
    ? `${state.chain.network} · height ${state.chain.height}`
    : 'Node is not reachable. Check RPC in Settings.';
  const tokens = state.tokens || [];
  $('tokenList').innerHTML = [
    `<button type="button" class="token-row" data-lmeow="1"><span><strong>LMEOW</strong><small>Native coin</small></span><span>${state.account ? coins(state.account.balance) : '0 LMEOW'}</span></button>`,
    ...tokens.map((token) =>
      `<button type="button" class="token-row" data-token="${esc(token.id)}" data-decimals="${esc(token.decimals)}" data-ticker="${esc(token.ticker)}" data-balance="${esc(token.balance)}">
        <span><strong>${esc(token.ticker)}</strong><small>${esc(token.name || 'Token')}</small></span>
        <span>${esc(tokenAmount(token))} ${esc(token.ticker)}</span>
      </button>`
    ),
  ].join('') || '<p class="muted">No tokens yet.</p>';
}

function renderAccounts() {
  $('accountList').innerHTML = (state.accounts || []).map((row) =>
    `<button type="button" class="account-row" data-index="${esc(row.index)}">
      <span><strong>${esc(row.name)}</strong><small class="mono">${esc(shortAddr(row.address))}</small></span>
      <span>${row.index === state.accountIndex ? 'Selected' : 'Switch'}</span>
    </button>`
  ).join('');
}

function renderSites() {
  const origins = Object.keys(state.origins || {});
  $('originList').innerHTML = origins.length
    ? origins.map((origin) => `<div class="site-row"><span>${esc(origin)}</span><button type="button" class="btn ghost small" data-origin="${esc(origin)}">Disconnect</button></div>`).join('')
    : '<p class="muted">No sites connected.</p>';
}

function fillSendAssets() {
  const options = ['<option value="lmeow">LMEOW</option>'].concat((state.tokens || []).map((token) =>
    `<option value="${esc(token.id)}">${esc(token.ticker)}</option>`
  ));
  $('sendAsset').innerHTML = options.join('');
  if (sendToken) $('sendAsset').value = sendToken.id;
  updateSendAvail();
}

function selectedSendToken() {
  const id = $('sendAsset').value;
  if (id === 'lmeow') return null;
  return (state.tokens || []).find((token) => token.id === id) || sendToken;
}

function updateSendAvail() {
  const token = selectedSendToken();
  $('sendAvail').textContent = token
    ? `Available ${tokenAmount(token)} ${token.ticker}`
    : `Available ${state.account ? coins(state.account.balance) : '0 LMEOW'}`;
}

async function run(work) {
  try {
    fail('');
    ok('');
    await work();
  } catch (err) {
    fail(err.message);
  }
}

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

async function downloadBackup() {
  const file = await host().call({ action: 'export' });
  const blob = new Blob([JSON.stringify(file, null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'lmeow-wallet-' + String(file.address || 'backup').slice(0, 12) + '.json';
  link.click();
  URL.revokeObjectURL(url);
}

async function importBackup(input) {
  const picked = input.files && input.files[0];
  input.value = '';
  if (!picked) return;
  if (picked.size > 20_000) throw new Error('That file is too large to be a LMEOW wallet.');
  const file = JSON.parse(await picked.text());
  await host().call({ action: 'import', file });
  await refresh();
  show('unlockView');
}

function showWords() {
  $('wordList').innerHTML = pendingWords.split(' ').map((word) => `<li>${word}</li>`).join('');
  show('wordsView');
}

function pickConfirm(words) {
  const idx = new Set();
  const buf = new Uint32Array(8);
  crypto.getRandomValues(buf);
  for (const n of buf) idx.add(n % words.length);
  return [...idx].slice(0, 3).sort((a, b) => a - b);
}

$('goCreate').onclick = () => show('createView');
$('goRestore').onclick = () => show('restoreView');
for (const button of document.querySelectorAll('[data-back]')) {
  button.onclick = () => show(button.getAttribute('data-back'));
}
for (const button of document.querySelectorAll('[data-go]')) {
  button.onclick = () => run(async () => {
    await refresh();
    const next = button.getAttribute('data-go');
    if (next === 'accountsView') renderAccounts();
    if (next === 'sitesView') renderSites();
    if (next === 'networkView') {
      $('network').value = state.network;
      $('nodeUrl').value = state.nodeUrl;
    }
    show(next);
  });
}

$('createBtn').onclick = () => run(async () => {
  if ($('createPassword').value !== $('createPassword2').value) throw new Error('Passwords do not match.');
  const created = await host().call({ action: 'create', password: $('createPassword').value });
  pendingWords = created.words;
  $('createPassword').value = '';
  $('createPassword2').value = '';
  $('warnCheck').checked = false;
  $('warnNext').disabled = true;
  show('warnView');
});

$('warnCheck').onchange = () => { $('warnNext').disabled = !$('warnCheck').checked; };
$('warnNext').onclick = () => showWords();
$('wordsBack').onclick = () => show('warnView');
$('downloadWordsBackup').onclick = () => run(async () => {
  await downloadBackup();
  ok('Encrypted wallet file downloaded. It still needs the password.');
});
$('wordsNext').onclick = () => {
  const words = pendingWords.split(' ');
  confirmAt = pickConfirm(words);
  $('confirmFields').innerHTML = confirmAt.map((index) =>
    `<label>Word ${index + 1}</label><input data-confirm="${index}" autocomplete="off" spellcheck="false">`
  ).join('');
  show('confirmView');
};
$('confirmBack').onclick = () => showWords();
$('downloadConfirmBackup').onclick = () => run(async () => {
  await downloadBackup();
  ok('Encrypted wallet file downloaded. It still needs the password.');
});
$('confirmBtn').onclick = () => run(async () => {
  const words = pendingWords.split(' ');
  for (const index of confirmAt) {
    const typed = document.querySelector(`[data-confirm="${index}"]`).value.trim().toLowerCase();
    if (typed !== words[index]) throw new Error('Word ' + (index + 1) + ' does not match.');
  }
  pendingWords = '';
  confirmAt = [];
  $('wordList').innerHTML = '';
  $('confirmFields').innerHTML = '';
  await refresh();
  show('homeView');
});

$('restoreBtn').onclick = () => run(async () => {
  await host().call({ action: 'restore', phrase: $('restorePhrase').value, password: $('restorePassword').value });
  $('restorePhrase').value = '';
  $('restorePassword').value = '';
  await refresh();
  show('homeView');
});

$('unlockBtn').onclick = () => run(async () => {
  await host().call({ action: 'unlock', password: $('unlockPassword').value });
  $('unlockPassword').value = '';
  await refresh();
  show('homeView');
});
$('downloadLocked').onclick = () => run(async () => {
  await downloadBackup();
  ok('Encrypted wallet file downloaded. It still needs the password.');
});
$('downloadBackup').onclick = () => run(async () => {
  await downloadBackup();
  ok('Encrypted wallet file downloaded. It still needs the password.');
});
$('importLocked').onchange = () => run(() => importBackup($('importLocked')));
$('importBackup').onchange = () => run(() => importBackup($('importBackup')));

$('lockBtn').onclick = () => run(async () => {
  await host().call({ action: 'lock' });
  await refresh();
});
$('settingsLock').onclick = $('lockBtn').onclick;

$('accountBtn').onclick = () => run(async () => {
  await refresh();
  renderAccounts();
  show('accountsView');
});
$('settingsBtn').onclick = () => run(async () => {
  await refresh();
  $('autoLock').value = String(state.autoLockMs);
  show('settingsView');
});
$('goSend').onclick = () => run(async () => {
  sendToken = null;
  await refresh();
  fillSendAssets();
  show('sendView');
});
$('goReceive').onclick = () => run(async () => {
  await refresh();
  paintAvatar('receiveAvatar', state.accountName, state.accountIndex);
  $('receiveName').textContent = state.accountName;
  $('receiveAddress').textContent = state.address;
  show('receiveView');
});
$('copyHomeAddress').onclick = () => run(async () => {
  await navigator.clipboard.writeText(state.address);
  ok('Address copied.');
});
$('copyReceive').onclick = () => run(async () => {
  await navigator.clipboard.writeText($('receiveAddress').textContent);
  ok('Address copied.');
});

$('tokenList').onclick = (event) => {
  const row = event.target.closest('.token-row');
  if (!row) return;
  run(async () => {
    await refresh();
    sendToken = row.dataset.lmeow ? null : {
      id: row.dataset.token,
      decimals: Number(row.dataset.decimals),
      ticker: row.dataset.ticker,
      balance: row.dataset.balance,
    };
    fillSendAssets();
    show('sendView');
  });
};

$('sendAsset').onchange = () => updateSendAvail();
$('maxBtn').onclick = () => run(async () => {
  const token = selectedSendToken();
  if (token) {
    $('sendAmount').value = tokenAmount(token);
    return;
  }
  const max = await host().call({ action: 'maxSend' });
  $('sendAmount').value = max.amount;
});
$('sendBtn').onclick = () => run(async () => {
  const token = selectedSendToken();
  const sent = token
    ? await host().call({
      action: 'sendToken',
      to: $('sendTo').value.trim(),
      amount: $('sendAmount').value.trim(),
      tokenId: token.id,
      decimals: token.decimals,
    })
    : await host().call({ action: 'send', to: $('sendTo').value.trim(), amount: $('sendAmount').value.trim() });
  ok('Sent. ' + sent.txid);
  await refresh();
  show('homeView');
});

$('accountList').onclick = (event) => {
  const row = event.target.closest('[data-index]');
  if (!row) return;
  run(async () => {
    await host().call({ action: 'selectAccount', index: Number(row.dataset.index) });
    await refresh();
    show('homeView');
  });
};
$('addAccountBtn').onclick = () => run(async () => {
  await host().call({ action: 'addAccount' });
  await refresh();
  renderAccounts();
  ok('Account created from the same recovery phrase.');
});
$('renameAccountBtn').onclick = () => run(async () => {
  await host().call({ action: 'renameAccount', index: state.accountIndex, name: $('renameAccount').value });
  $('renameAccount').value = '';
  await refresh();
  renderAccounts();
  ok('Account name saved.');
});

$('autoLock').onchange = () => run(async () => {
  await host().call({ action: 'settings', settings: { autoLockMs: Number($('autoLock').value) } });
  ok('Auto-lock saved.');
});

$('network').onchange = () => {
  const presets = (state && state.networks) || {};
  if (presets[$('network').value]) $('nodeUrl').value = presets[$('network').value].nodeUrl;
};
$('saveSettings').onclick = () => run(async () => {
  await host().call({
    action: 'settings',
    settings: { network: $('network').value, nodeUrl: $('nodeUrl').value.trim() },
  });
  ok('Network saved.');
  await refresh();
});

$('originList').onclick = (event) => {
  const origin = event.target && event.target.getAttribute && event.target.getAttribute('data-origin');
  if (!origin) return;
  run(async () => {
    await host().call({ action: 'disconnect', origin });
    await refresh();
    renderSites();
  });
};

$('revealCheck').onchange = () => { $('revealWarnNext').disabled = !$('revealCheck').checked; };
$('revealWarnNext').onclick = () => {
  $('revealPassword').value = '';
  show('revealPassView');
};
$('revealBtn').onclick = () => run(async () => {
  const revealed = await host().call({ action: 'reveal', password: $('revealPassword').value });
  $('revealPassword').value = '';
  $('revealList').innerHTML = revealed.words.split(' ').map((word) => `<li>${word}</li>`).join('');
  show('revealWordsView');
  clearTimeout(revealTimer);
  revealTimer = setTimeout(() => {
    $('revealList').innerHTML = '';
    show('settingsView');
  }, 30000);
});
$('hideReveal').onclick = () => {
  clearTimeout(revealTimer);
  $('revealList').innerHTML = '';
  show('settingsView');
};

refresh().then((current) => {
  if (current && current.hasVault && !current.locked) show('homeView');
}).catch((err) => fail(err.message));
