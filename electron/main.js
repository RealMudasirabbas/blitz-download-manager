// Blitz desktop app: window + tray + notifications around the same engine and UI.
import { app, BrowserWindow, Tray, Menu, Notification, shell, dialog, ipcMain, clipboard, nativeImage } from 'electron';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DownloadManager } from '../src/manager.js';
import { startServer } from '../src/app-server.js';
import { formatBytes } from '../src/util.js';
import { CATEGORIES } from '../src/categories.js';
import { expandPattern, hasPattern } from '../src/batch.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 9615; // fixed so the browser extension can find us
const APP_URL = `http://127.0.0.1:${PORT}`;
const icon = (name) => nativeImage.createFromPath(path.join(ROOT, 'build', name));

let win = null;
let tray = null;
let manager = null;
let quitting = false;
let shutdownDone = false;
let shuttingDown = false;
let whenDone = 'none'; // 'none' | 'shutdown' | 'sleep' (resets after it fires)
const appStart = Date.now();
const progressWindows = new Map();
const PROGRESS_SIZE = { large: [760, 540], small: [760, 330] };

/** IDM-style window for one download: status, speed limiter, completion options, connections. */
function openProgress(id) {
  const existing = progressWindows.get(id);
  if (existing && !existing.isDestroyed()) {
    existing.show();
    existing.focus();
    return;
  }
  const [w, h] = PROGRESS_SIZE.large;
  const pw = new BrowserWindow({
    width: w,
    height: h,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    title: 'Blitz',
    icon: icon('icon.png'),
    autoHideMenuBar: true,
    backgroundColor: '#12151b',
    webPreferences: { preload: path.join(ROOT, 'electron', 'preload.cjs'), contextIsolation: true, sandbox: true },
  });
  pw.removeMenu();
  pw.loadURL(`${APP_URL}/progress.html?id=${encodeURIComponent(id)}`);
  pw.on('closed', () => progressWindows.delete(id));
  pw.on('minimize', () => hideProgress(pw)); // minimizing sends the download to the tray, like IDM
  progressWindows.set(id, pw);
}

// ---- "Download File Info" popup (IDM-style), shown while the download already runs ----
const confirmWindows = new Map();
function openConfirm(id) {
  const existing = confirmWindows.get(id);
  if (existing && !existing.isDestroyed()) {
    existing.show();
    existing.focus();
    return;
  }
  const cw = new BrowserWindow({
    width: 600,
    height: 400,
    useContentSize: true,
    resizable: false,
    maximizable: false,
    minimizable: false,
    alwaysOnTop: true, // pops up over the browser, like IDM
    title: 'Download File Info',
    icon: icon('icon.png'),
    autoHideMenuBar: true,
    backgroundColor: '#12151b',
    webPreferences: { preload: path.join(ROOT, 'electron', 'preload.cjs'), contextIsolation: true, sandbox: true },
  });
  cw.removeMenu();
  cw.loadURL(`${APP_URL}/confirm.html?id=${encodeURIComponent(id)}`);
  cw.on('closed', () => {
    confirmWindows.delete(id);
    // Closed with the X without answering: same as Cancel (IDM does the same).
    if (manager.get(id)?.awaitingConfirm) manager.confirm(id, { action: 'cancel' }).catch(() => {});
  });
  confirmWindows.set(id, cw);
}

// ---- notifications ----
// level: 'important' = needs you (finished, failed, link expired, checksum mismatch)
//        'info'      = nice to know (verified, link refreshed, scheduler, files moved)
//        'always'    = safety or something you switched on yourself (shutdown countdown, clipboard offers)
// Setting (tray → Notifications): 'all' | 'important' (default) | 'off'.
function notify(level, title, body, onClick) {
  if (!Notification.isSupported()) return;
  const pref = manager?.settings.notifications ?? 'important';
  if (level !== 'always' && (pref === 'off' || (pref === 'important' && level === 'info'))) return;
  const n = new Notification({ title, body, icon: icon('icon.png') });
  if (onClick) n.on('click', onClick);
  n.show();
}

