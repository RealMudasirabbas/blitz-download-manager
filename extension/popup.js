const BASE = 'http://127.0.0.1:9615';
const DEFAULTS = { capture: true, videoButton: true };

chrome.storage.local.get(DEFAULTS).then((s) => {
  for (const key of Object.keys(DEFAULTS)) {
    const box = document.getElementById(key);
    box.checked = s[key];
    box.addEventListener('change', () => chrome.storage.local.set({ [key]: box.checked }));
  }
});

fetch(`${BASE}/api/settings`)
  .then((r) => r.json())
  .then(() => {
    document.getElementById('dot').className = 'dot on';
    document.getElementById('status').textContent = 'Blitz is running';
  })
  .catch(() => {
    document.getElementById('dot').className = 'dot off';
    document.getElementById('status').textContent = 'Blitz is not running: downloads use the browser';
  });

document.getElementById('open').addEventListener('click', () => {
  chrome.tabs.create({ url: BASE });
  window.close();
});
