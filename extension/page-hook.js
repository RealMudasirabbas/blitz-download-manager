// Runs inside the page itself (MAIN world) so it sees exactly what the site's video player loads.
// Many sites serve their HLS/DASH playlist from an address without ".m3u8"/".mpd" or with a
// text/plain type, so it can't be recognised by name. Here it's recognised by its content
// (#EXTM3U / <MPD) at the moment the player receives it, and passed to the extension together
// with this frame's address (video hosts often only serve the player that embeds them).
(() => {
  if (window.__blitzHook) return;
  window.__blitzHook = true;

  const MAX = 2 * 1024 * 1024;
  const seen = new Set();

  function report(url, text) {
    if (typeof text !== 'string' || !url || !/^https?:/i.test(url)) return;
    const head = text.trimStart().slice(0, 200);
    const kind = head.startsWith('#EXTM3U') ? 'hls' : /<MPD[\s>]/i.test(head) || /<MPD[\s>]/i.test(text.slice(0, 2000)) ? 'dash' : null;
    if (!kind || seen.has(url)) return;
    seen.add(url);
    window.postMessage({ __blitz: 'playlist', kind, url, text: text.length <= 300_000 ? text : null, page: location.href }, '*');
  }

  const textual = (type) => !type || /text|mpegurl|dash|xml|octet-stream|json/i.test(type);

  // fetch()
  const origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (...args) {
      const p = origFetch.apply(this, args);
      p.then((res) => {
        try {
          const len = Number(res.headers.get('content-length') || 0);
          if (!res.ok || len > MAX || !textual(res.headers.get('content-type'))) return;
          res.clone().text().then((t) => report(res.url, t), () => {});
        } catch {}
      }, () => {});
      return p;
    };
  }

  // XMLHttpRequest (hls.js and most players)
  const XHR = window.XMLHttpRequest;
  if (XHR) {
    const open = XHR.prototype.open;
    XHR.prototype.open = function (method, url, ...rest) {
      this.__blitzUrl = url;
      return open.call(this, method, url, ...rest);
    };
    const send = XHR.prototype.send;
    XHR.prototype.send = function (...args) {
      this.addEventListener('load', () => {
        try {
          if (this.status < 200 || this.status >= 300) return;
          const url = this.responseURL || new URL(this.__blitzUrl, location.href).href;
          if (this.responseType === '' || this.responseType === 'text') {
            if (this.responseText.length <= MAX) report(url, this.responseText);
          } else if (this.responseType === 'arraybuffer' && this.response && this.response.byteLength <= MAX) {
            // Video pieces arrive as binary too: peek at the first bytes, decode only real playlists.
            const start = new TextDecoder().decode(new Uint8Array(this.response, 0, Math.min(this.response.byteLength, 64))).trimStart();
            if (start.startsWith('#EXTM3U') || start.startsWith('<?xml') || start.startsWith('<MPD')) {
              report(url, new TextDecoder().decode(new Uint8Array(this.response)));
            }
          }
        } catch {}
      });
      return send.apply(this, args);
    };
  }
})();
