// How Blitz copes with picky video hosts: single-use playlists, bot checks, and clear errors.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { HlsDownload } from '../src/hls.js';
import { Download } from '../src/downloader.js';
import { DownloadManager } from '../src/manager.js';

const SEGS = Array.from({ length: 6 }, () => randomBytes(50_000));
const playlist = (prefix) => '#EXTM3U\n#EXT-X-TARGETDURATION:2\n' + SEGS.map((_, i) => `#EXTINF:2,\n${prefix}${i}.bin`).join('\n') + '\n#EXT-X-ENDLIST\n';
let tmp, base, server;
let playlistLoads = 0;

before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'blitz-hosts-'));
  server = http.createServer((req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    if (p === '/once/get_stream') {
      // single-use playlist: the player already loaded it, any further load is refused
      playlistLoads++;
      return res.writeHead(403).end('used');
    }
    const seg = /\/(?:once|gated)\/s(\d+)\.bin$/.exec(p);
    if (seg) {
      if (p.startsWith('/gated') && +seg[1] === 3) return res.writeHead(403).end(); // one part refused
      return res.end(SEGS[+seg[1]]);
    }
    if (p === '/gated/list') return res.end(playlist('s'));
    if (p === '/abr/master.m3u8') {
      return res.end('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\nhigh.m3u8\n');
    }
    if (p === '/abr/high.m3u8' || p === '/abr/low.m3u8') return res.writeHead(403).end(); // only the player may load these
    if (/^\/abr\/s\d+\.bin$/.test(p)) return res.end(SEGS[+/s(\d+)/.exec(p)[1]]);
    if (p === '/fresh/master.m3u8') return res.writeHead(403).end();
    if (p === '/cf/file.zip') {
      res.writeHead(403, { Server: 'cloudflare', 'cf-mitigated': 'challenge', 'Content-Type': 'text/html' });
      return res.end('<title>Just a moment...</title>');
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

test("single-use playlist: Blitz uses the player's copy instead of loading it again", async () => {
  const url = `${base}/once/get_stream`;
  const d = new HlsDownload({ url, dir: tmp, filename: 'show', playlists: { [url]: playlist('s') } });
  await d.start();
  assert.equal(d.status, 'completed', d.error);
  assert.equal(playlistLoads, 0, 'the playlist address was not loaded again');
  assert.deepEqual(await readFile(d.filePath), Buffer.concat(SEGS));
});

test('the manager passes the playlists through, and ignores junk', async () => {
  const dir = path.join(tmp, 'm');
  const m = new DownloadManager({ dataFile: path.join(dir, 'state.json'), defaults: { downloadDir: dir, maxConcurrent: 2, connections: 2 } });
  await m.init();
  const url = `${base}/once/get_stream`;
  const d = m.add({ url, kind: 'hls', playlists: { [url]: playlist('s'), 'javascript:alert(1)': 'x', [`${base}/n`]: 42 } });
  assert.deepEqual(Object.keys(d.playlists), [url]);
  while (!['completed', 'error'].includes(d.status)) await new Promise((r) => setTimeout(r, 20));
  assert.equal(d.status, 'completed', d.error);
  await m.shutdown();
});

test('the site refuses the wanted quality: Blitz uses the quality the player already loaded', async () => {
  const url = `${base}/abr/master.m3u8`;
  // The player has played only a few seconds: it loaded the master and the 360p playlist, not 1080p.
  const d = new HlsDownload({ url, dir: tmp, filename: 'Episode 5 1080p', quality: 1080, playlists: { [`${base}/abr/low.m3u8`]: playlist('s') } });
  await d.start();
  assert.equal(d.status, 'completed', d.error);
  assert.deepEqual(d.qualityFallback, { wanted: 1080, got: 360 });
  assert.match(path.basename(d.filePath), /Episode 5 360p/); // the name tells the truth
  assert.deepEqual(await readFile(d.filePath), Buffer.concat(SEGS));
});

test('with nothing to fall back on, the 1080p refusal is still reported', async () => {
  const d = new HlsDownload({ url: `${base}/abr/master.m3u8`, dir: tmp, filename: 'ep', quality: 1080 });
  await d.start();
  assert.equal(d.status, 'error');
  assert.equal(d.qualityFallback, null);
});

test('refused at the very start: the message says to reload the page, not that the link expired', async () => {
  const d = new HlsDownload({ url: `${base}/fresh/master.m3u8`, dir: tmp, filename: 'ep' });
  await d.start();
  assert.equal(d.status, 'error');
  assert.equal(d.linkExpired, true); // "Refresh link" (click Download on the site again) still works
  assert.match(d.error, /HTTP 403/);
  assert.match(d.error, /Reload the web page, play the video/);
  assert.doesNotMatch(d.error, /expired/);
});

test('errors say which part was refused', async () => {
  const d = new HlsDownload({ url: `${base}/gated/list`, dir: tmp, filename: 'gated', connections: 1 });
  await d.start();
  assert.equal(d.status, 'error');
  assert.equal(d.linkExpired, true);
  assert.match(d.error, /part 4 of 6/);
});

test('a Cloudflare bot check is reported as such, not as an expired link, and not retried', async () => {
  const t0 = Date.now();
  const d = new Download({ url: `${base}/cf/file.zip`, dir: tmp });
  await d.start();
  assert.equal(d.status, 'error');
  assert.equal(d.linkExpired, false);
  assert.match(d.error, /bot check/);
  assert.ok(Date.now() - t0 < 1500, 'gave up at once');
});
