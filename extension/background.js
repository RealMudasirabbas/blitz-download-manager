const BASE = 'http://127.0.0.1:9615';

// Settings (changed from the toolbar popup). Both are ON unless the user turns them off.
const DEFAULTS = { capture: true, videoButton: true };
const getSettings = () => chrome.storage.local.get(DEFAULTS);

// ---------- context menus ----------
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'link', title: 'Download with Blitz', contexts: ['link'] });
    chrome.contextMenus.create({ id: 'media', title: 'Download this media with Blitz', contexts: ['video', 'audio', 'image'] });
  });
});

/**
 * Cookies the browser would send to `url`. Players embedded from another site keep their cookies
 * "partitioned" (stored per top-level site), so those are included for the tab's site too.
 */
async function cookiesFor(url, tabUrl) {
  const jar = new Map();
  try {
    for (const c of await chrome.cookies.getAll({ url })) jar.set(c.name, c.value);
  } catch {}
  try {
    const tabHost = tabUrl ? new URL(tabUrl).hostname : '';
    for (const c of await chrome.cookies.getAll({ url, partitionKey: {} })) {
      const site = c.partitionKey?.topLevelSite;
      if (!site) continue;
      const siteHost = new URL(site).hostname;
      if (tabHost === siteHost || tabHost.endsWith('.' + siteHost)) jar.set(c.name, c.value); // this tab's partition
    }
  } catch {} // older Chrome without partitioned-cookie support
  return [...jar].map(([n, v]) => `${n}=${v}`).join('; ');
}

