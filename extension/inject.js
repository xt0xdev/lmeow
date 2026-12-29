(() => {
  if (window.lmeow && window.lmeow.isLmeow) return;
  const pending = new Map();
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.target !== 'lmeow-inpage') return;
    const wait = pending.get(event.data.id);
    if (!wait) return;
    pending.delete(event.data.id);
    if (event.data.error) wait.reject(new Error(event.data.error));
    else wait.resolve(event.data.result);
  });
  const provider = {
    isLmeow: true,
    request({ method, params } = {}) {
      if (!method) return Promise.reject(new Error('wallet request needs a method'));
      const id = crypto.randomUUID();
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        window.postMessage({ target: 'lmeow-content', id, method, params: params || {} }, '*');
      });
    },
  };
  Object.defineProperty(window, 'lmeow', { value: provider, configurable: false });
  window.dispatchEvent(new Event('lmeow#initialized'));
})();