/** A one-time tip: shown once ever (remembered in settings), never again after that. */
function tipOnce(key, title, body) {
  const seen = manager.settings.tipsShown ?? {};
  if (seen[key]) return;
  manager.settings.tipsShown = { ...seen, [key]: true };
  manager.save();
  notify('important', title, body);
}

/** Hide a progress window; the download keeps running and stays reachable from the tray. */
function hideProgress(pw) {
  if (!pw || pw.isDestroyed()) return;
  pw.hide();
  tipOnce('hidden', 'Download hidden in the tray', 'It keeps downloading. Right-click the Blitz tray icon to bring it back.');
}

function showProgress(id) {
  const pw = progressWindows.get(id);
  if (pw && !pw.isDestroyed() && pw.isMinimized()) pw.restore();
  openProgress(id);
}

// ---- tray icon with a live progress bar drawn on it ----
let trayBase = null;
let trayBucket = null;
function trayImage(fraction) {
  const bucket = fraction == null ? null : Math.round(fraction * 20); // redraw in 5% steps
  if (bucket === trayBucket) return null;
  trayBucket = bucket;
  if (bucket == null) return trayBase;
  const { width: w, height: h } = trayBase.getSize();
  const px = Buffer.from(trayBase.toBitmap()); // BGRA on Windows
  const barH = Math.max(3, Math.round(h * 0.2));
  const filled = Math.round((w * bucket) / 20);
  for (let y = h - barH; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const [b, g, r] = x < filled ? [0x55, 0xc4, 0x2f] : [0x3a, 0x3a, 0x3a];
      px[i] = b; px[i + 1] = g; px[i + 2] = r; px[i + 3] = 255;
    }
  }
  return nativeImage.createFromBitmap(px, { width: w, height: h });
}

const shorten = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function trayLabel(d) {
  const s = d.snapshot();
  const pct = s.progress != null ? `${Math.floor(s.progress * 100)}%` : '…';
  const state = d.status === 'downloading' ? `${formatBytes(d.speed)}/s` : d.status;
  return `${pct}   ${shorten(d.filename || d.url, 40)}   (${state})`;
}

function runWhenDone() {
  const action = whenDone;
  whenDone = 'none';
  buildTrayMenu();
  if (action === 'shutdown') {
    // 60 s grace period; clicking the notification cancels it.
    const opts = { detached: true, stdio: 'ignore' };
    spawn('shutdown', ['/s', '/t', '60', '/c', 'Blitz: all downloads finished. Shutting down in 60 seconds.'], opts).unref();
    notify('always', 'Shutting down in 60 seconds', 'All downloads finished. Click here to cancel the shutdown.', () =>
      spawn('shutdown', ['/a'], opts).unref(),
    );
  } else if (action === 'sleep') {
    spawn('rundll32.exe', ['powrprof.dll,SetSuspendState', '0,1,0'], { detached: true, stdio: 'ignore' }).unref();
  }
}

// ---- clipboard watching (like IDM): copy a download link anywhere, Blitz offers to download it ----
const WATCH_EXT = new Set([
  ...Object.entries(CATEGORIES).flatMap(([cat, exts]) => (cat === 'Images' ? [] : exts)), // pictures are copied too often
  'm3u8',
  'mpd',
]);
function downloadLinkIn(text) {
  const t = String(text ?? '').trim();
  if (t.length > 2000 || !/^https?:\/\/\S+$/i.test(t)) return null; // exactly one link, nothing else
  try {
    const u = new URL(t);
    const ext = path.extname(decodeURIComponent(u.pathname)).slice(1).toLowerCase();
    return WATCH_EXT.has(ext) || hasPattern(t) ? u.href : null;
  } catch {
    return null;
  }
}
function watchClipboard() {
  let last = clipboard.readText(); // whatever was copied before Blitz started isn't offered
  const offered = new Set();
  setInterval(() => {
    if (manager.settings.watchClipboard === false) return;
    const text = clipboard.readText();
    if (text === last) return;
    last = text;
    const url = downloadLinkIn(text);
    if (!url || offered.has(url) || manager.downloads.some((d) => d.url === url)) return;
    offered.add(url);
    let name = url;
    try { name = decodeURIComponent(path.basename(new URL(url).pathname)); } catch {}
    // 'always': clipboard watching has its own on/off switch in the tray menu
    notify('always', 'Download with Blitz?', `${name}\nClick to start the download.`, () => {
      try {
        const urls = expandPattern(url);
        const confirm = urls.length === 1 && manager.settings.askBeforeDownload !== false; // file info popup
        for (const u of urls) manager.add({ url: u, confirm });
      } catch (e) {
        dialog.showErrorBox('Blitz', e.message);
      }
    });
  }, 1000);
}

