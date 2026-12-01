// Shows a "Download this video" button over videos on the page, like IDM's video bar.
(() => {
  if (window.__blitzInjected) return;
  window.__blitzInjected = true;

  const MIN_W = 200;
  const MIN_H = 120;

  // ---- UI lives in a closed shadow root so page CSS can't break it ----
  const host = document.createElement('div');
  host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;top:0;left:0;display:none;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `
    <style>
      * { box-sizing: border-box; font: 13px/1.35 "Segoe UI", system-ui, sans-serif; }
      .btn {
        display: flex; align-items: center; gap: 7px; cursor: pointer; border: none; color: #fff;
        background: linear-gradient(#4f8cff, #2361e0); padding: 6px 11px 6px 8px; border-radius: 7px;
        box-shadow: 0 2px 10px rgba(0,0,0,.35); white-space: nowrap;
      }
      .btn:hover { filter: brightness(1.08); }
      .btn svg { flex: none; }
      .close { margin-left: 4px; opacity: .75; padding: 0 2px; }
      .close:hover { opacity: 1; }
      .panel {
        position: absolute; top: 36px; right: 0; width: 340px; max-height: 320px; overflow: auto;
        background: #1d2129; color: #e8ebf0; border-radius: 9px; box-shadow: 0 8px 28px rgba(0,0,0,.45);
        padding: 6px; display: none;
      }
      .panel.open { display: block; }
      .item { display: block; width: 100%; text-align: left; background: none; border: none; color: inherit;
        padding: 8px 9px; border-radius: 6px; cursor: pointer; }
      .item:hover { background: #2b313c; }
      .name { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
      .group { padding: 8px 9px 3px; color: #98a2b3; font-size: 11px; text-transform: uppercase; letter-spacing: .05em; }
      .group:not(:first-child) { border-top: 1px solid #2b313c; margin-top: 4px; }
      .meta { display: block; color: #98a2b3; font-size: 11.5px; margin-top: 1px; }
      .msg { padding: 9px; color: #c3cad6; }
      .ok { color: #46d189; }
      .err { color: #ff7b7b; }
    </style>
    <div class="wrap" style="position:relative">
      <button class="btn" part="btn">
        <svg width="16" height="16" viewBox="0 0 16 16"><path fill="#fff" d="M7 1h2v7.2l2.6-2.6 1.4 1.4L8 12 3 7l1.4-1.4L7 8.2zM2 13h12v2H2z"/></svg>
        <span>Download this video</span>
        <span class="close" title="Hide">✕</span>
      </button>
      <div class="panel"></div>
    </div>`;
  const btn = root.querySelector('.btn');
  const panel = root.querySelector('.panel');
  const closeX = root.querySelector('.close');
  (document.body || document.documentElement).appendChild(host);

  let current = null; // the <video> the button belongs to
  let hideTimer = null;
  let overUi = false;
  const dismissed = new WeakSet();

  const fmtSize = (n) => {
    if (!n) return '';
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(i < 2 ? 0 : 1)} ${u[i]}`;
  };
  const fmtDuration = (s) => {
    s = Math.round(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
  };
  const nameOf = (url) => {
    try {
      return decodeURIComponent(new URL(url).pathname.split('/').filter(Boolean).pop() || url);
    } catch {
      return url;
    }
  };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

  // Protected (DRM) videos use Encrypted Media Extensions: never offer a button for them.
  const isProtected = (v) => !!v.mediaKeys;

  function eligible(v) {
    if (dismissed.has(v) || isProtected(v)) return false;
    const r = v.getBoundingClientRect();
    return r.width >= MIN_W && r.height >= MIN_H && getComputedStyle(v).visibility !== 'hidden';
  }

  function place(v) {
    const r = v.getBoundingClientRect();
    host.style.display = 'block';
    const w = btn.offsetWidth || 190;
    host.style.left = `${Math.max(4, Math.min(r.right - w - 10, innerWidth - w - 8))}px`;
    host.style.top = `${Math.max(4, r.top + 10)}px`;
  }

  function show(v) {
    if (!enabled) return;
    if (current !== v) panel.classList.remove('open');
    current = v;
    place(v);
    clearTimeout(hideTimer);
    hideTimer = setTimeout(maybeHide, 3000);
  }

  function maybeHide() {
    if (overUi || panel.classList.contains('open')) return;
    host.style.display = 'none';
  }

  function hide() {
    panel.classList.remove('open');
    host.style.display = 'none';
  }

  // on/off switch from the toolbar popup
  let enabled = true;
  chrome.storage.local.get({ videoButton: true }).then((s) => { enabled = s.videoButton; });
  chrome.storage.onChanged.addListener((c) => {
    if (!c.videoButton) return;
    enabled = c.videoButton.newValue;
    if (!enabled) hide();
  });

  // ---- find the video under the mouse / that starts playing ----
  let raf = 0;
  document.addEventListener('mousemove', (e) => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      for (const v of document.querySelectorAll('video')) {
        const r = v.getBoundingClientRect();
        if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom && eligible(v)) {
          show(v);
          return;
        }
      }
    });
  }, { passive: true });

  document.addEventListener('play', (e) => {
    if (e.target instanceof HTMLVideoElement && eligible(e.target)) show(e.target);
  }, true);

  addEventListener('scroll', () => { if (host.style.display === 'block' && current) place(current); }, { passive: true });
  addEventListener('resize', () => { if (host.style.display === 'block' && current) place(current); });

  host.addEventListener('mouseenter', () => { overUi = true; clearTimeout(hideTimer); });
  host.addEventListener('mouseleave', () => { overUi = false; hideTimer = setTimeout(maybeHide, 1500); });
  document.addEventListener('mousedown', (e) => { if (!e.composedPath().includes(host)) panel.classList.remove('open'); }, true);

  closeX.addEventListener('click', (e) => {
    e.stopPropagation();
    if (current) dismissed.add(current);
    hide();
  });

  // ---- the list of downloadable streams ----
  btn.addEventListener('click', async () => {
    if (panel.classList.contains('open')) return panel.classList.remove('open');
    panel.innerHTML = '<div class="msg">Looking for the video…</div>';
    panel.classList.add('open');

    let groups = [];
    try {
      groups = (await chrome.runtime.sendMessage({ type: 'blitz-list' })) || [];
    } catch {
      panel.innerHTML = '<div class="msg err">The extension was updated. Reload this page.</div>';
      return;
    }

    // The <video> element's own source, when it is a plain file (not a blob: stream).
    const src = current?.currentSrc;
    const known = new Set(groups.flatMap((g) => (g.options || []).map((o) => o.url)));
    if (src && /^https?:/i.test(src) && !known.has(src) && !/\.m3u8(\?|$)/i.test(src)) {
      groups.push({ title: 'Video file', options: [{ url: src, kind: 'file', label: nameOf(src), size: null }] });
    }

    if (!groups.length) {
      panel.innerHTML = `<div class="msg">No downloadable video found yet.<br>Play the video for a few seconds, then click again.
        <br><br><span class="meta">Copy-protected (DRM) videos can't be downloaded.</span></div>`;
      return;
    }

    // One section per stream/file group; inside it, one row per quality (best first).
    const options = [];
    panel.innerHTML = groups
      .map((g) => {
        const head = `<div class="group">${esc(g.title)}${g.duration ? ` · ${fmtDuration(g.duration)}` : ''}</div>`;
        if (g.problem) return head + `<div class="msg">${esc(g.problem)}</div>`;
        return (
          head +
          g.options
            .map((o, i) => {
              options.push(o);
              const meta = [o.size ? `≈ ${fmtSize(o.size)}` : '', o.note, i === 0 && g.options.length > 1 ? 'best' : ''].filter(Boolean).join(' · ');
              return `<button class="item" data-i="${options.length - 1}"><span class="name">${esc(o.label)}</span><span class="meta">${esc(meta || 'Download')}</span></button>`;
            })
            .join('')
        );
      })
      .join('');

    for (const el of panel.querySelectorAll('.item')) {
      el.addEventListener('click', async () => {
        const item = options[Number(el.dataset.i)];
        el.querySelector('.meta').textContent = 'Sending to Blitz…';
        const title = (top === self ? document.title : '') || '';
        const res = await chrome.runtime.sendMessage({ type: 'blitz-download', item, title: title.trim().slice(0, 120) });
        el.querySelector('.meta').innerHTML = res?.ok
          ? '<span class="ok">✓ Added to Blitz</span>'
          : `<span class="err">${esc(res?.error || 'Failed')}</span>`;
        if (res?.ok) setTimeout(hide, 1200);
      });
    }
  });
})();
