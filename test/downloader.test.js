import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Download } from '../src/downloader.js';
import { DownloadManager } from '../src/manager.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const DATA = randomBytes(6 * 1024 * 1024 + 12345);
let tmp;
let base;
let server;
let maxParallel = 0;

before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'blitz-test-'));
  let open = 0;
  server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const ranges = !u.pathname.startsWith('/norange');
    const delay = Number(u.searchParams.get('delay') || 0);
    const headers = { 'Content-Type': 'application/octet-stream' };
    if (u.pathname.startsWith('/named')) headers['Content-Disposition'] = `attachment; filename*=UTF-8''r%C3%A9sum%C3%A9%20file.bin`;
    let start = 0;
    let end = DATA.length - 1;
    let status = 200;
    const m = ranges && /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
    if (ranges) headers['Accept-Ranges'] = 'bytes';
    if (m) {
      start = Number(m[1]);
      end = m[2] ? Math.min(Number(m[2]), DATA.length - 1) : end;
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${DATA.length}`;
    }
    headers['Content-Length'] = end - start + 1;
    res.writeHead(status, headers);
    open++;
    maxParallel = Math.max(maxParallel, open);
    res.on('close', () => open--);
    for (let p = start; p <= end; p += 65536) {
      if (res.destroyed) return;
      res.write(DATA.subarray(p, Math.min(p + 65536, end + 1)));
      if (delay) await sleep(delay);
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

test('multi-connection download produces an identical file', async () => {
  maxParallel = 0;
  const d = new Download({ url: `${base}/file.bin?delay=2`, dir: tmp, connections: 8, minSegment: 128 * 1024 });
  await d.start();
  assert.equal(d.status, 'completed', d.error);
  assert.equal(d.filename, 'file.bin');
  assert.ok(d.resumable);
  assert.ok(maxParallel >= 4, `expected parallel connections, saw ${maxParallel}`);
  assert.equal(sha(await readFile(d.filePath)), sha(DATA));
});

test('server without range support falls back to one connection', async () => {
  maxParallel = 0;
  const d = new Download({ url: `${base}/norange/plain.bin`, dir: tmp, connections: 8 });
  await d.start();
  assert.equal(d.status, 'completed', d.error);
  assert.equal(d.resumable, false);
  assert.equal(maxParallel, 1);
  assert.equal(sha(await readFile(d.filePath)), sha(DATA));
});

test('pause and resume (including from saved state) gives an intact file', async () => {
  const d = new Download({ url: `${base}/big.bin?delay=30`, dir: tmp, connections: 4, minSegment: 128 * 1024 });
  const run = d.start();
  // Pause as soon as data is arriving (a fixed wait is too long on fast machines).
  while (d.downloaded < 256 * 1024) await sleep(5);
  await d.pause();
  await run;
  assert.equal(d.status, 'paused');
  const partial = d.downloaded;
  assert.ok(partial > 0 && partial < DATA.length, `partial=${partial}`);

  // simulate an app restart: rebuild the download from its JSON
  const restored = new Download(JSON.parse(JSON.stringify(d)));
  assert.equal(restored.downloaded, partial);
  restored.url = `${base}/big.bin`;
  await restored.start();
  assert.equal(restored.status, 'completed', restored.error);
  assert.equal(sha(await readFile(restored.filePath)), sha(DATA));
});

test('file name comes from Content-Disposition and duplicates get a suffix', async () => {
  const a = new Download({ url: `${base}/named`, dir: tmp });
  await a.start();
  const b = new Download({ url: `${base}/named`, dir: tmp });
  await b.start();
  assert.equal(a.filename, 'résumé file.bin');
  assert.equal(b.filename, 'résumé file (1).bin');
});

test('HTTP errors are reported, not thrown', async () => {
  const d = new Download({ url: 'http://127.0.0.1:1/nothing', dir: tmp });
  await d.start();
  assert.equal(d.status, 'error');
  assert.ok(d.error);
});

test('manager queues downloads and respects max concurrent', async () => {
  const dir = path.join(tmp, 'mgr');
  const m = new DownloadManager({ dataFile: path.join(dir, 'state.json'), defaults: { downloadDir: dir, maxConcurrent: 2, connections: 2 } });
  await m.init();
  let peak = 0;
  m.on('update', () => { peak = Math.max(peak, m.downloads.filter((d) => d.status === 'downloading').length); });
  for (let i = 0; i < 4; i++) m.add({ url: `${base}/q${i}.bin` });
  assert.equal(m.downloads.filter((d) => d.status === 'downloading').length, 2);
  while (m.downloads.some((d) => d.status !== 'completed' && d.status !== 'error')) await sleep(50);
  assert.ok(m.downloads.every((d) => d.status === 'completed'));
  assert.equal(peak, 2);
  // .bin has no category, so files are sorted into the "Other" sub-folder
  assert.equal((await readdir(path.join(dir, 'Other'))).filter((f) => f.endsWith('.bin')).length, 4);
  await m.shutdown();
  assert.throws(() => m.add({ url: 'ftp://x/y' }));
});
