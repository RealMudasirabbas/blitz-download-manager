import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Download } from '../src/downloader.js';
import { HlsDownload } from '../src/hls.js';
import { DownloadManager } from '../src/manager.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SIZE = 3 * 1024 * 1024;
const FILE = randomBytes(SIZE);
const OTHER = randomBytes(SIZE); // a different file of the same size
const SEGS = Array.from({ length: 10 }, () => randomBytes(100_000));

// Links carry a token, like signed CDN links. A token "dies" after it has served `budget` bytes.
const tokens = new Map(); // token -> { left, served }
const issue = (budget = Infinity) => {
  const t = Math.random().toString(36).slice(2);
  tokens.set(t, { left: budget, served: 0 });
  return t;
};
let etag = '"v1"';
let tmp, base, server;

before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'blitz-refresh-'));
  server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const tok = tokens.get(u.searchParams.get('token'));
    if (!tok || tok.left <= 0) return res.writeHead(403).end('expired');

    if (u.pathname.endsWith('.m3u8')) {
      const t = u.searchParams.get('token');
      res.end('#EXTM3U\n#EXT-X-TARGETDURATION:2\n' + SEGS.map((_, i) => `#EXTINF:2,\nseg${i}.ts?token=${t}`).join('\n') + '\n#EXT-X-ENDLIST\n');
      return;
    }
    const seg = /seg(\d+)\.ts$/.exec(u.pathname);
    if (seg) {
      const body = SEGS[+seg[1]];
      tok.left -= body.length;
      tok.served += body.length;
      await sleep(20);
      return res.end(body);
    }

    const data = u.pathname.startsWith('/other') ? OTHER : FILE;
    const headers = { 'Accept-Ranges': 'bytes', ETag: etag };
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
    const ifRange = req.headers['if-range'];
    const useRange = m && (!ifRange || ifRange === etag); // If-Range: version changed -> whole file
    const start = useRange ? +m[1] : 0;
    const end = useRange && m[2] ? +m[2] : data.length - 1;
    if (useRange) headers['Content-Range'] = `bytes ${start}-${end}/${data.length}`;
    headers['Content-Length'] = end - start + 1;
    res.writeHead(useRange ? 206 : 200, headers);
    for (let p = start; p <= end && !res.destroyed; p += 65536) {
      if (tok.left <= 0) return res.destroy(); // token died mid-transfer
      const chunk = data.subarray(p, Math.min(p + 65536, end + 1));
      tok.left -= chunk.length;
      tok.served += chunk.length;
      res.write(chunk);
      await sleep(4);
    }
    res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(tmp, { recursive: true, force: true });
});

test('expired link: stops with "refresh link", a fresh link continues where it stopped', async () => {
  const oldTok = issue(SIZE * 0.4); // dies at about 40%
  const d = new Download({ url: `${base}/file.bin?token=${oldTok}`, dir: tmp, connections: 4, minSegment: 64 * 1024 });
  await d.start();
  assert.equal(d.status, 'error');
  assert.equal(d.linkExpired, true);
  assert.match(d.error, /Refresh link/);
  const had = d.downloaded;
  assert.ok(had > 0 && had < SIZE, `had ${had}`);

  const newTok = issue();
  await d.refreshLink(`${base}/file.bin?token=${newTok}`);
  assert.equal(d.linkExpired, false);
  await d.start();
  assert.equal(d.status, 'completed', d.error);
  assert.deepEqual(await readFile(d.filePath), FILE);
  // The new link didn't start over: it sent clearly less than the whole file. (The server's count
  // runs a little high: when a connection's work is split, the old response is cancelled only after
  // some extra bytes are already in the network buffer.)
  const served = tokens.get(newTok).served;
  assert.ok(served < SIZE - had * 0.5, `new link served ${served} of ${SIZE}, ${had} was already downloaded`);
});

test('a fresh link to a different file is refused, even with the same size', async () => {
  const d = new Download({ url: `${base}/file.bin?token=${issue(SIZE * 0.3)}`, dir: tmp, connections: 2, minSegment: 64 * 1024 });
  await d.start();
  assert.equal(d.linkExpired, true);
  const before = d.url;
  await assert.rejects(d.refreshLink(`${base}/other/file.bin?token=${issue()}`), /different file/);
  assert.equal(d.url, before, 'old link kept');
});

test('if the file on the server changes between resumes, Blitz stops instead of mixing versions', async () => {
  etag = '"v1"';
  const d = new Download({ url: `${base}/file.bin?token=${issue(SIZE * 0.5)}`, dir: tmp, connections: 2, minSegment: 64 * 1024 });
  await d.start();
  assert.equal(d.status, 'error');
  etag = '"v2"'; // the publisher replaced the file
  tokens.set(new URL(d.url).searchParams.get('token'), { left: Infinity, served: 0 }); // old link works again
  await d.start();
  assert.equal(d.status, 'error');
  assert.match(d.error, /changed/);
  etag = '"v1"';
});

test('manager: "waiting for a new link" turns the next matching download into a refresh', async () => {
  const dir = path.join(tmp, 'mgr');
  const m = new DownloadManager({ dataFile: path.join(dir, 'state.json'), defaults: { downloadDir: dir, maxConcurrent: 3, connections: 2 } });
  await m.init();
  const d = m.add({ url: `${base}/file.bin?token=${issue(SIZE * 0.3)}`, headers: { Referer: 'https://example.com/download-page' } });
  while (d.status !== 'error') await sleep(30);
  assert.equal(d.snapshot().pageUrl, 'https://example.com/download-page');

  m.waitForLink(d.id);
  assert.equal(m.list().find((x) => x.id === d.id).waitingForLink, true);
  assert.equal(await m.takeAsRefresh(`${base}/other/file.bin?token=${issue()}`), null, 'different file: not taken');
  const taken = await m.takeAsRefresh(`${base}/file.bin?token=${issue()}`);
  assert.equal(taken, d, 'same file: refreshes the waiting download');
  assert.equal(m.list().find((x) => x.id === d.id).waitingForLink, false);
  while (d.status !== 'completed') await sleep(30);
  assert.deepEqual(await readFile(d.filePath), FILE);
  assert.equal(m.downloads.length, 1, 'no duplicate download was created');
  await m.shutdown();
});

test('HLS: an expired stream link is refreshed and finished without re-downloading parts', async () => {
  const oldTok = issue(SEGS[0].length * 4); // dies after 4 of 10 parts
  const d = new HlsDownload({ url: `${base}/v/index.m3u8?token=${oldTok}`, dir: tmp, filename: 'clip', connections: 2 });
  await d.start();
  assert.equal(d.status, 'error');
  assert.equal(d.linkExpired, true);
  const doneBefore = d.hls.tracks[0].next;
  assert.ok(doneBefore > 0 && doneBefore < SEGS.length);

  const newTok = issue();
  await d.refreshLink(`${base}/v/index.m3u8?token=${newTok}`);
  await d.start();
  assert.equal(d.status, 'completed', d.error);
  assert.deepEqual(await readFile(d.filePath), Buffer.concat(SEGS));
  const partsFromNewLink = tokens.get(newTok).served / SEGS[0].length;
  assert.ok(partsFromNewLink <= SEGS.length - doneBefore + 0.01, `new link served ${partsFromNewLink} parts`);
});
