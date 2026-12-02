// Moving the old Downloads\FastDL\<type> layout to IDM-style Downloads\<type>.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DownloadManager } from '../src/manager.js';
import { exists } from '../src/util.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DATA = randomBytes(2 * 1024 * 1024);
let tmp, base, server;

before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'blitz-relocate-'));
  server = http.createServer(async (req, res) => {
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
      if (req.url.includes('slow')) await sleep(30);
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

test('a folder per type (Video -> its own folder), and moving downloads keeps their state', async () => {
  const main = path.join(tmp, 'D', 'Downloads');
  const movies = path.join(tmp, 'D', 'movies');
  const m = new DownloadManager({ dataFile: path.join(tmp, 'pertype.json'), defaults: { downloadDir: main, maxConcurrent: 3, connections: 2 } });
  await m.init();
  m.updateSettings({ categoryDirs: { Video: movies, Bogus: '/x', Music: '  ' } });
  assert.deepEqual(m.settings.categoryDirs, { Video: movies }, 'unknown types and blanks dropped');

  const film = m.add({ url: `${base}/film.mp4` });
  const zip = m.add({ url: `${base}/stuff.zip` });
  const part = m.add({ url: `${base}/slow/big.rar` });
  while (film.status !== 'completed' || zip.status !== 'completed') await sleep(20);
  assert.equal(path.dirname(film.filePath), movies, 'videos go to their own folder');
  assert.equal(path.dirname(zip.filePath), path.join(main, 'Compressed'), 'others: <download folder>\\<type>');

  // Move a finished file and a running download elsewhere.
  const elsewhere = path.join(tmp, 'elsewhere');
  await m.move(film.id, { dir: elsewhere });
  assert.equal(film.filePath, path.join(elsewhere, 'film.mp4'));
  assert.equal(film.status, 'completed');
  assert.deepEqual(await readFile(film.filePath), DATA);
  while (part.downloaded < 200_000) await sleep(20);
  await m.move(part.id, { dir: elsewhere });
  assert.ok(['queued', 'downloading'].includes(part.status), 'a running download carries on after the move');
  while (part.status !== 'completed') await sleep(20);
  assert.equal(part.filePath, path.join(elsewhere, 'big.rar'));
  assert.deepEqual(await readFile(part.filePath), DATA);
  await m.shutdown();
});

test('old Downloads\\FastDL\\<type> files move to Downloads\\<type>, partial downloads keep their progress', async () => {
  const downloads = path.join(tmp, 'Downloads');
  const old = path.join(downloads, 'FastDL');
  const dataFile = path.join(tmp, 'state.json');

  // Old layout: a finished video, a half-done zip (paused), and a stray file nobody tracks.
  let m = new DownloadManager({ dataFile, defaults: { downloadDir: old, maxConcurrent: 3, connections: 2 } });
  await m.init();
  const video = m.add({ url: `${base}/movie.mkv` });
  const zip = m.add({ url: `${base}/slow/archive.zip` });
  while (video.status !== 'completed') await sleep(20);
  while (zip.downloaded < 300_000) await sleep(20);
  await m.pause(zip.id);
  const had = zip.downloaded;
  await mkdir(path.join(old, 'Other'), { recursive: true });
  await writeFile(path.join(old, 'Other', 'notes.txt'), 'hello');
  assert.equal(path.dirname(video.filePath), path.join(old, 'Video'));
  await m.shutdown();

  // Next start: hold the queue, move, then start (what the desktop app does).
  m = new DownloadManager({ dataFile, defaults: { downloadDir: old, maxConcurrent: 3, connections: 2 } });
  await m.init({ startQueue: false });
  m.updateSettings({ downloadDir: downloads });
  const moved = await m.relocateBase(old, downloads);
  m.startQueue();
  assert.ok(moved >= 3, `moved ${moved}`);

  const v = m.downloads.find((d) => d.filename === 'movie.mkv');
  const z = m.downloads.find((d) => d.filename === 'archive.zip');
  assert.equal(v.filePath, path.join(downloads, 'Video', 'movie.mkv'));
  assert.deepEqual(await readFile(v.filePath), DATA);
  assert.equal(z.status, 'paused', 'status unchanged by the move');
  assert.equal(z.downloaded, had, 'progress kept');
  assert.equal(await exists(path.join(downloads, 'Other', 'notes.txt')), true, 'untracked files moved too');
  assert.equal(await exists(old), false, 'old folder removed');

  m.resume(z.id);
  while (z.status !== 'completed') await sleep(20);
  assert.equal(z.filePath, path.join(downloads, 'Compressed', 'archive.zip'));
  assert.deepEqual(await readFile(z.filePath), DATA);

  // New downloads now go straight into Downloads\<type>.
  const song = m.add({ url: `${base}/song.mp3` });
  while (song.status !== 'completed') await sleep(20);
  assert.equal(path.dirname(song.filePath), path.join(downloads, 'Music'));
  await m.shutdown();
});
