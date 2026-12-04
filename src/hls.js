import { mkdir, open, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';
import { BaseDownload, MAX_RETRIES, IDLE_TIMEOUT, baseHeaders, httpError, sleep } from './downloader.js';
import { PART_EXT, exists, sanitizeFilename, uniquePath } from './util.js';
import { muxAudioVideo } from './ffmpeg.js';
import { cleanTsPiece, cleanTsFile } from './tsclean.js';

export const isHlsUrl = (url) => {
  try {
    return /\.m3u8$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
};

const attr = (line, name) => {
  const m = new RegExp(`(?:^|[:,])${name}=("([^"]*)"|[^,]*)`).exec(line);
  return m ? (m[2] ?? m[1]) : null;
};

/**
 * Parse an HLS playlist. Returns either
 *   { master: true, variants: [{ uri, bandwidth, resolution, audio }], audioGroups: {id: uri} }
 * or
 *   { master: false, segments: [uri], init: uri|null, encrypted, live, byteRange }
 */
export function parsePlaylist(text, baseUrl) {
  if (!text.trimStart().startsWith('#EXTM3U')) throw new Error('This link is not a video stream playlist');
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const abs = (u) => new URL(u, baseUrl).href;

  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    const variants = [];
    const audioGroups = {};
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith('#EXT-X-MEDIA') && attr(l, 'TYPE') === 'AUDIO' && attr(l, 'URI')) {
        // a group can list several languages: keep the one marked DEFAULT, else the first
        const g = attr(l, 'GROUP-ID');
        if (!audioGroups[g] || attr(l, 'DEFAULT') === 'YES') audioGroups[g] = abs(attr(l, 'URI'));
      }
      if (l.startsWith('#EXT-X-STREAM-INF')) {
        const uri = lines.slice(i + 1).find((x) => x && !x.startsWith('#'));
        if (uri) {
          variants.push({
            uri: abs(uri),
            bandwidth: Number(attr(l, 'BANDWIDTH')) || 0,
            resolution: attr(l, 'RESOLUTION'),
            audio: attr(l, 'AUDIO'),
          });
        }
      }
    }
    return { master: true, variants, audioGroups };
  }

  const segments = [];
  let init = null;
  let encrypted = false;
  let byteRange = false;
  for (const l of lines) {
    if (!l) continue;
    if (l.startsWith('#EXT-X-KEY') && attr(l, 'METHOD') !== 'NONE') encrypted = true;
    else if (l.startsWith('#EXT-X-MAP') && attr(l, 'URI')) init = abs(attr(l, 'URI'));
    else if (l.startsWith('#EXT-X-BYTERANGE')) byteRange = true;
    else if (!l.startsWith('#')) segments.push(abs(l));
  }
  return { master: false, segments, init, encrypted, byteRange, live: !lines.includes('#EXT-X-ENDLIST') };
}

/** A variant's height in pixels from RESOLUTION=1920x1080 (0 if unknown). */
export const variantHeight = (v) => Number(v?.resolution?.split('x')[1] || 0);

/** Pick the variant for a wanted height (e.g. 1080), or the best one. */
export function pickVariant(variants, height) {
  const sorted = [...variants].sort((a, b) => b.bandwidth - a.bandwidth);
  if (!height) return sorted[0];
  const h = (v) => Number(v.resolution?.split('x')[1] || 0);
  return sorted.find((v) => h(v) === height) ?? sorted.find((v) => h(v) && h(v) <= height) ?? sorted[0];
}

/**
 * An HLS (.m3u8) video stream: downloads its segments over several connections at
 * once and joins them in order. When the site sends sound as a separate track, both
 * tracks are downloaded and FFmpeg joins them into one .mp4. Resumable at segment level.
 * Encrypted (DRM / AES) streams are refused on purpose.
 */