// ---- start with Windows ----
// Like IDM, Blitz starts hidden in the tray when Windows starts. It's switched on at the first
// run; the user's choice is remembered in autostart.json, along with the exe path, so that a
// copy that has moved (for example, from the portable folder to the installed one) re-registers itself.
const autostartFile = () => path.join(app.getPath('userData'), 'autostart.json');
function readAutostart() {
  try {
    return JSON.parse(readFileSync(autostartFile(), 'utf8'));
  } catch {
    return null;
  }
}
function setAutostart(on) {
  app.setLoginItemSettings({ openAtLogin: on, args: ['--hidden'] });
  writeFileSync(autostartFile(), JSON.stringify({ enabled: on, path: process.execPath }));
}
function syncAutostart() {
  if (!app.isPackaged) return;
  const saved = readAutostart();
  if (!saved) setAutostart(true); // first run
  else if (saved.enabled && saved.path !== process.execPath) setAutostart(true); // exe moved
}

const findUrls =(text) => (String(text).match(/https?:\/\/[^\s"'<>]+/gi) ?? []);

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function addFromClipboard() {
  const urls = findUrls(clipboard.readText());
  if (!urls.length) {
    showWindow();
    dialog.showMessageBox(win, { type: 'info', message: 'No link found on the clipboard.', detail: 'Copy a download link first, then try again.' });
    return;
  }
  for (const url of urls) {
    try { manager.add({ url }); } catch {}
  }
  showWindow();
}

function createWindow(hidden) {
  win = new BrowserWindow({
    width: 1120,
    height: 700,
    minWidth: 720,
    minHeight: 420,
    title: 'Blitz',
    icon: icon('icon.png'),
    autoHideMenuBar: true,
    show: false,
    backgroundColor: '#12151b',
    webPreferences: { preload: path.join(ROOT, 'electron', 'preload.cjs'), contextIsolation: true, sandbox: true },
  });
  win.removeMenu();
  win.loadURL(APP_URL);
  win.once('ready-to-show', () => { if (!hidden) win.show(); });

  // Links the page tries to open go to the real browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (!url.startsWith(APP_URL)) e.preventDefault();
  });

  // Like IDM, closing the window keeps downloads running in the tray.
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    tipOnce('tray', 'Blitz is still running', 'Downloads continue in the background. Right-click the tray icon to quit.');
  });
}

