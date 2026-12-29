const id = new URLSearchParams(location.search).get('id');
const title = document.getElementById('title');
const origin = document.getElementById('origin');
const rows = document.getElementById('rows');
const unlockBox = document.getElementById('unlockBox');
const error = document.getElementById('error');

function showError(message) {
  error.hidden = !message;
  error.textContent = message || '';
}

async function load() {
  const response = await chrome.runtime.sendMessage({ type: 'approve-data', id });
  if (response.error) throw new Error(response.error);
  const data = response.result || {};
  title.textContent = data.title || 'Confirm';
  origin.textContent = data.origin || '';
  rows.innerHTML = (data.rows || []).map(([k, v]) => `<div><dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd></div>`).join('');
  unlockBox.hidden = data.kind !== 'unlock';
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

document.getElementById('reject').onclick = async () => {
  await chrome.runtime.sendMessage({ type: 'approve-result', id, ok: false });
  window.close();
};

document.getElementById('approve').onclick = async () => {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'approve-data', id });
    const data = response.result || {};
    if (data.kind === 'unlock') {
      const unlocked = await chrome.runtime.sendMessage({ type: 'popup', action: 'unlock', password: document.getElementById('password').value });
      if (unlocked.error) throw new Error(unlocked.error);
    }
    const done = await chrome.runtime.sendMessage({ type: 'approve-result', id, ok: true });
    if (done.error) throw new Error(done.error);
    window.close();
  } catch (err) {
    showError(err.message);
  }
};

load().catch((err) => showError(err.message));