export class HlsDownload extends BaseDownload {
  constructor(o) {
    super(o);
    this.kind = 'hls';
    this.quality = o.quality ?? null; // wanted height, e.g. 1080; null = best
    this.qualityFallback = o.qualityFallback ?? null; // { wanted, got } when the site refused the wanted quality
    this.playlists = o.playlists ?? null; // { url: text } as the site's player received them (from the extension)
    this.hls = o.hls ?? null; // { variant, tracks: [{ name, segments, init, next, bytes, initDone }] }
    if (this.hls && !this.hls.tracks) {
      // saved by an older version: one track stored inline
      const { segments, init, next, bytes, initDone, variant } = this.hls;
      this.hls = { variant, tracks: [{ name: 'video', segments, init, next, bytes, initDone }] };
    }
    this.phase = null; // 'joining' while FFmpeg merges video + audio
    this._active = 0;
  }

  get downloaded() {
    return this.hls?.tracks.reduce((a, t) => a + t.bytes, 0) ?? 0;
  }

  get activeConnections() {
    return this._active;
  }

  /**
   * A playlist's text. If the browser extension passed the copy the site's player received, use it:
   * some hosts allow each playlist address to be loaded only once (by the player).
   */
  async _fetchText(url) {
    if (this._captured(url)) return this.playlists[url];
    try {
      return (await this._fetchBuf(url, false, 'the playlist')).toString('utf8');
    } catch (e) {
      // Refused before anything was downloaded: an expired link isn't the likely story, and
      // "Refresh link" isn't the obvious fix. Say what actually helps.
      if (e.linkExpired && !this.hls) {
        e.message =
          `The video site refused the stream (${/HTTP \d+/.exec(e.message)?.[0] ?? 'refused'}). ` +
          'Reload the web page, play the video for a few seconds, then click Download again. ' +
          'If it keeps happening, reload the Blitz extension (chrome://extensions → Blitz → ↻).';
      }
      throw e;
    }
  }

  /** True if the browser extension passed along the text the site's player received for this playlist. */
  _captured(url) {
    const known = this.playlists?.[url];
    return typeof known === 'string' && known.trimStart().startsWith('#EXTM3U');
  }

