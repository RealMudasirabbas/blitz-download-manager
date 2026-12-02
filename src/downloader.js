import { EventEmitter } from 'node:events';
import { open, mkdir, rename, copyFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PART_EXT, exists, filenameFromResponse, sanitizeFilename, uniquePath } from './util.js';
import { RateLimiter } from './limiter.js';
import { categoryOf } from './categories.js';
import { hashFile } from './checksum.js';

export const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

const DEFAULT_MIN_SEGMENT = 512 * 1024; // never split work into pieces smaller than this
export const MAX_RETRIES = 6;
export const IDLE_TIMEOUT = 30_000; // abort a connection that sends nothing for 30s

const remaining = (s) => (s.end === null ? Infinity : s.end - s.pos + 1);

export function sleep(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

const NET_ERRORS = {
  ENOTFOUND: 'Server not found (DNS lookup failed)',
  ECONNREFUSED: 'Connection refused by server',
  ECONNRESET: 'Connection was reset',
  ETIMEDOUT: 'Connection timed out',
  UND_ERR_CONNECT_TIMEOUT: 'Connection timed out',
  CERT_HAS_EXPIRED: 'Server certificate has expired',
};

/** undici reports most network problems as "fetch failed"; surface the real cause. */
export function describeError(err) {
  const cause = err?.cause;
  if (cause) {
    const code = cause.code || cause.errors?.[0]?.code;
    return NET_ERRORS[code] || `${err.message}: ${code || cause.message}`;
  }
  return err?.message || String(err);
}

export function baseHeaders(extra) {
  return { 'User-Agent': DEFAULT_UA, 'Accept-Encoding': 'identity', ...extra };
}

/** HTTP answers that mean "this link no longer works", not "try again in a moment". */
export const DEAD_LINK = new Set([401, 403, 404, 410]);

/** An error that retrying can't fix. */
export const fatal = (message) => Object.assign(new Error(message), { fatal: true });

/** An error for a link that has expired or been refused: it can be fixed with "Refresh link". */
export function linkError(status, what = '') {
  const e = new Error(
    `The server refused ${what || 'the download link'} (HTTP ${status}): the link has expired or needs the website's login. Use "Refresh link" to get a new link and continue from where it stopped.`,
  );
  e.linkExpired = true;
  return e;
}

/**
 * Turn a failed HTTP response into a clear error. `what` says which request it was
 * ("the playlist", "part 37 of 412"), so the message explains where it went wrong.
 */
export async function httpError(res, what = '') {
  const server = res.headers.get('server') ?? '';
  // Bot checks (e.g. Cloudflare's "Just a moment…") block every program that isn't a browser.
  // A new link can't fix that, and Blitz doesn't try to get around it.
  const botCheck = res.headers.get('cf-mitigated') === 'challenge' || (/cloudflare/i.test(server) && [403, 503].includes(res.status) && /just a moment|challenge/i.test(await res.text().catch(() => '')));
  await res.body?.cancel().catch(() => {});
  if (botCheck) return fatal('This video host uses a bot check (Cloudflare) that blocks download programs, so Blitz cannot download from it.');
  if (DEAD_LINK.has(res.status)) return linkError(res.status, what);
  return new Error(`Server responded HTTP ${res.status}${what ? ` for ${what}` : ''}`);
}

/** What identifies this exact version of the file on the server (sent back as If-Range on resume). */
export function validatorFrom(info) {
  if (info.etag && !info.etag.startsWith('W/')) return { etag: info.etag };
  if (info.lastModified) return { lastModified: info.lastModified };
  return null;
}

/** Ask the server for size, range support and file name without downloading the body. */
export async function probe(url, headers = {}, signal) {
  let res = await fetch(url, { headers: { ...baseHeaders(headers), Range: 'bytes=0-0' }, signal });
  if (res.status === 416) {
    await res.body?.cancel().catch(() => {});
    res = await fetch(url, { headers: baseHeaders(headers), signal });
  }
  if (!res.ok) throw await httpError(res);
  let size = null;
  let resumable = false;
  if (res.status === 206) {
    const m = /\/(\d+)\s*$/.exec(res.headers.get('content-range') ?? '');
    if (m) {
      size = Number(m[1]);
      resumable = true;
    }
  } else {
    const cl = res.headers.get('content-length');
    if (cl && !res.headers.get('content-encoding')) size = Number(cl);
  }
  await res.body?.cancel().catch(() => {});
  return {
    size,
    resumable,
    filename: filenameFromResponse(res.headers, res.url || url),
    contentType: res.headers.get('content-type'),
    etag: res.headers.get('etag'),
    lastModified: res.headers.get('last-modified'),
  };
}

/**
 * Shared lifecycle for every kind of download: status, pause/resume, speed meter,
 * speed limit, completion options. Subclasses implement _run().
 *
 * Events: 'change' (status/metadata changed), 'progress' (every 500ms while running).
 */
export class BaseDownload extends EventEmitter {
  constructor(o) {
    super();
    this.id = o.id ?? randomUUID();
    this.url = o.url;
    this.dir = o.dir;
    this.filename = o.filename ?? null;
    this.filePath = o.filePath ?? null;
    this.size = o.size ?? null;
    this.connections = Math.min(32, Math.max(1, Number(o.connections) || 8));
    this.headers = o.headers ?? {};
    this.status = o.status ?? 'queued';
    this.error = o.error ?? null;
    this.note = o.note ?? null;
    this.createdAt = o.createdAt ?? Date.now();
    this.completedAt = o.completedAt ?? null;
    this.speedLimit = Math.max(0, Number(o.speedLimit) || 0); // bytes/s, 0 = unlimited
    this.onComplete = o.onComplete ?? 'none'; // 'none' | 'open' | 'folder'
    this.autoSort = o.autoSort ?? false; // save into a sub-folder by file type (Video, Music, ...)
    this.scheduled = o.scheduled ?? false; // started by the scheduler (it may stop it again)
    this.checksum = o.checksum ?? null; // expected { algo, value }, checked after the download
    this.verify = o.verify ?? null; // { state: 'checking' | 'ok' | 'mismatch', actual }
    this.linkExpired = o.linkExpired ?? false; // stopped because the link died: "Refresh link" fixes it
    this.awaitingConfirm = o.awaitingConfirm ?? false; // the "Download File Info" popup is open (already downloading)
    this.reservedPaths = o.reservedPaths ?? (() => new Set());
    this.globalLimiter = o.globalLimiter ?? null;
    this.limiter = new RateLimiter(this.speedLimit);

    this.speed = 0;
    this._bytesTick = 0;
    this._runPromise = null;
    this._abort = null;
  }

  get isStream() {
    return this.kind === 'hls' || this.kind === 'dash';
  }

  get category() {
    return this.isStream ? 'Video' : categoryOf(this.filename || this.url);
  }

  /**
   * Folder a new file goes into: the chosen folder, or when sorting by type, the folder for its
   * type (Settings may point a type elsewhere, e.g. Video -> D:\movies; else <folder>\<type>).
   */
  _targetDir(name) {
    if (!this.autoSort) return this.dir;
    const cat = this.isStream ? 'Video' : categoryOf(name);
    return this.folderFor?.(cat) ?? path.join(this.dir, cat);
  }

  setSpeedLimit(bytesPerSec) {
    this.speedLimit = Math.max(0, Number(bytesPerSec) || 0);
    this.limiter.setRate(this.speedLimit);
    this.emit('change', this);
  }

  start() {
    if (!this._runPromise) this._runPromise = this._download().finally(() => { this._runPromise = null; });
    return this._runPromise;
  }

  async pause() {
    if (!this._runPromise) {
      if (this.status === 'queued') this._setStatus('paused');
      return;
    }
    this._pausing = true;
    this._abort?.abort();
    await this._runPromise.catch(() => {});
  }

  _setStatus(status) {
    this.status = status;
    this.emit('change', this);
  }

  /** Called by connections for every chunk: applies per-download and global speed limits. */
  async _throttle(n) {
    const signal = this._abort.signal;
    await this.limiter.take(n, signal);
    if (this.globalLimiter) await this.globalLimiter.take(n, signal);
  }

  async _download() {
    this._abort = new AbortController();
    this._pausing = false;
    this.error = null;
    this.linkExpired = false;
    this.speed = 0;
    this._setStatus('downloading');
    this._lastTick = Date.now();
    const ticker = setInterval(() => this._tick(), 500);
    try {
      await this._run();
      this.completedAt = Date.now();
      this.speed = 0;
      this._setStatus('completed');
      if (this.checksum) await this.verifyChecksum();
    } catch (err) {
      this.speed = 0;
      if (this._pausing) this._setStatus('paused');
      else {
        this.error = describeError(err);
        this.linkExpired = !!err?.linkExpired;
        this._setStatus('error');
      }
    } finally {
      clearInterval(ticker);
      this.emit('progress', this);
    }
  }

  /**
   * Swap in a fresh link for this download (IDM's "Refresh download address") and keep what
   * was already downloaded. Subclasses check the new link really is the same file first.
   */
  async refreshLink(url, headers = this.headers) {
    if (this.status === 'completed') throw new Error('This download has already finished');
    await this.pause();
    this._abort = new AbortController(); // the old one was aborted by pause()
    await this._adoptLink(url, headers);
    this.url = url;
    this.headers = headers;
    this.error = null;
    this.linkExpired = false;
    this.emit('change', this);
  }

  /** Check a new link and take what's needed from it. Throws if it's not the same file. */
  async _adoptLink() {}

  /** Files on disk that hold this download's progress (moved along when the user picks another place). */
  _partFiles() {
    return this.filePath ? [this.filePath + PART_EXT] : [];
  }

  /**
   * Save the download under another folder and/or name, keeping everything downloaded so far:
   * the partial file(s), or the finished file, are moved. The caller resumes it afterwards.
   */
  async moveTo(dir, filename) {
    const name = sanitizeFilename(filename || this.filename || 'download');
    dir = path.resolve(dir || (this.filePath ? path.dirname(this.filePath) : this.dir));
    this.autoSort = false; // the user chose the place: don't add a category folder
    if (!this.filePath) {
      // Name not known yet (still asking the server): just set where it should go.
      this.dir = dir;
      this.filename = name;
      this.emit('change', this);
      return;
    }
    if (path.join(dir, name).toLowerCase() === this.filePath.toLowerCase()) return;
    await this.pause(); // closes the file so it can be moved
    await mkdir(dir, { recursive: true });
    const target = await uniquePath(dir, name, this.reservedPaths());
    const moves =
      this.status === 'completed'
        ? [[this.filePath, target]]
        : this._partFiles().map((p) => [p, target + p.slice(this.filePath.length)]);
    for (const [from, to] of moves) {
      if (!(await exists(from))) continue;
      try {
        await rename(from, to);
      } catch (e) {
        if (e.code !== 'EXDEV') throw e;
        await copyFile(from, to); // another drive: copy, then remove the original
        await unlink(from);
      }
    }
    this.filePath = target;
    this.filename = path.basename(target);
    this.dir = dir;
    this.emit('change', this);
  }

  /** Hash the finished file and compare it with the expected checksum. Emits 'verified'. */
  async verifyChecksum(checksum = this.checksum) {
    if (!checksum || this.status !== 'completed') return null;
    this.checksum = checksum;
    this.verify = { state: 'checking', actual: null };
    this.emit('change', this);
    try {
      const actual = await hashFile(this.filePath, checksum.algo);
      this.verify = { state: actual === checksum.value ? 'ok' : 'mismatch', actual };
    } catch (e) {
      this.verify = { state: 'mismatch', actual: null, error: e.message };
    }
    this.emit('change', this);
    this.emit('verified', this);
    return this.verify;
  }

  /** Move the finished .blitzpart file into place, avoiding clobbering an existing file. */
  async _finish(part) {
    let target = this.filePath;
    if (await exists(target)) target = await uniquePath(path.dirname(target), path.basename(target));
    await rename(part, target);
    this.filePath = target;
    this.filename = path.basename(target);
  }

  /** Opens the .blitzpart file, creating it if needed. Returns { fh, fresh }. */
  async _openPart() {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const part = this.filePath + PART_EXT;
    // A half-finished file from before the rename (FastDL used ".fdpart"): keep its progress.
    if (!(await exists(part)) && (await exists(this.filePath + '.fdpart'))) await rename(this.filePath + '.fdpart', part);
    try {
      return { fh: await open(part, 'r+'), fresh: false, part };
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      return { fh: await open(part, 'w+'), fresh: true, part };
    }
  }

  _tick() {
    const now = Date.now();
    const dt = Math.max(0.001, (now - this._lastTick) / 1000);
    const inst = this._bytesTick / dt;
    this._bytesTick = 0;
    this._lastTick = now;
    this.speed = this.speed ? this.speed * 0.7 + inst * 0.3 : inst;
    this.emit('progress', this);
  }

  toJSON() {
    return {
      kind: this.kind,
      id: this.id,
      url: this.url,
      dir: this.dir,
      filename: this.filename,
      filePath: this.filePath,
      size: this.size,
      connections: this.connections,
      headers: this.headers,
      status: this.status,
      error: this.error,
      note: this.note,
      createdAt: this.createdAt,
      completedAt: this.completedAt,
      speedLimit: this.speedLimit,
      onComplete: this.onComplete,
      autoSort: this.autoSort,
      scheduled: this.scheduled,
      checksum: this.checksum,
      verify: this.verify,
      linkExpired: this.linkExpired,
      awaitingConfirm: this.awaitingConfirm,
    };
  }

  /** What the UI needs (no request headers, since they may hold cookies). */
  snapshot() {
    const { headers, ...rest } = this.toJSON();
    return {
      ...rest,
      pageUrl: headers?.Referer || headers?.referer || null, // the page to go back to for a fresh link
      category: this.category,
      downloaded: this.downloaded,
      speed: Math.round(this.speed),
      activeConnections: this.activeConnections,
    };
  }
}

/**
 * A normal file. Splits it into segments fetched in parallel with HTTP Range
 * requests, writing each straight into its offset of a preallocated .blitzpart file.
 * When a connection finishes early it steals half of the largest remaining segment.
 */
export class Download extends BaseDownload {
  constructor(o) {
    super(o);
    this.kind = 'file';
    this.resumable = o.resumable ?? false;
    this.segments = o.segments ? o.segments.map(({ start, end, pos }) => ({ start, end, pos })) : null;
    this.minSegment = o.minSegment ?? DEFAULT_MIN_SEGMENT;
    this.validator = o.validator ?? null; // ETag / Last-Modified of the file version being downloaded
    this._fh = null;
  }

  /**
   * A new link is accepted only if it serves the same file: the same size, and the same bytes
   * for a piece we already have (re-downloaded and compared). Size alone could be a coincidence.
   */
  async _adoptLink(url, headers) {
    const info = await probe(url, headers, this._abort.signal);
    if (this.size != null && info.size !== this.size) {
      throw new Error(`This link is for a different file (${info.size ?? 'unknown'} bytes, expected ${this.size}).`);
    }
    if (this.downloaded > 0 && this.resumable) {
      if (!info.resumable) throw new Error("The new link can't continue a partial download (the server doesn't support resuming).");
      await this._sameBytes(url, headers);
    }
    this.validator = validatorFrom(info);
  }

  /** Re-download up to 64 KB we already have from the new link and compare it with the file. */
  async _sameBytes(url, headers) {
    const seg = [...this.segments].sort((a, b) => b.pos - b.start - (a.pos - a.start))[0];
    const n = Math.min(65536, seg.pos - seg.start);
    const from = seg.pos - n;
    const res = await fetch(url, { headers: { ...baseHeaders(headers), Range: `bytes=${from}-${seg.pos - 1}` }, signal: this._abort.signal });
    if (res.status !== 206) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Could not check the new link (HTTP ${res.status}).`);
    }
    const remote = Buffer.from(await res.arrayBuffer());
    const local = Buffer.alloc(n);
    const fh = await open(this.filePath + PART_EXT, 'r');
    try {
      await fh.read(local, 0, n, from);
    } finally {
      await fh.close();
    }
    if (!remote.equals(local)) {
      throw new Error('This link points to a different file: its content does not match what was already downloaded.');
    }
  }

  get downloaded() {
    if (!this.segments) return 0;
    return this.segments.reduce((a, s) => a + (s.pos - s.start), 0);
  }

  get activeConnections() {
    return this.segments ? this.segments.filter((s) => s.active).length : 0;
  }

  _plan() {
    if (!this.resumable) {
      return [{ start: 0, end: this.size != null ? this.size - 1 : null, pos: 0 }];
    }
    const n = Math.max(1, Math.min(this.connections, Math.ceil(this.size / this.minSegment)));
    const chunk = Math.ceil(this.size / n);
    const segs = [];
    for (let i = 0; i < n && i * chunk < this.size; i++) {
      segs.push({ start: i * chunk, end: Math.min(this.size, (i + 1) * chunk) - 1, pos: i * chunk });
    }
    return segs;
  }

  async _prepare() {
    const info = await probe(this.url, this.headers, this._abort.signal);
    this.size = info.size;
    this.resumable = info.resumable && info.size != null;
    this.validator = validatorFrom(info);
    if (!this.filePath) {
      const name = this.filename ? sanitizeFilename(this.filename) : info.filename;
      const dir = this._targetDir(name);
      await mkdir(dir, { recursive: true });
      this.filePath = await uniquePath(dir, name, this.reservedPaths());
    }
    this.filename = path.basename(this.filePath);
    this.segments = this._plan();
    this.emit('change', this);
  }

  async _run() {
    if (!this.segments) await this._prepare();
    else if (!this.resumable) this.segments = this._plan(); // server can't resume: start over

    const { fh, fresh, part } = await this._openPart();
    this._fh = fh;
    try {
      if (fresh && this.downloaded > 0) this.segments = this._plan(); // partial file was deleted
      if (this.size != null) {
        if ((await fh.stat()).size !== this.size) await fh.truncate(this.size);
      } else {
        await fh.truncate(0);
      }

      let failure = null;
      const workers = this.resumable ? this.connections : 1;
      await Promise.all(
        Array.from({ length: workers }, () =>
          this._worker().catch((e) => {
            failure ??= e;
            this._abort.abort();
          }),
        ),
      );
      if (failure) throw failure;
      if (this._abort.signal.aborted) throw new Error('aborted');
      if (this.segments.some((s) => remaining(s) > 0)) throw new Error('Download incomplete');
      if (this.size == null) this.size = this.downloaded;
    } finally {
      await fh.close().catch(() => {});
      this._fh = null;
      for (const s of this.segments ?? []) s.active = false;
    }
    await this._finish(part);
  }

  /** Next piece of work: an idle unfinished segment, or half of the biggest running one. */
  _nextSegment() {
    const idle = this.segments.find((s) => !s.active && remaining(s) > 0);
    if (idle) return idle;
    if (!this.resumable) return null;
    let best = null;
    for (const s of this.segments) if (s.active && (!best || remaining(s) > remaining(best))) best = s;
    if (!best || remaining(best) < 2 * this.minSegment) return null;
    const mid = best.pos + Math.floor(remaining(best) / 2);
    const seg = { start: mid, end: best.end, pos: mid };
    best.end = mid - 1; // the running connection stops when it reaches the new end
    this.segments.push(seg);
    return seg;
  }

  async _worker() {
    while (!this._abort.signal.aborted) {
      const seg = this._nextSegment();
      if (!seg) return;
      seg.active = true;
      try {
        await this._fetchSegment(seg);
      } finally {
        seg.active = false;
      }
    }
  }

  async _fetchSegment(seg) {
    const main = this._abort.signal;
    let failures = 0;
    let refusals = 0;
    while (remaining(seg) > 0 && !main.aborted) {
      const idle = new AbortController();
      let timer;
      const kick = () => {
        clearTimeout(timer);
        timer = setTimeout(() => idle.abort(new Error('Connection timed out')), IDLE_TIMEOUT);
      };
      kick();
      try {
        if (!this.resumable) seg.pos = 0; // no ranges: every attempt starts from byte 0
        const headers = baseHeaders(this.headers);
        if (this.resumable) {
          headers.Range = `bytes=${seg.pos}-${seg.end}`;
          // "Only send the range if the file is still the version I started with" (else 200 + whole file)
          const v = this.validator;
          if (v) headers['If-Range'] = v.etag ?? v.lastModified;
        }
        const res = await fetch(this.url, { headers, signal: AbortSignal.any([main, idle.signal]) });
        if (!res.ok) throw await httpError(res);
        if (this.resumable) {
          if (res.status !== 206) {
            await res.body?.cancel().catch(() => {});
            throw fatal(
              this.validator
                ? 'The file on the server has changed since the download started, so the parts would not match. Start the download again.'
                : 'The server stopped allowing resumed downloads',
            );
          }
          const m = /\/(\d+)\s*$/.exec(res.headers.get('content-range') ?? '');
          if (m && Number(m[1]) !== this.size) throw fatal('The file on the server has changed (its size is different). Start the download again.');
        }
        const reader = res.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            kick();
            const left = remaining(seg); // may shrink if another connection stole our tail
            if (left <= 0) break;
            const chunk = value.length > left ? value.subarray(0, left) : value;
            await this._throttle(chunk.length);
            if (main.aborted) break;
            kick();
            await this._fh.write(chunk, 0, chunk.length, seg.pos);
            seg.pos += chunk.length;
            this._bytesTick += chunk.length;
            failures = 0;
          }
        } finally {
          reader.cancel().catch(() => {});
        }
        if (main.aborted) return;
        if (seg.end === null) {
          seg.end = seg.pos - 1; // unknown size: end of stream is end of file
          return;
        }
        if (remaining(seg) > 0) throw new Error('Connection closed early');
      } catch (err) {
        if (main.aborted) return;
        if (err.fatal) throw err; // retrying can't help
        // A refused link gets one more try (some servers hiccup), then needs a fresh link.
        if (err.linkExpired ? ++refusals > 1 : ++failures > MAX_RETRIES) throw err;
        await sleep(Math.min(1000 * 2 ** (Math.max(failures, refusals) - 1), 15_000), main);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  toJSON() {
    return {
      ...super.toJSON(),
      validator: this.validator,
      resumable: this.resumable,
      segments: this.segments?.map(({ start, end, pos }) => ({ start, end, pos })) ?? null,
    };
  }

  snapshot() {
    const s = super.snapshot();
    return {
      ...s,
      downloaded: this.status === 'completed' ? this.size ?? this.downloaded : this.downloaded,
      progress: this.status === 'completed' ? 1 : this.size ? this.downloaded / this.size : null,
      segments: this.segments?.map((x) => [x.start, x.end, x.pos, x.active ? 1 : 0]) ?? [],
    };
  }
}
