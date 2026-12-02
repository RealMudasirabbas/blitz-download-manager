import { EventEmitter } from 'node:events';
import { readFile, writeFile, rename, mkdir, unlink, readdir, rmdir, stat, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { Download } from './downloader.js';
import { HlsDownload, isHlsUrl } from './hls.js';
import { DashDownload, isDashUrl } from './dash.js';
import { RateLimiter } from './limiter.js';
import { normalizeSchedule, scheduleAction } from './scheduler.js';
import { parseChecksum } from './checksum.js';
import { PART_EXT, uniquePath } from './util.js';
import { CATEGORIES, OTHER } from './categories.js';

const CATEGORY_NAMES = [...Object.keys(CATEGORIES), OTHER];

const ALLOWED_HEADERS = ['cookie', 'referer', 'user-agent', 'origin'];
const ON_COMPLETE = ['none', 'open', 'folder'];

const create = (o) => (o.kind === 'hls' ? new HlsDownload(o) : o.kind === 'dash' ? new DashDownload(o) : new Download(o));
const kindOf = (kind, url) =>
  kind === 'hls' || isHlsUrl(url) ? 'hls' : kind === 'dash' || isDashUrl(url) ? 'dash' : 'file';

/** Owns the list of downloads, the queue (max concurrent), and persistence to disk. */
export class DownloadManager extends EventEmitter {
  constructor({ dataFile, defaults }) {
    super();
    this.dataFile = dataFile;
    this.settings = { ...defaults };
    this.settings.speedLimit ??= 0; // global, bytes/s
    this.settings.sortByType ??= true; // save into Video / Music / ... sub-folders, like IDM
    this.settings.schedule = normalizeSchedule(this.settings.schedule);
    this.scheduleState = { active: false, lastStartDay: null };
    this.downloads = [];
    this.globalLimiter = new RateLimiter(0);
    this._saving = Promise.resolve();
  }

  /** Load saved state and start. `startQueue: false` holds the queue (e.g. to move files first). */
  async init({ startQueue = true } = {}) {
    try {
      const data = JSON.parse(await readFile(this.dataFile, 'utf8'));
      Object.assign(this.settings, data.settings);
      this.settings.schedule = normalizeSchedule(this.settings.schedule);
      Object.assign(this.scheduleState, data.scheduleState);
      for (const o of data.downloads ?? []) {
        if (o.status === 'downloading') o.status = 'queued'; // was interrupted: carry on
        if (o.verify?.state === 'checking') o.verify = null; // app closed mid-check
        this._attach(create(o));
      }
    } catch (e) {
      if (e.code !== 'ENOENT') console.warn('Could not read saved state:', e.message);
    }
    this.globalLimiter.setRate(this.settings.speedLimit);
    this._autosave = setInterval(() => {
      if (this.downloads.some((d) => d.status === 'downloading')) this.save();
    }, 3000);
    this._autosave.unref();
    this._scheduler = setInterval(() => this.checkSchedule(), 15_000);
    this._scheduler.unref();
    this._holding = !startQueue;
    if (startQueue) this.startQueue();
  }

  /** Start (or release a held) queue. */
  startQueue() {
    this._holding = false;
    this.checkSchedule();
    this.pump();
  }

  /**
   * Move everything Blitz saved under `oldBase` to the same place under `newBase`
   * (e.g. Downloads\FastDL\Video\x.mkv -> Downloads\Video\x.mkv): finished files, partial
   * downloads (progress kept), and any other files left there. Then removes the emptied folders.
   * Call it before the queue starts, while nothing is downloading.
   */
  async relocateBase(oldBase, newBase) {
    oldBase = path.resolve(oldBase);
    newBase = path.resolve(newBase);
    const under = (p) => !!p && path.resolve(p).toLowerCase().startsWith(oldBase.toLowerCase() + path.sep);
    const mapped = (p) => path.join(newBase, path.relative(oldBase, path.resolve(p)));
    let moved = 0;
    for (const d of this.downloads) {
      if (d.status === 'downloading') continue; // never move a file that's being written
      if (d.filePath && under(d.filePath)) {
        const status = d.status;
        await d.moveTo(mapped(path.dirname(d.filePath)), d.filename);
        if (d.status !== status) d.status = status; // moving must not change queued/paused/etc.
        moved++;
      }
      if (under(d.dir) || path.resolve(d.dir).toLowerCase() === oldBase.toLowerCase()) d.dir = mapped(d.dir);
    }
    // Anything else left in the old folder (files not in the list) goes along too.
    const walk = async (dir) => {
      let entries = [];
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          await walk(p);
          await rmdir(p).catch(() => {}); // only succeeds when empty
        } else {
          const target = await uniquePath(path.dirname(mapped(p)), e.name);
          await mkdir(path.dirname(target), { recursive: true });
          try {
            await rename(p, target);
          } catch (err) {
            if (err.code !== 'EXDEV') throw err;
            await copyFile(p, target);
            await unlink(p);
          }
          moved++;
        }
      }
    };
    if (await stat(oldBase).catch(() => null)) {
      await walk(oldBase);
      await rmdir(oldBase).catch(() => {});
    }
    this.save();
    this.emit('update');
    return moved;
  }

  /** Run the scheduler once (called on a timer; `now` is injectable for tests). */
  async checkSchedule(now = new Date()) {
    const action = scheduleAction(this.settings.schedule, now, this.scheduleState);
    if (!action) return null;
    if (action === 'start') {
      for (const d of this.downloads) {
        if (d.status === 'scheduled') {
          d.scheduled = true;
          d.status = 'queued';
        }
      }
      this.pump();
    } else {
      // stop time: put the scheduler's downloads back to wait for the next window
      const mine = this.downloads.filter((d) => d.scheduled && ['downloading', 'queued'].includes(d.status));
      await Promise.all(mine.map((d) => d.pause()));
      for (const d of mine) d.status = 'scheduled';
    }
    this.save();
    this.emit('update');
    this.emit('schedule', action);
    return action;
  }

  _attach(d) {
    d.reservedPaths = () =>
      new Set(
        this.downloads
          .filter((x) => x !== d && x.filePath && x.status !== 'completed')
          .map((x) => x.filePath.toLowerCase()),
      );
    d.globalLimiter = this.globalLimiter;
    d.folderFor = (cat) => this.settings.categoryDirs?.[cat] || path.join(d.dir, cat);
    let lastStatus = d.status;
    d.on('change', () => {
      const prev = lastStatus;
      lastStatus = d.status;
      this.save();
      this.emit('update');
      if (prev !== d.status) {
        if (d.status === 'downloading') this.emit('started', d);
        if (d.status === 'completed') this.emit('completed', d);
        if (d.status === 'error') this.emit('failed', d);
        if (d.status !== 'downloading') {
          this.pump();
          if (!this.downloads.some((x) => x.status === 'downloading' || x.status === 'queued')) this.emit('idle', d);
        }
      }
    });
    d.on('progress', () => this.emit('update'));
    d.on('verified', () => this.emit('verified', d));
    this.downloads.push(d);
  }

  get(id) {
    return this.downloads.find((d) => d.id === id);
  }

  list() {
    const waiting = this._waitingId();
    return this.downloads.map((d) => ({ ...d.snapshot(), waitingForLink: d.id === waiting }));
  }

  static parseUrl(url) {
    let parsed;
    try {
      parsed = new URL(String(url).trim());
    } catch {
      throw new Error(`Not a valid URL: ${url}`);
    }
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Only http and https links are supported');
    return parsed.href;
  }

  static cleanHeaders(headers) {
    const clean = {};
    for (const [k, v] of Object.entries(headers ?? {})) {
      if (ALLOWED_HEADERS.includes(k.toLowerCase()) && typeof v === 'string' && v) clean[k] = v;
    }
    return clean;
  }

  /** Keep only http(s) URL -> playlist text pairs, at most 4 MB in total. */
  static cleanPlaylists(playlists) {
    if (!playlists || typeof playlists !== 'object') return null;
    const out = {};
    let total = 0;
    for (const [u, text] of Object.entries(playlists)) {
      if (!/^https?:\/\//i.test(u) || typeof text !== 'string') continue;
      if ((total += text.length) > 4_000_000) break;
      out[u] = text;
    }
    return Object.keys(out).length ? out : null;
  }

  /** Move a download (finished or not) to another folder/name; its state is kept. */
  async move(id, { dir, filename } = {}) {
    const d = this.get(id);
    if (!d) throw new Error('Download not found');
    if (!dir) throw new Error('No folder given');
    const status = d.status;
    await d.moveTo(dir, filename || d.filename); // pauses it while moving
    if (status === 'downloading' || status === 'queued') this.resume(id);
    else if (d.status !== status) d._setStatus(status);
    this.save();
    this.emit('update');
    return d;
  }

  // ---- "Download File Info" popup answers ----

  /**
   * The user answered the popup. action: 'start' | 'later' | 'cancel'. A different folder or
   * name moves what was already downloaded in the background; nothing is lost.
   */
  async confirm(id, { action, dir, filename } = {}) {
    const d = this.get(id);
    if (!d) throw new Error('Download not found');
    d.awaitingConfirm = false;
    if (action === 'cancel') {
      await this.remove(id); // also deletes the partial file
      this.emit('confirmed', d, action);
      return null;
    }
    const curDir = d.filePath ? path.dirname(d.filePath) : d.dir;
    const wantDir = dir ? path.resolve(dir) : curDir;
    const changed = wantDir.toLowerCase() !== path.resolve(curDir).toLowerCase() || (filename && filename !== d.filename);
    if (changed) await d.moveTo(wantDir, filename || d.filename); // pauses it while moving
    if (action === 'later') {
      await d.pause();
      if (d.status !== 'completed') {
        d.scheduled = false;
        d._setStatus('scheduled'); // waits for the scheduler, progress kept
      }
    } else if (['paused', 'error'].includes(d.status)) {
      this.resume(id); // was paused for the move: carry on
    }
    this.save();
    this.emit('update');
    this.emit('confirmed', d, action);
    return d;
  }

  // ---- "Refresh link" (IDM's "Refresh download address") ----

  /** Give a stalled/expired download a new link; it continues from where it stopped. */
  async refresh(id, { url, headers }) {
    const d = this.get(id);
    if (!d) throw new Error('Download not found');
    const href = DownloadManager.parseUrl(url);
    const fresh = DownloadManager.cleanHeaders(headers);
    await d.refreshLink(href, Object.keys(fresh).length ? fresh : d.headers); // throws if it's a different file
    if (this._waitingId() === id) this.pendingRefresh = null;
    this.save();
    this.resume(id);
    this.emit('refreshed', d);
    this.emit('update');
    return d;
  }

  /** The user went back to the website: the next matching link that arrives refreshes this download. */
  waitForLink(id) {
    if (!this.get(id)) throw new Error('Download not found');
    this.pendingRefresh = { id, until: Date.now() + 15 * 60_000 };
    this.emit('update');
  }

  cancelWaitForLink() {
    this.pendingRefresh = null;
    this.emit('update');
  }

  _waitingId() {
    const p = this.pendingRefresh;
    if (p && p.until < Date.now()) this.pendingRefresh = null;
    return this.pendingRefresh?.id ?? null;
  }

  /**
   * Called for every new link (from the browser extension or the Add dialog): if a download is
   * waiting for a fresh link and this one is the same file, refresh it instead of adding a duplicate.
   * Returns the refreshed download, or null if the link should be added normally.
   */
  async takeAsRefresh(url, headers) {
    const id = this._waitingId();
    if (!id) return null;
    try {
      return await this.refresh(id, { url, headers });
    } catch {
      return null; // a different file: keep waiting, add this one as a normal download
    }
  }

  add({ url, dir, connections, filename, headers, kind, speedLimit, onComplete, later, checksum, quality, confirm, playlists }) {
    const href = DownloadManager.parseUrl(url);
    const parsed = new URL(href);
    const cleanHeaders = DownloadManager.cleanHeaders(headers);
    const d = create({
      kind: kindOf(kind, parsed.href),
      quality: Number(quality) || null, // stream quality wanted, e.g. 1080
      playlists: DownloadManager.cleanPlaylists(playlists), // the player's own copies (single-use playlist links)
      url: parsed.href,
      dir: dir || this.settings.downloadDir,
      connections: connections || this.settings.connections,
      filename: filename || null,
      headers: cleanHeaders,
      speedLimit,
      onComplete: ON_COMPLETE.includes(onComplete) ? onComplete : 'none',
      autoSort: !dir && this.settings.sortByType !== false, // a folder chosen by hand is used as-is
      status: later ? 'scheduled' : 'queued', // "Download later": wait for the scheduler
      checksum: checksum ? parseChecksum(checksum) : null, // throws on nonsense, before anything starts
    });
    // "Ask first": the file info popup opens, and meanwhile the download already runs (like IDM),
    // so clicking Start later continues from wherever it got to.
    d.awaitingConfirm = !!confirm && !later;
    this._attach(d);
    if (d.awaitingConfirm) this.emit('needs-confirm', d);
    this.save();
    this.emit('update');
    this.pump();
    return d;
  }

  /** Start queued downloads until the concurrency limit is reached. */
  pump() {
    if (this._stopping || this._holding) return;
    let active = this.downloads.filter((d) => d.status === 'downloading').length;
    for (const d of this.downloads) {
      if (active >= this.settings.maxConcurrent) break;
      if (d.status === 'queued') {
        d.start();
        active++;
      }
    }
  }

  async pause(id) {
    await this.get(id)?.pause();
  }

  resume(id) {
    const d = this.get(id);
    if (d && ['paused', 'error', 'scheduled'].includes(d.status)) {
      d.error = null;
      d.scheduled = false; // started by hand: the scheduler's stop time leaves it alone
      d._setStatus('queued');
    }
    this.pump();
  }

  /** Per-download options: speed limit (bytes/s, 0 = none) and what to do when finished. */
  setOptions(id, { speedLimit, onComplete }) {
    const d = this.get(id);
    if (!d) return null;
    if (ON_COMPLETE.includes(onComplete)) d.onComplete = onComplete;
    if (speedLimit !== undefined) d.setSpeedLimit(speedLimit);
    this.save();
    this.emit('update');
    return d;
  }

  /** Check a finished download against a checksum the user pasted. */
  async verify(id, checksum) {
    const d = this.get(id);
    if (!d) throw new Error('Download not found');
    if (d.status !== 'completed') throw new Error('The download has not finished yet');
    return d.verifyChecksum(parseChecksum(checksum));
  }

  async pauseAll() {
    await Promise.all(this.downloads.filter((d) => ['downloading', 'queued'].includes(d.status)).map((d) => d.pause()));
  }

  resumeAll() {
    for (const d of this.downloads) {
      if (d.status === 'paused' || d.status === 'error') {
        d.error = null;
        d.status = 'queued';
      }
    }
    this.save();
    this.emit('update');
    this.pump();
  }

  async remove(id, deleteFile = false) {
    const d = this.get(id);
    if (!d) return;
    await d.pause();
    this.downloads = this.downloads.filter((x) => x !== d);
    if (this.pendingRefresh?.id === id) this.pendingRefresh = null;
    if (d.filePath) {
      if (d.status !== 'completed') await unlink(d.filePath + PART_EXT).catch(() => {});
      else if (deleteFile) await unlink(d.filePath).catch(() => {});
    }
    this.save();
    this.emit('update');
  }

  clearCompleted() {
    this.downloads = this.downloads.filter((d) => d.status !== 'completed');
    this.save();
    this.emit('update');
  }

  updateSettings(patch) {
    const s = this.settings;
    if (typeof patch.downloadDir === 'string' && patch.downloadDir.trim()) s.downloadDir = path.resolve(patch.downloadDir.trim());
    if (patch.maxConcurrent) s.maxConcurrent = Math.min(20, Math.max(1, Number(patch.maxConcurrent) | 0));
    if (patch.connections) s.connections = Math.min(32, Math.max(1, Number(patch.connections) | 0));
    if (patch.speedLimit !== undefined) {
      s.speedLimit = Math.max(0, Number(patch.speedLimit) || 0);
      this.globalLimiter.setRate(s.speedLimit);
    }
    if (typeof patch.sortByType === 'boolean') s.sortByType = patch.sortByType;
    if (typeof patch.askBeforeDownload === 'boolean') s.askBeforeDownload = patch.askBeforeDownload;
    if (patch.categoryDirs && typeof patch.categoryDirs === 'object') {
      // Per-type folders (like IDM): { Video: 'D:\\movies' }. Empty = <download folder>\<type>.
      const out = {};
      for (const [cat, p] of Object.entries(patch.categoryDirs)) {
        if (CATEGORY_NAMES.includes(cat) && typeof p === 'string' && p.trim()) out[cat] = path.resolve(p.trim());
      }
      s.categoryDirs = out;
    }
    if (patch.schedule) {
      s.schedule = normalizeSchedule({ ...s.schedule, ...patch.schedule });
      this.scheduleState.active = false; // new rules: judge the current time afresh
      this.scheduleState.lastStartDay = null;
      this.checkSchedule();
    }
    this.save();
    this.pump();
    return s;
  }

  save() {
    this._saving = this._saving.then(async () => {
      const data = JSON.stringify({ settings: this.settings, scheduleState: this.scheduleState, downloads: this.downloads }, null, 1);
      await mkdir(path.dirname(this.dataFile), { recursive: true });
      const tmp = this.dataFile + '.tmp';
      try {
        await writeFile(tmp, data);
        await rename(tmp, this.dataFile);
      } catch {
        await writeFile(this.dataFile, data).catch((e) => console.warn('Save failed:', e.message));
      }
    });
    return this._saving;
  }

  /** Stop everything but remember which downloads were running so they restart next launch. */
  async shutdown() {
    this._stopping = true;
    clearInterval(this._autosave);
    clearInterval(this._scheduler);
    const running = this.downloads.filter((d) => d.status === 'downloading');
    await Promise.all(running.map((d) => d.pause()));
    for (const d of running) d.status = 'queued';
    await this.save();
  }
}