  /** Fetch a whole resource into memory with retries and an idle timeout. `what` names it in errors. */
  async _fetchBuf(url, count = true, what = '') {
    const main = this._abort.signal;
    let failures = 0;
    for (;;) {
      const idle = new AbortController();
      let timer;
      const kick = () => {
        clearTimeout(timer);
        timer = setTimeout(() => idle.abort(new Error('Connection timed out')), IDLE_TIMEOUT);
      };
      kick();
      if (count) this._active++;
      try {
        const res = await fetch(url, { headers: baseHeaders(this.headers), signal: AbortSignal.any([main, idle.signal]) });
        if (!res.ok) throw await httpError(res, what);
        const chunks = [];
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          kick();
          if (count) {
            await this._throttle(value.length);
            this._bytesTick += value.length;
          }
          chunks.push(value);
        }
        return Buffer.concat(chunks);
      } catch (err) {
        if (main.aborted) throw err;
        if (err.fatal) throw err; // e.g. a bot check: retrying can't help
        if (++failures > (err.linkExpired ? 1 : MAX_RETRIES)) throw err; // a dead link needs a fresh one
        await sleep(Math.min(1000 * 2 ** (failures - 1), 15_000), main);
      } finally {
        clearTimeout(timer);
        if (count) this._active--;
      }
    }
  }

  /** Load and check one media playlist (a track). */
  async _loadTrack(name, url) {
    const pl = parsePlaylist(await this._fetchText(url), url);
    if (pl.master) throw new Error('Unexpected nested playlist');
    if (pl.encrypted) throw new Error('This video is encrypted or DRM-protected. Blitz only saves unprotected streams.');
    if (pl.live) throw new Error('This is a live stream. Only finished (on-demand) videos can be downloaded.');
    if (pl.byteRange) throw new Error('This stream format (byte-range segments) is not supported yet.');
    if (!pl.segments.length) throw new Error('The playlist has no segments');
    return { name, segments: pl.segments, init: pl.init, next: 0, bytes: 0, initDone: false };
  }

  /** Read the playlist at `url`: the chosen quality's video track, plus a separate audio track if any. */
  async _resolveTracks(url) {
    const pl = parsePlaylist(await this._fetchText(url), url);
    let variant = null;
    const tracks = [];
    if (pl.master) {
      if (!pl.variants.length) throw new Error('The playlist has no video streams');
      variant = pickVariant(pl.variants, this.quality);
      try {
        tracks.push(await this._loadTrack('video', variant.uri));
      } catch (e) {
        // Many players start with one quality and only load the others on demand, and some hosts refuse
        // a quality's playlist that their own player hasn't asked for yet. If the player already loaded
        // another quality, use the best of those instead of failing.
        const loaded = pl.variants.filter((v) => v !== variant && this._captured(v.uri)).sort((a, b) => b.bandwidth - a.bandwidth)[0];
        if (!e.linkExpired || !loaded) throw e;
        const wanted = variantHeight(variant);
        variant = loaded;
        tracks.push(await this._loadTrack('video', variant.uri));
        this.qualityFallback = { wanted, got: variantHeight(variant) };
        // The extension names streams "<title> 1080p": keep the name honest about what was saved.
        if (wanted && this.qualityFallback.got && this.filename?.includes(`${wanted}p`)) {
          this.filename = this.filename.replace(`${wanted}p`, `${this.qualityFallback.got}p`);
        }
      }
      const audioUrl = variant.audio && pl.audioGroups[variant.audio];
      if (audioUrl) tracks.push(await this._loadTrack('audio', audioUrl)); // sound sent separately: get it too
    } else {
      tracks.push(await this._loadTrack('video', url));
    }
    return { variant, tracks };
  }

  /**
   * A fresh playlist link is accepted if it describes the same video: the same tracks with the
   * same number of pieces. The new piece addresses replace the old (expired) ones; progress is kept.
   */
  async _adoptLink(url, headers) {
    if (!this.hls) return; // nothing downloaded yet: the new link is simply used from the start
    const old = this.headers;
    this.headers = headers; // the playlist may need the new cookies
    try {
      const { tracks } = await this._resolveTracks(url);
      const same =
        tracks.length === this.hls.tracks.length && tracks.every((t, i) => t.segments.length === this.hls.tracks[i].segments.length);
      if (!same) throw new Error('This link is for a different video (its parts do not match what was already downloaded).');
      tracks.forEach((t, i) => Object.assign(this.hls.tracks[i], { segments: t.segments, init: t.init }));
    } catch (e) {
      this.headers = old;
      throw e;
    }
  }

  async _prepare() {
    const { variant, tracks } = await this._resolveTracks(this.url);

    const ext = tracks.length > 1 || tracks[0].init ? '.mp4' : '.ts';
    if (!this.filePath) {
      const dir = this._targetDir('video' + ext);
      await mkdir(dir, { recursive: true });
      let base = this.filename;
      if (!base) {
        const last = new URL(this.url).pathname.split('/').filter(Boolean).pop() ?? 'video';
        base = decodeURIComponent(last).replace(/\.m3u8$/i, '');
        if (/^(index|master|playlist|manifest|chunklist.*|prog_index)$/i.test(base)) base = `video-${new Date().toISOString().slice(0, 10)}`;
      }
      base = sanitizeFilename(base.replace(/\.(m3u8|ts|mp4)$/i, ''));
      this.filePath = await uniquePath(dir, base + ext, this.reservedPaths());
    }
    this.filename = path.basename(this.filePath);
    this.hls = { variant: variant ? [variant.resolution, variant.bandwidth] : null, tracks };
    this.emit('change', this);
  }

  _partFor(track) {
    return this.filePath + (track.name === 'video' ? '' : `.${track.name}`) + PART_EXT;
  }

  _partFiles() {
    return this.filePath && this.hls ? this.hls.tracks.map((t) => this._partFor(t)) : super._partFiles();
  }

  /** Download one track's segments into its own part file, several at a time, written in order. */
  async _downloadTrack(t) {
    const part = this._partFor(t);
    let fh;
    try {
      fh = await open(part, 'r+');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      fh = await open(part, 'w+');
      Object.assign(t, { next: 0, bytes: 0, initDone: false }); // part file was missing: start the track over
    }
    try {
      await fh.truncate(t.bytes); // drop anything written after the last saved point
      const write = async (buf) => {
        await fh.write(buf, 0, buf.length, t.bytes);
        t.bytes += buf.length;
      };
      if (t.init && !t.initDone) {
        await write(await this._fetchBuf(t.init, true, `the ${t.name} start piece`));
        t.initDone = true;
      }
      const inflight = new Map();
      let nextFetch = t.next;
      try {
        while (t.next < t.segments.length) {
          while (nextFetch < t.segments.length && nextFetch - t.next < this.connections) {
            const what = `${t.name === 'audio' ? 'audio ' : ''}part ${nextFetch + 1} of ${t.segments.length}`;
            const p = this._fetchBuf(t.segments[nextFetch], true, what);
            p.catch(() => {});
            inflight.set(nextFetch++, p);
          }
          const buf = await inflight.get(t.next);
          inflight.delete(t.next);
          if (this._abort.signal.aborted) throw new Error('aborted');
          // Pieces disguised as images (fake PNG header) are cut back to the real video/audio.
          await write(t.init ? buf : cleanTsPiece(buf));
          t.next++;
        }
      } finally {
        if (inflight.size) this._abort.abort(); // a segment failed: stop the others
      }
    } finally {
      await fh.close().catch(() => {});
    }
    return part;
  }

  async _run() {
    if (!this.hls) await this._prepare();
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const parts = [];
    for (const t of this.hls.tracks) parts.push(await this._downloadTrack(t));

    // Files downloaded before piece cleaning existed may still hold fake image headers: clean
    // them once now (only if they don't already start as clean video).
    for (const [i, t] of this.hls.tracks.entries()) {
      if (t.init) continue; // fMP4 pieces aren't MPEG-TS
      const size = await cleanTsFile(parts[i]);
      if (size != null) t.bytes = size; // keep the saved position in step with the file
    }

    if (parts.length === 1) {
      await this._finish(parts[0]);
    } else {
      // Separate video + audio: FFmpeg joins them (no re-encoding, takes seconds).
      this.phase = 'joining';
      this.emit('change', this);
      try {
        const tmp = this.filePath + '.joining.mp4';
        const written = await muxAudioVideo(parts[0], parts[1], tmp, this._abort.signal);
        let target = written === tmp ? this.filePath : this.filePath.replace(/\.mp4$/i, '.mkv');
        if (await exists(target)) target = await uniquePath(path.dirname(target), path.basename(target));
        await rename(written, target);
        this.filePath = target;
        this.filename = path.basename(target);
        await Promise.all(parts.map((p) => unlink(p).catch(() => {})));
      } finally {
        this.phase = null;
      }
    }
    this.size = (await stat(this.filePath)).size;
  }

  toJSON() {
    return { ...super.toJSON(), quality: this.quality, qualityFallback: this.qualityFallback ?? null, hls: this.hls };
  }

  snapshot() {
    const s = super.snapshot();
    const tracks = this.hls?.tracks ?? [];
    const total = tracks.reduce((a, t) => a + t.segments.length, 0);
    const done = tracks.reduce((a, t) => a + t.next, 0);
    const bytes = this.downloaded;
    const progress = this.status === 'completed' ? 1 : total ? done / total : null;
    // Size is unknown until the end; estimate from the average segment so far.
    const estimate = this.status !== 'completed' && done > 0 ? Math.round((bytes / done) * total) : null;
    return {
      ...s,
      progress,
      size: this.status === 'completed' ? this.size : estimate,
      sizeEstimated: this.status !== 'completed',
      resumable: true,
      segments: [],
      phase: this.phase,
      hlsInfo: total ? { done, total, resolution: this.hls.variant?.[0] ?? null, separateAudio: tracks.length > 1 } : null,
    };
  }
}
