import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DownloadManager } from '../src/manager.js';
import { exists } from '../src/util.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DATA = randomBytes(3 * 1024 * 1024);
let tmp, base, server;

before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'blitz-confirm-'));
  server = http.createServer(async (req, res) => {
    const slow = req.url.includes('slow');
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
    const start = m ? +m[1] : 0;
    const end = m && m[2] ? +m[2] : DATA.length - 1;
    res.writeHead(m ? 206 : 200, {
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      ...(m ? { 'Content-Range': `bytes ${start}-${end}/${DATA.length}` } : {}),
    });
    for (let p = start; p <= end && !res.destroyed; p += 65536) {
      res.write(DATA.subarray(p, Math.min(p + 65536, end + 1)));
      if (slow) await sleep(25);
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

async function makeManager(name) {
  const dir = path.join(tmp, name);
  const m = new DownloadManager({ dataFile: path.join(dir, 'state.json'), defaults: { downloadDir: dir, maxConcurrent: 3, connections: 4 } });
  await m.init();
  return { m, dir };
}
const until = async (fn) => {
  for (let i = 0; i < 2000 && !fn(); i++) await sleep(10);
};

test('popup open: the download already runs; Start with a new name and folder moves what was downloaded', async () => {
  const { m, dir } = await makeManager('start');
  let asked = 0;
  m.on('needs-confirm', () => asked++);
  const d = m.add({ url: `${base}/slow/movie.mkv`, confirm: true });
  assert.equal(asked, 1);
  assert.equal(d.awaitingConfirm, true);
  await until(() => d.downloaded > 400_000); // downloading quietly while the user decides
  const had = d.downloaded;
  assert.ok(had > 0 && had < DATA.length);

  const chosen = path.join(tmp, 'chosen folder');
  await m.confirm(d.id, { action: 'start', dir: chosen, filename: 'My Movie.mkv' });
  assert.equal(d.awaitingConfirm, false);
  assert.ok(d.downloaded >= had, 'progress kept after the move');
  await until(() => d.status === 'completed');
  assert.equal(d.filePath, path.join(chosen, 'My Movie.mkv'));
  assert.deepEqual(await readFile(d.filePath), DATA);
  const leftovers = await readdir(path.join(dir, 'Video')).catch(() => []);
  assert.deepEqual(leftovers, [], 'nothing left in the original folder');
  await m.shutdown();
});

test('Download Later keeps the progress and waits; Start now finishes it', async () => {
  const { m } = await makeManager('later');
  const d = m.add({ url: `${base}/slow/archive.zip`, confirm: true });
  await until(() => d.downloaded > 300_000);
  await m.confirm(d.id, { action: 'later' });
  assert.equal(d.status, 'scheduled');
  const kept = d.downloaded;
  assert.ok(kept > 0, 'what was downloaded is kept');
  await sleep(200);
  assert.equal(d.downloaded, kept, 'no longer downloading');
  m.resume(d.id);
  await until(() => d.status === 'completed');
  assert.deepEqual(await readFile(d.filePath), DATA);
  await m.shutdown();
});

test('Cancel removes the download and its partial file', async () => {
  const { m } = await makeManager('cancel');
  const d = m.add({ url: `${base}/slow/setup.exe`, confirm: true });
  await until(() => d.downloaded > 200_000);
  const part = d._partFiles()[0];
  assert.ok(await exists(part));
  await m.confirm(d.id, { action: 'cancel' });
  assert.equal(m.get(d.id), undefined);
  assert.equal(await exists(part), false, 'partial file deleted');
  await m.shutdown();
});

test('finished before the user answered: Start with another folder moves the finished file', async () => {
  const { m } = await makeManager('done');
  const d = m.add({ url: `${base}/song.mp3`, confirm: true });
  await until(() => d.status === 'completed');
  const other = path.join(tmp, 'music here');
  await m.confirm(d.id, { action: 'start', dir: other });
  assert.equal(d.filePath, path.join(other, 'song.mp3'));
  assert.deepEqual(await readFile(d.filePath), DATA);
  await m.shutdown();
});

test('without "ask first" nothing waits for an answer', async () => {
  const { m } = await makeManager('plain');
  let asked = 0;
  m.on('needs-confirm', () => asked++);
  const d = m.add({ url: `${base}/plain.bin` });
  assert.equal(d.awaitingConfirm, false);
  assert.equal(asked, 0);
  await until(() => d.status === 'completed');
  await m.shutdown();
});
