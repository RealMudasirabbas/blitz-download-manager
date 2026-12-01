import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Download } from '../src/downloader.js';
import { HlsDownload, parsePlaylist } from '../src/hls.js';
import { RateLimiter } from '../src/limiter.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FILE = randomBytes(1024 * 1024);
const SEGMENTS = Array.from({ length: 12 }, () => randomBytes(200_000 + Math.floor(Math.random() * 50_000)));
const INIT = randomBytes(1000);
let tmp, base, server;

const media = (n, extra = '') =>
  `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:6\n${extra}` +
  SEGMENTS.slice(0, n).map((_, i) => `#EXTINF:6.0,\nseg${i}.ts`).join('\n') +
  '\n#EXT-X-ENDLIST\n';

before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'blitz-feat-'));
  server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const p = u.pathname;
    const slow = u.searchParams.has('slow') || p.includes('/slow/');
    if (p === '/file.bin') {
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
      const start = m ? +m[1] : 0;
      const end = m && m[2] ? +m[2] : FILE.length - 1;
      res.writeHead(m ? 206 : 200, {
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        ...(m ? { 'Content-Range': `bytes ${start}-${end}/${FILE.length}` } : {}),
      });
      return res.end(FILE.subarray(start, end + 1));
    }
    if (p.endsWith('master.m3u8')) {
      return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360\nlow/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720\nhigh/index.m3u8\n');
    }
    if (p.endsWith('/fmp4/index.m3u8')) return res.end(media(12, '#EXT-X-MAP:URI="init.mp4"\n'));
    if (p.endsWith('/enc/index.m3u8')) return res.end(media(12, '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n'));
    if (p.endsWith('/live/index.m3u8')) return res.end(media(12).replace('#EXT-X-ENDLIST\n', ''));
    if (p.endsWith('/low/index.m3u8')) return res.end('#EXTM3U\n#EXTINF:6,\nwrong.ts\n#EXT-X-ENDLIST\n');
    if (p.endsWith('index.m3u8')) return res.end(media(12));
    if (p.endsWith('init.mp4')) return res.end(INIT);
    const seg = /seg(\d+)\.ts$/.exec(p);
    if (seg) {
      if (slow) await sleep(150);
      return res.end(SEGMENTS[+seg[1]]);
    }
    res.writeHead(404).end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(tmp, { recursive: true, force: true });
});

test('rate limiter holds throughput near the limit', async () => {
  const lim = new RateLimiter(1_000_000);
  const t0 = Date.now();
  for (let i = 0; i < 40; i++) await lim.take(50_000); // 2 MB at 1 MB/s
  const secs = (Date.now() - t0) / 1000;
  assert.ok(secs > 0.8 && secs < 2.5, `took ${secs}s`);
});

test('per-download speed limit slows the download', async () => {
  const d = new Download({ url: `${base}/file.bin`, dir: tmp, connections: 4, minSegment: 64 * 1024, speedLimit: 512 * 1024 });
  const t0 = Date.now();
  await d.start();
  const secs = (Date.now() - t0) / 1000;
  assert.equal(d.status, 'completed', d.error);
  assert.ok(secs >= 1.2, `1 MB at 512 KB/s finished in ${secs}s`);
  assert.deepEqual(await readFile(d.filePath), FILE);
});

test('playlist parser handles master playlists and flags protected / live streams', () => {
  const master = parsePlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=10,RESOLUTION=1x1,CODECS="a,b"\nv.m3u8\n', 'http://h/a/m.m3u8');
  assert.equal(master.master, true);
  assert.equal(master.variants[0].uri, 'http://h/a/v.m3u8');
  assert.equal(master.variants[0].resolution, '1x1');
  const enc = parsePlaylist(media(2, '#EXT-X-KEY:METHOD=AES-128,URI="k"\n'), 'http://h/');
  assert.equal(enc.encrypted, true);
  assert.equal(parsePlaylist(media(2), 'http://h/').live, false);
  assert.throws(() => parsePlaylist('<html>', 'http://h/'));
});

test('HLS: picks the best quality and joins segments in order', async () => {
  const d = new HlsDownload({ url: `${base}/v/master.m3u8`, dir: tmp, connections: 4 });
  await d.start();
  assert.equal(d.status, 'completed', d.error);
  assert.ok(d.filename.endsWith('.ts'));
  assert.deepEqual(await readFile(d.filePath), Buffer.concat(SEGMENTS));
});

test('HLS: fMP4 streams include the init segment and save as .mp4', async () => {
  const d = new HlsDownload({ url: `${base}/fmp4/index.m3u8`, dir: tmp, filename: 'clip' });
  await d.start();
  assert.equal(d.status, 'completed', d.error);
  assert.equal(d.filename, 'clip.mp4');
  assert.deepEqual(await readFile(d.filePath), Buffer.concat([INIT, ...SEGMENTS]));
});

test('HLS: encrypted and live streams are refused with a clear message', async () => {
  const enc = new HlsDownload({ url: `${base}/enc/index.m3u8`, dir: tmp });
  await enc.start();
  assert.equal(enc.status, 'error');
  assert.match(enc.error, /encrypted|DRM/);
  const live = new HlsDownload({ url: `${base}/live/index.m3u8`, dir: tmp });
  await live.start();
  assert.match(live.error, /live/i);
});

test('HLS: pause and resume after restart gives an intact file', async () => {
  const d = new HlsDownload({ url: `${base}/slow/index.m3u8`, dir: tmp, connections: 2 });
  const run = d.start();
  await sleep(500);
  await d.pause();
  await run;
  assert.equal(d.status, 'paused');
  const { next } = d.hls.tracks[0];
  assert.ok(next > 0 && next < SEGMENTS.length, `next=${next}`);
  const restored = new HlsDownload(JSON.parse(JSON.stringify(d)));
  await restored.start();
  assert.equal(restored.status, 'completed', restored.error);
  assert.deepEqual(await readFile(restored.filePath), Buffer.concat(SEGMENTS));
});
