import { mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { BaseDownload, DEAD_LINK, baseHeaders, linkError } from './downloader.js';
import { PART_EXT, sanitizeFilename, uniquePath } from './util.js';
import { probeStreams, runFfmpeg } from './ffmpeg.js';

export const isDashUrl = (url) => {
  try {
    return /\.mpd$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
};

/** FFmpeg's -headers / -user_agent options carrying the browser's cookies and referrer. */
function headerArgs(headers) {
  const h = baseHeaders(headers);
  const ua = h['User-Agent'];
  delete h['User-Agent'];
  delete h['Accept-Encoding'];
  const lines = Object.entries(h).map(([k, v]) => `${k}: ${v}\r\n`).join('');
  return [...(ua ? ['-user_agent', ua] : []), ...(lines ? ['-headers', lines] : [])];
}

/**
 * A DASH (.mpd) stream. DASH always sends video and audio separately, so FFmpeg downloads
 * the chosen quality plus the best audio and writes them into one file. FFmpeg uses one
 * connection and can't resume halfway: pausing starts the file over next time.
 */
export class DashDownload extends BaseDownload {
  constructor(o) {
    super(o);
    this.kind = 'dash';
    this.quality = o.quality ?? null; // wanted height, e.g. 1080; null = best
    this.duration = o.duration ?? null;
    this.resumable = false;
    this._progress = 0;
    this._bytes = 0;
    this._running = false;
  }

  get downloaded() {
    return this.status === 'completed' ? this.size ?? 0 : this._bytes;
  }

  get activeConnections() {
    return this._running ? 1 : 0;
  }

  async _checkManifest() {
    const res = await fetch(this.url, { headers: baseHeaders(this.headers), signal: this._abort.signal });
    if (!res.ok) throw DEAD_LINK.has(res.status) ? linkError(res.status) : new Error(`Server responded HTTP ${res.status}`);
    const xml = await res.text();
    if (!/<MPD[\s>]/i.test(xml)) throw new Error('This link is not a DASH video manifest');
    if (/<ContentProtection/i.test(xml)) throw new Error('This video is copy-protected (DRM) and cannot be downloaded.');
    if (/type\s*=\s*"dynamic"/i.test(xml)) throw new Error('This is a live stream. Only finished (on-demand) videos can be downloaded.');
  }

  async _run() {
    await this._checkManifest();
    const hdr = headerArgs(this.headers);
    const info = await probeStreams(this.url, hdr);
    if (!info.video.length) throw new Error('No video found in this DASH stream');
    this.duration = info.duration;

    const byQuality = [...info.video].sort((a, b) => b.height - a.height || b.bitrate - a.bitrate);
    const video = (this.quality && (byQuality.find((v) => v.height === this.quality) ?? byQuality.find((v) => v.height <= this.quality))) || byQuality[0];
    const audio = [...info.audio].sort((a, b) => b.bitrate - a.bitrate)[0];

    if (!this.filePath) {
      const dir = this._targetDir('video.mp4');
      await mkdir(dir, { recursive: true });
      let base = this.filename;
      if (!base) {
        const last = new URL(this.url).pathname.split('/').filter(Boolean).pop() ?? 'video';
        base = decodeURIComponent(last).replace(/\.mpd$/i, '');
        if (/^(index|master|manifest|stream|dash)$/i.test(base)) base = `video-${new Date().toISOString().slice(0, 10)}`;
      }
      if (video.height) base += ` ${video.height}p`;
      this.filePath = await uniquePath(dir, sanitizeFilename(base.replace(/\.(mpd|mp4)$/i, '')) + '.mp4', this.reservedPaths());
    }
    this.filename = path.basename(this.filePath);
    this.emit('change', this);

    const part = this.filePath + PART_EXT;
    const maps = ['-map', `0:${video.index}`, ...(audio ? ['-map', `0:${audio.index}`] : [])];
    let lastBytes = 0;
    const onStdout = (s) => {
      // -progress output: key=value lines, repeated about twice a second
      const t = /out_time_us=(\d+)/.exec(s);
      const b = /total_size=(\d+)/.exec(s);
      if (t && this.duration) this._progress = Math.min(1, Number(t[1]) / 1e6 / this.duration);
      if (b) {
        this._bytes = Number(b[1]);
        this._bytesTick += Math.max(0, this._bytes - lastBytes);
        lastBytes = this._bytes;
      }
    };
    this._running = true;
    this._progress = 0;
    this._bytes = 0;
    try {
      const run = (format, out) =>
        runFfmpeg(['-y', ...hdr, '-i', this.url, ...maps, '-c', 'copy', '-progress', 'pipe:1', '-nostats', '-f', format, out], {
          signal: this._abort.signal,
          onStdout,
        });
      try {
        await run('mp4', part);
      } catch (e) {
        if (this._abort.signal.aborted) throw e;
        // Some codec pairs (e.g. VP9 + Opus on older players) don't fit MP4: use MKV instead.
        await unlink(part).catch(() => {});
        this.filePath = this.filePath.replace(/\.mp4$/i, '.mkv');
        await run('matroska', this.filePath + PART_EXT);
      }
    } catch (e) {
      await unlink(this.filePath + PART_EXT).catch(() => {}); // can't resume: don't leave junk
      throw e;
    } finally {
      this._running = false;
    }
    await this._finish(this.filePath + PART_EXT);
    this.size = this._bytes;
    this._progress = 1;
  }

  toJSON() {
    return { ...super.toJSON(), quality: this.quality, duration: this.duration };
  }

  snapshot() {
    const s = super.snapshot();
    const done = this.status === 'completed';
    return {
      ...s,
      progress: done ? 1 : this._progress || null,
      size: done ? this.size : this._progress > 0.02 ? Math.round(this._bytes / this._progress) : null,
      sizeEstimated: !done,
      resumable: false,
      segments: [],
      hlsInfo: null,
    };
  }
}
