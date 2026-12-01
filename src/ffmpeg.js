// FFmpeg helpers: join separate video + audio tracks, and download DASH streams.
// FFmpeg is bundled through the ffmpeg-static package (a separate GPL program, see README).
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import ffmpegStatic from 'ffmpeg-static';

/** Path to ffmpeg.exe. Inside the packaged app it lives in app.asar.unpacked. */
export function ffmpegPath() {
  const p = String(ffmpegStatic || '').replace(`app.asar${process.platform === 'win32' ? '\\' : '/'}`, `app.asar.unpacked${process.platform === 'win32' ? '\\' : '/'}`);
  if (!p || !existsSync(p)) throw new Error('FFmpeg is missing, so separate video and audio tracks cannot be joined');
  return p;
}

/** Run ffmpeg; resolves with stderr text, rejects with its last error lines. */
export function runFfmpeg(args, { signal, onStderr, onStdout, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(ffmpegPath(), ['-hide_banner', '-nostdin', ...args], { windowsHide: true, cwd });
    let err = '';
    proc.stderr.on('data', (c) => {
      const s = c.toString();
      err = (err + s).slice(-20_000);
      onStderr?.(s);
    });
    if (onStdout) proc.stdout.on('data', (c) => onStdout(c.toString()));
    else proc.stdout.resume();
    const onAbort = () => proc.kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    proc.on('error', reject);
    proc.on('close', (code, sig) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return reject(new Error('aborted'));
      if (code === 0) return resolve(err);
      const lines = err.trim().split(/\r?\n/).slice(-3).join(' | ');
      const how = sig ? `stopped by ${sig}` : `exit code ${code}`;
      reject(new Error(`FFmpeg failed (${how})${lines ? ': ' + lines : ''}`));
    });
  });
}

/**
 * Join a video-only file and an audio-only file into one file without re-encoding (fast,
 * no quality loss). Tries MP4 first; if the codecs don't fit in MP4, falls back to MKV.
 * Returns the path actually written.
 */
export async function muxAudioVideo(videoFile, audioFile, outFile, signal) {
  const base = ['-y', '-i', videoFile, '-i', audioFile, '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy'];
  const attempts = [
    [...base, '-bsf:a', 'aac_adtstoasc', '-movflags', '+faststart', outFile], // AAC from .ts segments
    [...base, '-movflags', '+faststart', outFile],
    [...base, outFile.replace(/\.mp4$/i, '.mkv')],
  ];
  let last;
  for (const args of attempts) {
    try {
      await runFfmpeg(args, { signal });
      return args.at(-1);
    } catch (e) {
      if (signal?.aborted) throw e;
      last = e;
      await unlink(args.at(-1)).catch(() => {});
    }
  }
  throw last;
}

const toSeconds = (h, m, s) => Number(h) * 3600 + Number(m) * 60 + Number(s);

/**
 * List the streams FFmpeg sees in an input (used to pick a DASH quality):
 * { duration, video: [{ index, height, bitrate }], audio: [{ index, bitrate }] }
 */
export async function probeStreams(input, headerArgs = []) {
  let text = '';
  try {
    await runFfmpeg([...headerArgs, '-i', input], { onStderr: (s) => (text += s) });
  } catch {
    // "At least one output file must be specified" is expected: we only wanted the listing.
  }
  const d = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(text);
  const video = [];
  const audio = [];
  for (const m of text.matchAll(/Stream #0:(\d+)[^:]*:\s*(Video|Audio):([^\n]*)/g)) {
    const [, index, kind, rest] = m;
    const kbps = Number(/(\d+) kb\/s/.exec(rest)?.[1] || 0);
    if (kind === 'Video') {
      const res = /\b(\d{2,5})x(\d{2,5})\b/.exec(rest);
      video.push({ index: Number(index), height: res ? Number(res[2]) : 0, bitrate: kbps });
    } else audio.push({ index: Number(index), bitrate: kbps });
  }
  return { duration: d ? toSeconds(d[1], d[2], d[3]) : null, video, audio, raw: text };
}
