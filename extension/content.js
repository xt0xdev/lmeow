(() => {
  window.addEventListener('message', (event) => {
    if (event.source !== window || !event.data || event.data.target !== 'lmeow-content') return;
    const { id, method, params } = event.data;
    chrome.runtime.sendMessage({ type: 'dapp', method, params, origin: location.origin }, (response) => {
      const error = chrome.runtime.lastError ? chrome.runtime.lastError.message : response && response.error;
      window.postMessage({
        target: 'lmeow-inpage',
        id,
        result: error ? undefined : response && response.result,
        error: error || undefined,
      }, '*');
    });
  });
})();
