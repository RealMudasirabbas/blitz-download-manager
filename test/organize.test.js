import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { categoryOf } from '../src/categories.js';
import { scheduleAction, normalizeSchedule } from '../src/scheduler.js';
import { DownloadManager } from '../src/manager.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const at = (day, hh, mm = 0) => new Date(2026, 10, 29 + day, hh, mm); // 29 Nov 2026 is a Sunday (day 0)

let tmp, base, server;
before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'blitz-org-'));
  const body = Buffer.alloc(300_000, 7);
  server = http.createServer(async (req, res) => {
    await sleep(req.url.includes('slow') ? 400 : 0);
    res.writeHead(200, { 'Content-Length': body.length });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(tmp, { recursive: true, force: true });
});

test('categories by file extension', () => {
  assert.equal(categoryOf('Movie.2026.1080p.MKV'), 'Video');
  assert.equal(categoryOf('song.flac'), 'Music');
  assert.equal(categoryOf('setup.exe'), 'Programs');
  assert.equal(categoryOf('report.pdf'), 'Documents');
  assert.equal(categoryOf('archive.7z'), 'Compressed');
  assert.equal(categoryOf('https://x.com/a/photo.webp?w=1'), 'Images');
  assert.equal(categoryOf('noextension'), 'Other');
  assert.equal(categoryOf(null), 'Other');
});

test('scheduler without a stop time starts once per chosen day', () => {
  const s = normalizeSchedule({ enabled: true, start: '02:00', days: [1, 2, 3, 4, 5] }); // weekdays
  const st = { active: false, lastStartDay: null };
  assert.equal(scheduleAction(s, at(1, 1, 59), st), null); // Monday before start
  assert.equal(scheduleAction(s, at(1, 2, 0), st), 'start');
  assert.equal(scheduleAction(s, at(1, 9, 0), st), null); // only once that day
  assert.equal(scheduleAction(s, at(2, 2, 30), st), 'start'); // Tuesday
  assert.equal(scheduleAction(s, at(6, 3, 0), st), null); // Saturday not chosen
});

test('scheduler window crossing midnight starts and stops', () => {
  const s = normalizeSchedule({ enabled: true, start: '23:00', stop: '07:00', days: [5] }); // Friday night only
  const st = { active: false, lastStartDay: null };
  assert.equal(scheduleAction(s, at(5, 22, 59), st), null);
  assert.equal(scheduleAction(s, at(5, 23, 0), st), 'start');
  assert.equal(scheduleAction(s, at(6, 3, 0), st), null); // still running Saturday 3am
  assert.equal(scheduleAction(s, at(6, 7, 0), st), 'stop');
  assert.equal(scheduleAction(s, at(6, 23, 30), st), null); // Saturday night not chosen
  assert.equal(scheduleAction(normalizeSchedule({ ...s, enabled: false }), at(5, 23, 30), st), null);
});

test('normalizeSchedule rejects bad input', () => {
  const s = normalizeSchedule({ enabled: 1, start: '25:99', stop: 'x', days: [9, 'a'] });
  assert.equal(s.enabled, true);
  assert.equal(s.start, '02:00');
  assert.equal(s.stop, '');
  assert.deepEqual(s.days, [0, 1, 2, 3, 4, 5, 6]);
});

test('manager: "download later" waits for the scheduler, files go to category folders', async () => {
  const dir = path.join(tmp, 'm1');
  const m = new DownloadManager({ dataFile: path.join(dir, 'state.json'), defaults: { downloadDir: dir, maxConcurrent: 3, connections: 2 } });
  await m.init();
  m.updateSettings({ schedule: { enabled: true, start: '02:00', stop: '06:00', days: [0, 1, 2, 3, 4, 5, 6] } });
  await m.checkSchedule(at(1, 12, 0)); // outside the window
  const later = m.add({ url: `${base}/slow/clip.mp4`, later: true });
  const now = m.add({ url: `${base}/song.mp3` });
  assert.equal(later.status, 'scheduled');

  await m.checkSchedule(at(1, 1, 0));
  assert.equal(later.status, 'scheduled', 'still waiting before 02:00');
  assert.equal(await m.checkSchedule(at(1, 2, 0)), 'start');
  assert.ok(['queued', 'downloading'].includes(later.status));
  await sleep(100);
  assert.equal(await m.checkSchedule(at(1, 6, 0)), 'stop');
  assert.equal(later.status, 'scheduled', 'stop time puts it back to wait');

  m.resume(later.id); // "start now" by hand
  while (![later, now].every((d) => d.status === 'completed')) await sleep(30);
  assert.equal(path.dirname(later.filePath), path.join(dir, 'Video'));
  assert.equal(path.dirname(now.filePath), path.join(dir, 'Music'));
  assert.equal(later.snapshot().category, 'Video');
  await m.shutdown();
});

test('manager: a hand-picked folder is not sorted', async () => {
  const dir = path.join(tmp, 'm2');
  const m = new DownloadManager({ dataFile: path.join(dir, 'state.json'), defaults: { downloadDir: dir, maxConcurrent: 3, connections: 2 } });
  await m.init();
  const custom = path.join(tmp, 'custom');
  const d = m.add({ url: `${base}/movie.mkv`, dir: custom });
  while (d.status !== 'completed') await sleep(30);
  assert.equal(path.dirname(d.filePath), custom);
  m.updateSettings({ sortByType: false });
  const e = m.add({ url: `${base}/other.mkv` });
  while (e.status !== 'completed') await sleep(30);
  assert.equal(path.dirname(e.filePath), dir);
  await m.shutdown();
});