function buildTrayMenu() {
  // Downloads running in the background: click one to bring its progress window back.
  const unfinished = manager.downloads.filter((d) => ['downloading', 'queued', 'paused', 'scheduled'].includes(d.status));
  const downloadItems = unfinished.length
    ? unfinished.slice(0, 10).map((d) => ({ label: trayLabel(d), click: () => showProgress(d.id) }))
    : [{ label: 'No downloads running', enabled: false }];
  if (unfinished.length > 10) downloadItems.push({ label: `…and ${unfinished.length - 10} more`, click: showWindow });

  const items = [
    ...downloadItems,
    { type: 'separator' },
    { label: 'Open Blitz', click: showWindow },
    { label: 'Add links from clipboard', click: addFromClipboard },
    { type: 'separator' },
    { label: 'Start all', click: () => manager.resumeAll() },
    { label: 'Stop all', click: () => manager.pauseAll() },
    {
      label: 'When all downloads finish',
      submenu: [
        ['none', 'Do nothing'],
        ['sleep', 'Put the computer to sleep'],
        ['shutdown', 'Shut down the computer'],
      ].map(([value, label]) => ({ label, type: 'radio', checked: whenDone === value, click: () => { whenDone = value; } })),
    },
    {
      label: 'Ask before downloading (file info popup)',
      type: 'checkbox',
      checked: manager.settings.askBeforeDownload !== false,
      click: (item) => {
        manager.settings.askBeforeDownload = item.checked;
        manager.save();
      },
    },
    {
      label: 'Notifications',
      submenu: [
        ['all', 'All'],
        ['important', 'Important only (finished, failed, problems)'],
        ['off', 'Off'],
      ].map(([value, label]) => ({
        label,
        type: 'radio',
        checked: (manager.settings.notifications ?? 'important') === value,
        click: () => {
          manager.settings.notifications = value;
          manager.save();
        },
      })),
    },
    {
      label: 'Watch clipboard for download links',
      type: 'checkbox',
      checked: manager.settings.watchClipboard !== false,
      click: (item) => {
        manager.settings.watchClipboard = item.checked;
        manager.save();
      },
    },
    {
      label: 'Show progress window for new downloads',
      type: 'checkbox',
      checked: manager.settings.showProgress !== false,
      click: (item) => {
        manager.settings.showProgress = item.checked; // off = new downloads start silently in the tray
        manager.save();
      },
    },
    { type: 'separator' },
  ];
  if (app.isPackaged) {
    items.push({
      label: 'Start with Windows',
      type: 'checkbox',
      checked: readAutostart()?.enabled ?? app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin,
      click: (item) => setAutostart(item.checked),
    });
  }
  items.push({ label: 'Quit Blitz', click: () => app.quit() });
  tray.setContextMenu(Menu.buildFromTemplate(items));
}