async function sendToBlitz(url, referrer, extra = {}, tabUrl = referrer) {
  if (!/^https?:/i.test(url)) return { ok: false, error: 'Not a web link' };
  const headers = {};
  const cookie = await cookiesFor(url, tabUrl);
  if (cookie) headers.Cookie = cookie;
  if (referrer) {
    headers.Referer = referrer;
    try { headers.Origin = new URL(referrer).origin; } catch {}
  }
  headers['User-Agent'] = navigator.userAgent;
  try {
    const res = await fetch(`${BASE}/api/downloads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, headers, ...extra }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || (data.errors || []).join(', ') || `HTTP ${res.status}`);
    flash('OK', '#2fb36b');
    return { ok: true };
  } catch (e) {
    flash('OFF', '#d93a3a');
    return { ok: false, error: e instanceof TypeError ? 'Blitz is not running. Start the Blitz app first.' : e.message };
  }
}

function flash(text, color) {
  chrome.action.setBadgeBackgroundColor({ color });
  chrome.action.setBadgeText({ text });
  setTimeout(() => chrome.action.setBadgeText({ text: '' }), 2500);
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'link') sendToBlitz(info.linkUrl, tab?.url);
  else if (info.menuItemId === 'media') sendToBlitz(info.srcUrl, tab?.url);
});

// ---------- take over browser downloads, like IDM ----------
// onDeterminingFilename runs before Chrome shows its "Save as" dialog or download bubble,
// so a captured download never visibly starts in the browser. If Blitz isn't running,
// we let the browser carry on normally.
async function capture(item) {
  const { capture: on } = await getSettings();
  if (!on) return false;
  const url = item.finalUrl || item.url;
  if (!/^https?:/i.test(url) || url.startsWith(BASE)) return false; // blob:/data: links can't be re-fetched
  if (item.byExtensionId && item.byExtensionId !== chrome.runtime.id) return false; // another extension's download
  const res = await sendToBlitz(url, item.referrer);
  if (!res.ok) return false;
  await chrome.downloads.cancel(item.id).catch(() => {});
  chrome.downloads.erase({ id: item.id }).catch(() => {});
  return true;
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  capture(item)
    .catch(() => false)
    .then((taken) => {
      try { suggest(); } catch {} // must always answer; harmless after cancel
      return taken;
    });
  return true; // we answer asynchronously
});

// ---------- video sniffer: remember media each tab loads ----------
// YouTube is deliberately excluded: its streams are protected and downloading breaks its terms.
const SKIP_HOSTS = /(^|\.)(googlevideo\.com|youtube\.com|youtube-nocookie\.com|ytimg\.com)$/i;
const MEDIA_EXT = /\.(mp4|webm|mkv|mov|m4v|flv|avi|mp3|m4a|ogg|opus|wav|flac|m3u8)(\?|$)/i;
const SEGMENT = /\.(ts|m4s|m4f|m4v_\d+|cmfv|cmfa)(\?|$)/i;
const RANGE_PARAMS = ['range', 'bytestart', 'byteend', 'start', 'end'];
const MAX_PER_TAB = 30;

const key = (tabId) => `tab:${tabId}`;

async function getMedia(tabId) {
  return (await chrome.storage.session.get(key(tabId)))[key(tabId)] ?? [];
}

function cleanUrl(u) {
  try {
    const url = new URL(u);
    for (const p of RANGE_PARAMS) url.searchParams.delete(p);
    return url.href;
  } catch {
    return u;
  }
}

chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    if (d.tabId < 0 || d.statusCode >= 400) return;
    let host;
    try { host = new URL(d.url).hostname; } catch { return; }
    if (SKIP_HOSTS.test(host)) return;

    const h = {};
    for (const x of d.responseHeaders ?? []) h[x.name.toLowerCase()] = x.value ?? '';
    const ct = (h['content-type'] || '').toLowerCase();
    // "m3u8" anywhere in the address (…/m3u8/…, playlist.m3u8.txt, ?format=m3u8): playlists found
    // only by their content are reported by page-hook.js instead.
    const isHls = ct.includes('mpegurl') || /m3u8/i.test(d.url);
    // The frame that asked for it: video hosts often only serve the player that embeds them.
    const referer = d.initiator && /^https?:/.test(d.initiator) ? d.initiator + '/' : undefined;
    if (ct.includes('dash+xml') || /\.mpd(\?|$)/i.test(d.url)) {
      saveMedia(d.tabId, { url: cleanUrl(d.url), kind: 'dash', size: null, type: 'dash', referer, time: Date.now() });
      return;
    }
    if (!isHls) {
      const isMedia = /^(video|audio)\//.test(ct) || (d.type === 'media' && MEDIA_EXT.test(d.url));
      if (!isMedia) return;
      if (SEGMENT.test(d.url) || ct === 'video/mp2t' || ct.includes('iso.segment')) return; // a piece of a stream
    }
    let size = null;
    const total = /\/(\d+)$/.exec(h['content-range'] || '');
    if (total) size = Number(total[1]);
    else if (h['content-length'] && d.statusCode === 200) size = Number(h['content-length']);
    if (!isHls && size !== null && size < 200 * 1024) return; // too small to be a real video

    const url = cleanUrl(d.url);
    const item = { url, kind: isHls ? 'hls' : 'file', size, type: ct.split(';')[0], referer, time: Date.now() };
    saveMedia(d.tabId, item);
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other', 'object'] },
  ['responseHeaders'],
);

let queue = Promise.resolve();
function saveMedia(tabId, item) {
  queue = queue.then(async () => {
    const list = await getMedia(tabId);
    const existing = list.find((x) => x.url === item.url);
    if (existing) {
      existing.size ??= item.size;
      existing.time = item.time;
      // prefer the player frame's full address (page-hook) over just its origin (webRequest)
      if (item.referer && item.referer.length > (existing.referer?.length ?? 0)) existing.referer = item.referer;
      if (item.text && !existing.text) {
        existing.text = item.text;
        delete existing.info; // inspect again, now from the text the player got
      }
    } else {
      list.push(item);
      if (list.length > MAX_PER_TAB) list.shift();
    }
    await chrome.storage.session.set({ [key(tabId)]: list });
    chrome.tabs.sendMessage(tabId, { type: 'blitz-media', count: list.length }).catch(() => {});
  });
}

// forget a tab's media when it navigates away or closes
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === 'loading' && info.url) chrome.storage.session.remove(key(tabId));
});
chrome.tabs.onRemoved.addListener((tabId) => chrome.storage.session.remove(key(tabId)));

// ---------- quality choices (like IDM's 1080p / 720p / ... menu) ----------
const attr = (line, name) => {
  const m = new RegExp(`(?:^|[:,])${name}=("([^"]*)"|[^,]*)`).exec(line);
  return m ? (m[2] ?? m[1]) : null;
};
const qualityLabel = (h) => (h >= 2160 ? '2160p (4K)' : h >= 1440 ? '1440p (2K)' : `${h}p`);

async function fetchText(url) {
  const res = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return { text: await res.text(), url: res.url || url };
}

/** Length and protection of one media playlist. */
function mediaInfo(text) {
  let duration = 0;
  for (const m of text.matchAll(/#EXTINF:\s*([\d.]+)/g)) duration += Number(m[1]);
  const encrypted = /#EXT-X-KEY:(?![^\n]*METHOD=NONE)/.test(text);
  return { duration, encrypted, live: !text.includes('#EXT-X-ENDLIST') };
}

/** Read an HLS playlist: its qualities (if it's a master playlist), length, and whether it's protected. */
async function inspectHls(url, knownText) {
  try {
    // Prefer the playlist exactly as the site's player received it: fetching it again from here
    // is often refused by video hosts.
    const { text, url: base } = knownText ? { text: knownText, url } : await fetchText(url);
    if (!text.trimStart().startsWith('#EXTM3U')) return { error: true };
    if (!text.includes('#EXT-X-STREAM-INF')) return { master: false, ...mediaInfo(text) };

    const lines = text.split(/\r?\n/).map((l) => l.trim());
    const separateAudio = new Set();
    for (const l of lines) {
      if (l.startsWith('#EXT-X-MEDIA') && attr(l, 'TYPE') === 'AUDIO' && attr(l, 'URI')) separateAudio.add(attr(l, 'GROUP-ID'));
    }
    const byHeight = new Map();
    lines.forEach((l, i) => {
      if (!l.startsWith('#EXT-X-STREAM-INF')) return;
      const uri = lines.slice(i + 1).find((x) => x && !x.startsWith('#'));
      if (!uri) return;
      const res = attr(l, 'RESOLUTION');
      const height = res ? Number(res.split('x')[1]) : 0;
      const bandwidth = Number(attr(l, 'AVERAGE-BANDWIDTH') || attr(l, 'BANDWIDTH')) || 0;
      const v = { url: new URL(uri, base).href, height, bandwidth, videoOnly: separateAudio.has(attr(l, 'AUDIO')) };
      const key = height || `bw${bandwidth}`;
      if (!byHeight.has(key) || byHeight.get(key).bandwidth < bandwidth) byHeight.set(key, v);
    });
    const variants = [...byHeight.values()].sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
    // All qualities share the same length: read it once from the best one.
    let info = { duration: 0, encrypted: false, live: false };
    try {
      if (variants[0]) info = mediaInfo((await fetchText(variants[0].url)).text);
    } catch {
      // the host refused us: still list the qualities, just without sizes
    }
    return { master: true, variants, ...info };
  } catch {
    return { error: true };
  }
}

/** Read a DASH manifest: its video qualities, length, and whether it is protected or live. */
async function inspectDash(url, knownText) {
  try {
    const { text } = knownText ? { text: knownText } : await fetchText(url);
    if (!/<MPD[\s>]/i.test(text)) return { error: true };
    if (/<ContentProtection/i.test(text)) return { problem: 'This video is copy-protected and cannot be downloaded.' };
    if (/type\s*=\s*"dynamic"/i.test(text)) return { problem: 'Live streams cannot be downloaded.' };
    const d = /mediaPresentationDuration\s*=\s*"PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?"/i.exec(text);
    const duration = d ? Number(d[1] || 0) * 3600 + Number(d[2] || 0) * 60 + Number(d[3] || 0) : 0;
    const byHeight = new Map();
    let audioBandwidth = 0;
    for (const m of text.matchAll(/<Representation\b([^>]*)>/gi)) {
      const a = m[1];
      const height = Number(/\bheight\s*=\s*"(\d+)"/i.exec(a)?.[1] || 0);
      const bandwidth = Number(/\bbandwidth\s*=\s*"(\d+)"/i.exec(a)?.[1] || 0);
      if (height) {
        if ((byHeight.get(height)?.bandwidth ?? -1) < bandwidth) byHeight.set(height, { height, bandwidth });
      } else if (/audio/i.test(a) || /audioSamplingRate/i.test(a)) {
        audioBandwidth = Math.max(audioBandwidth, bandwidth);
      }
    }
    return { duration, audioBandwidth, qualities: [...byHeight.values()].sort((a, b) => b.height - a.height) };
  } catch {
    return { error: true };
  }
}

/**
 * Turn what the page loaded into groups of choices for the in-page panel:
 * [{ title, duration?, problem?, options: [{ url, kind, label, size?, note? }] }]
 */
async function buildChoices(tabId) {
  const list = await getMedia(tabId);
  let changed = false;
  for (const it of list) {
    if (it.kind === 'hls' && it.info === undefined) {
      it.info = await inspectHls(it.url, it.text);
      changed = true;
    }
  }
  if (changed) await chrome.storage.session.set({ [key(tabId)]: list });

  // The player also loads the one quality it is playing; that's listed under its master instead.
  const fromMaster = new Set(list.flatMap((it) => (it.info?.master ? it.info.variants.map((v) => v.url) : [])));
  const groups = [];
  const files = [];
  // Newest first: sites that switch episodes without reloading the page keep the older episodes'
  // (by now expired) streams in the list too, and the one playing now should be the first choice.
  for (const it of [...list].sort((a, b) => (b.time ?? 0) - (a.time ?? 0))) {
    if (it.kind === 'dash') {
      if (it.info === undefined) {
        it.info = await inspectDash(it.url, it.text);
        await chrome.storage.session.set({ [key(tabId)]: list });
      }
      const info = it.info;
      if (info.error) {
        // couldn't read it from here (host refused us): still offer it, Blitz will try with the player's details
        groups.push({ title: 'Video stream', options: [{ url: it.url, kind: 'dash', label: 'Video (best quality)', referer: it.referer }] });
        continue;
      }
      if (info.problem) {
        groups.push({ title: 'Video stream', problem: info.problem });
        continue;
      }
      groups.push({
        title: 'Video stream',
        duration: info.duration || null,
        options: (info.qualities.length ? info.qualities : [{ height: 0, bandwidth: 0 }]).map((q) => ({
          url: it.url,
          kind: 'dash',
          referer: it.referer,
          quality: q.height || null,
          label: q.height ? qualityLabel(q.height) : 'Video',
          size: q.bandwidth && info.duration ? Math.round(((q.bandwidth + info.audioBandwidth) / 8) * info.duration) : null,
        })),
      });
    } else if (it.kind === 'hls') {
      if (fromMaster.has(it.url)) continue;
      const info = it.info ?? {};
      if (info.error) {
        // couldn't read it from here (host refused us): still offer it, Blitz will try with the player's details
        groups.push({ title: 'Video stream', options: [{ url: it.url, kind: 'hls', label: 'Video (best quality)', referer: it.referer }] });
        continue;
      }
      if (info.encrypted) {
        groups.push({ title: 'Video stream', problem: 'This video is copy-protected and cannot be downloaded.' });
        continue;
      }
      if (info.live) {
        groups.push({ title: 'Live stream', problem: 'Live streams cannot be downloaded.' });
        continue;
      }
      // Blitz gets the master playlist plus the wanted height, so it can also fetch the
      // separate sound track when the site splits it out (Blitz joins them with FFmpeg).
      const options = info.master
        ? info.variants.map((v) => ({
            url: it.url,
            kind: 'hls',
            referer: it.referer,
            quality: v.height || null,
            label: v.height ? qualityLabel(v.height) : `${Math.round(v.bandwidth / 1000)} kbps`,
            size: v.bandwidth && info.duration ? Math.round((v.bandwidth / 8) * info.duration) : null,
          }))
        : [{ url: it.url, kind: 'hls', label: 'Video', size: null, referer: it.referer }];
      groups.push({ title: 'Video stream', duration: info.duration || null, options });
    } else {
      let p = it.url;
      try { p = decodeURIComponent(new URL(it.url).pathname); } catch {}
      const q = /(?:^|[^\d])(2160|1440|1080|720|540|480|360|240)p?(?:[^\d]|$)/i.exec(p);
      files.push({
        url: it.url,
        kind: 'file',
        referer: it.referer,
        label: q ? qualityLabel(Number(q[1])) : (it.type || 'video').replace(/^(video|audio)\//, '').toUpperCase(),
        size: it.size,
      });
    }
  }
  if (files.length) {
    files.sort((a, b) => (b.size || 0) - (a.size || 0));
    groups.push({ title: files.length > 1 ? 'Video files' : 'Video file', options: files });
  }
  return groups;
}

// ---------- messages from the in-page "Download this video" button ----------
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  const tabId = sender.tab?.id;
  if (msg.type === 'blitz-list') {
    buildChoices(tabId).then(reply, () => reply([]));
    return true;
  }
  if (msg.type === 'blitz-download') {
    const { item, title } = msg;
    const extra = { kind: item.kind, quality: item.quality || undefined };
    // Streams have no file name of their own: use the page title plus the chosen quality.
    const stream = item.kind === 'hls' || item.kind === 'dash';
    if (stream && title) extra.filename = /^(Video|Video \(best quality\))$/.test(item.label || 'Video') ? title : `${title} ${item.label.split(' ')[0]}`;
    // Pass along the playlists exactly as the site's player received them: some hosts allow each
    // playlist address to be loaded only once, so Blitz shouldn't need to load them again.
    getMedia(tabId)
      .then((list) => {
        if (!stream) return;
        const playlists = {};
        let total = 0;
        for (const it of list) {
          if (!it.text || (total += it.text.length) > 3_000_000) continue;
          playlists[it.url] = it.text;
        }
        if (Object.keys(playlists).length) extra.playlists = playlists;
      })
      .catch(() => {})
      // Referer: the frame whose player loaded it (embedded video hosts check this), else the page.
      .then(() => sendToBlitz(item.url, item.referer || sender.url || sender.tab?.url, extra, sender.tab?.url))
      .then(reply);
    return true;
  }
  if (msg.type === 'blitz-playlist') {
    // A playlist page-hook.js recognised by its content, as the player received it.
    let host = '';
    try { host = new URL(msg.url).hostname; } catch { return; }
    if (SKIP_HOSTS.test(host) || tabId == null) return;
    const text = typeof msg.text === 'string' && msg.text.length <= 300_000 ? msg.text : undefined;
    saveMedia(tabId, {
      url: msg.url,
      kind: msg.kind === 'dash' ? 'dash' : 'hls',
      size: null,
      type: msg.kind,
      referer: msg.page || sender.url,
      text,
      time: Date.now(),
    });
  }
});
