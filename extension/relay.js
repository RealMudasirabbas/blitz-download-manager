// Starts with the page (before the player loads anything) and passes playlists found by
// page-hook.js on to the extension. page-hook runs inside the page and can't reach it directly.
window.addEventListener('message', (e) => {
  if (e.source !== window || e.data?.__blitz !== 'playlist') return;
  const { kind, url, text, page } = e.data;
  if (!/^https?:/i.test(url) || !['hls', 'dash'].includes(kind)) return;
  chrome.runtime.sendMessage({ type: 'blitz-playlist', kind, url, text, page }).catch(() => {});
});