/** Tray tooltip, taskbar progress and completion pop-ups, driven by manager updates. */
function watchDownloads() {
  const lastStatus = new Map(manager.downloads.map((d) => [d.id, d.status]));
  let lastUi = 0;

  manager.on('update', () => {
    let changed = manager.downloads.length !== lastStatus.size;
    for (const d of manager.downloads) {
      const before = lastStatus.get(d.id);
      lastStatus.set(d.id, d.status);
      if (before !== d.status) changed = true;
      if (before === d.status || before === undefined && d.status !== 'downloading') continue;
      if (d.status === 'completed') {
        // Its progress window is open: you can already see it finished there.
        const pw = progressWindows.get(d.id);
        if (pw && !pw.isDestroyed() && pw.isVisible()) continue;
        notify('important', 'Download complete', `${d.filename}  (${formatBytes(d.size)})`, () => shell.showItemInFolder(d.filePath));
      } else if (d.status === 'error' && d.linkExpired) {
        // IDM's "Refresh download address", in one click: open the site, catch the next download.
        const pct = d.size ? Math.floor((d.downloaded / d.size) * 100) : null;
        notify(
          'important',
          'Download link expired',
          `${d.filename || d.url}\nClick here, then click the download button on the website again. Blitz will continue${pct ? ` from ${pct}%` : ''}.`,
          () => {
            manager.waitForLink(d.id);
            const page = d.snapshot().pageUrl || new URL(d.url).origin;
            if (/^https?:\/\//i.test(page)) shell.openExternal(page);
          },
        );
      } else if (d.status === 'error') {
        notify('important', 'Download failed', `${d.filename || d.url}\n${d.error}`, showWindow);
      }
    }

    // A finished download's hidden progress window is no longer needed.
    for (const d of manager.downloads) {
      const pw = progressWindows.get(d.id);
      if (d.status === 'completed' && pw && !pw.isDestroyed() && !pw.isVisible()) pw.close();
    }

    if (changed) {
      const ids = new Set(manager.downloads.map((d) => d.id));
      for (const id of lastStatus.keys()) if (!ids.has(id)) lastStatus.delete(id); // removed downloads
    }
    const now = Date.now();
    if (!changed && now - lastUi < 1000) return; // status changes show at once; progress once a second
    lastUi = now;
    refreshTray();
  });
}

/** Tooltip, icon progress bar, taskbar progress and the tray's download list. */
function refreshTray() {
  const active = manager.downloads.filter((d) => d.status === 'downloading');
  const speed = active.reduce((a, d) => a + d.speed, 0);
  const lines = active.length ? [`Blitz: ${active.length} downloading, ${formatBytes(speed)}/s`] : ['Blitz'];
  for (const d of active.slice(0, 3)) {
    const p = d.snapshot().progress;
    lines.push(`${p != null ? Math.floor(p * 100) + '%' : '…'} ${shorten(d.filename || 'starting…', 28)}`);
  }
  tray.setToolTip(lines.join('\n').slice(0, 127)); // Windows tooltip limit

  const sized = active.filter((d) => d.size);
  const total = sized.reduce((a, d) => a + d.size, 0);
  const fraction = total ? sized.reduce((a, d) => a + d.downloaded, 0) / total : null;
  const img = trayImage(active.length ? fraction ?? 0 : null);
  if (img) tray.setImage(img);
  if (win && !win.isDestroyed()) win.setProgressBar(fraction ?? (active.length ? 2 : -1)); // 2 = indeterminate

  buildTrayMenu();
}

/**
 * One-time upgrade from the app's old name (FastDL): carry over the download list, settings and
 * start-with-Windows choice, and remove the old startup entry so two copies don't both launch.
 */
function migrateFromFastDL() {
  const oldDir = path.join(app.getPath('appData'), 'FastDL');
  const newDir = app.getPath('userData');
  if (!existsSync(path.join(oldDir, 'state.json')) || existsSync(path.join(newDir, 'state.json'))) return;
  mkdirSync(newDir, { recursive: true });
  for (const f of ['state.json', 'autostart.json']) {
    if (existsSync(path.join(oldDir, f))) copyFileSync(path.join(oldDir, f), path.join(newDir, f));
  }
  app.setLoginItemSettings({ openAtLogin: false, name: 'com.fastdl.app' });
}

/**
 * One-time move from the old layout (Downloads\FastDL\<type> or Downloads\Blitz\<type>) to the
 * IDM-style one (Downloads\<type>). Runs before the queue starts, so nothing is being written.
 */
async function moveOldDownloadFolder() {
  const downloads = app.getPath('downloads');
  const current = path.resolve(manager.settings.downloadDir).toLowerCase();
  const old = ['FastDL', 'Blitz'].map((n) => path.join(downloads, n)).find((p) => p.toLowerCase() === current);
  if (!old) return; // the user picked their own folder: leave it alone
  manager.updateSettings({ downloadDir: downloads });
  try {
    const moved = await manager.relocateBase(old, downloads);
    if (moved) {
      notify('info', 'Downloads moved', `Blitz now saves straight into your Downloads folder (Video, Compressed, Programs…). ${moved} item(s) were moved from ${path.basename(old)}.`);
    }
  } catch (e) {
    dialog.showErrorBox('Blitz', `Some files could not be moved from ${old}:\n${e.message}`);
  }
}

async function main() {
  app.setAppUserModelId('com.blitz.app');
  await app.whenReady();
  migrateFromFastDL();

  manager = new DownloadManager({
    dataFile: path.join(app.getPath('userData'), 'state.json'),
    // Like IDM: straight into Downloads, sorted into Downloads\Video, Downloads\Compressed, ...
    defaults: { downloadDir: app.getPath('downloads'), maxConcurrent: 3, connections: 8 },
  });
  await manager.init({ startQueue: false });
  await moveOldDownloadFolder();
  manager.startQueue();

  try {
    await startServer({
      manager,
      port: PORT,
      openFile: (p) => shell.openPath(p),
      showInFolder: (p) => shell.showItemInFolder(p),
      openUrl: (u) => shell.openExternal(u),
      askBeforeDownload: () => manager.settings.askBeforeDownload !== false,
    });
  } catch (e) {
    dialog.showErrorBox(
      'Blitz could not start',
      e.code === 'EADDRINUSE'
        ? `Port ${PORT} is already in use. Close the other Blitz (for example "npm start" in a terminal) and try again.`
        : String(e?.message || e),
    );
    shutdownDone = true;
    app.exit(1);
    return;
  }

  ipcMain.handle('pick-folder', async (_e, current) => {
    const r = await dialog.showOpenDialog(win, { defaultPath: current || manager.settings.downloadDir, properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });

  syncAutostart();

  trayBase = icon('tray.png');
  tray = new Tray(trayBase);
  tray.setToolTip('Blitz');
  tray.on('click', showWindow);
  buildTrayMenu();

  ipcMain.on('open-progress', (_e, id) => { if (manager.get(id)) openProgress(id); });
  ipcMain.on('resize-progress', (e, size) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (w && PROGRESS_SIZE[size]) w.setContentSize(...PROGRESS_SIZE[size]);
  });

  // Like IDM: a progress window pops up for each download you start in this session.
  ipcMain.on('hide-progress', (e) => hideProgress(BrowserWindow.fromWebContents(e.sender)));
  manager.on('started', (d) => {
    // While the file info popup is open the download runs quietly: no progress window yet.
    if (d.awaitingConfirm) return;
    if (d.createdAt >= appStart && manager.settings.showProgress !== false) openProgress(d.id);
  });
  manager.on('needs-confirm', (d) => openConfirm(d.id));
  manager.on('confirmed', (d, action) => {
    if (action === 'start' && d.status !== 'completed' && manager.settings.showProgress !== false) openProgress(d.id);
    if (action === 'later' && !manager.settings.schedule.enabled) {
      notify(
        'info',
        'Saved for later',
        `${d.filename || 'The download'} keeps what it has so far. Turn on the Scheduler (main window) to choose when it continues, or press Start now.`,
        showWindow,
      );
    }
  });
  manager.on('refreshed', (d) => {
    const pct = d.size ? Math.floor((d.downloaded / d.size) * 100) : null;
    notify('info', 'Download link refreshed', `${d.filename || d.url}\nSame file confirmed. Continuing${pct ? ` from ${pct}%` : ''}.`);
  });
  manager.on('verified', (d) => {
    if (d.verify?.state === 'ok') {
      notify('info', 'File verified', `${d.filename} matches its ${d.checksum.algo.toUpperCase()} checksum.`);
    } else {
      notify('important', 'Checksum does not match', `${d.filename} may be corrupted or not the file the site published. Consider downloading it again.`, showWindow);
    }
  });
  manager.on('schedule', (action) => {
    const n = manager.downloads.filter((d) => (action === 'start' ? d.scheduled && d.status !== 'completed' : d.status === 'scheduled')).length;
    if (!n) return;
    notify(
      'info',
      action === 'start' ? 'Scheduler started downloads' : 'Scheduler paused downloads',
      action === 'start' ? `${n} scheduled download(s) are starting.` : `${n} download(s) will continue at the next scheduled time.`,
    );
  });
  manager.on('idle', (d) => { if (d.status === 'completed' && whenDone !== 'none') runWhenDone(); });

  createWindow(process.argv.includes('--hidden'));
  watchDownloads();
  watchClipboard();
  // Popups that were open when Blitz last closed: ask again.
  for (const d of manager.downloads) if (d.awaitingConfirm) openConfirm(d.id);

  // Links passed on the command line, e.g. Blitz.exe https://example.com/file.zip
  for (const url of findUrls(process.argv.slice(1).join(' '))) {
    try { manager.add({ url }); } catch {}
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', (_e, argv) => {
    for (const url of findUrls(argv.slice(1).join(' '))) {
      try { manager?.add({ url }); } catch {}
    }
    showWindow();
  });

  // Save progress before exiting so unfinished downloads resume next time.
  app.on('before-quit', (e) => {
    quitting = true;
    if (shutdownDone || !manager) return;
    e.preventDefault();
    if (shuttingDown) return;
    shuttingDown = true;
    manager.shutdown().finally(() => {
      shutdownDone = true;
      app.quit();
    });
  });

  app.on('window-all-closed', () => {}); // stay alive in the tray

  main().catch((e) => {
    dialog.showErrorBox('Blitz crashed', String(e?.stack || e));
    app.exit(1);
  });
}
