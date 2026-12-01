import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expandPattern, hasPattern } from '../src/batch.js';
import { parseChecksum } from '../src/checksum.js';
import { runFfmpeg, probeStreams } from '../src/ffmpeg.js';
import { HlsDownload } from '../src/hls.js';
import { DashDownload } from '../src/dash.js';
import { DownloadManager } from '../src/manager.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let tmp, media, base, server;
const FILE = Buffer.from('hello blitz '.repeat(50_000));
const FILE_SHA256 = createHash('sha256').update(FILE).digest('hex');

before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'blitz-extra-'));
  media = path.join(tmp, 'media');
  await mkdir(path.join(media, 'hls'), { recursive: true });
  await mkdir(path.join(media, 'dash'), { recursive: true });
  // A 6 s test clip with picture and sound...
  const src = ['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6'];
  const enc = ['-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-c:a', 'aac', '-b:a', '64k'];
  // ...as HLS with the sound in its own playlist (like many 4K streams)...
  await runFfmpeg([
    '-y', ...src, ...enc, '-map', '0:v', '-map', '1:a',
    '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod',
    '-master_pl_name', 'master.m3u8', '-var_stream_map', 'v:0,agroup:aud a:0,agroup:aud,default:yes',
    '-hls_segment_filename', path.join(media, 'hls', 's%v_%03d.ts'), path.join(media, 'hls', 'p%v.m3u8'),
  ]);
  // ...and as DASH (always separate video and audio). The DASH writer puts its chunks in the
  // working folder, so run it inside the output folder.
  await runFfmpeg(['-y', ...src, ...enc, '-map', '0:v', '-map', '1:a', '-f', 'dash', '-seg_duration', '2', 'stream.mpd'], {
    cwd: path.join(media, 'dash'),
  });
  await writeFile(path.join(media, 'dash', 'drm.mpd'), '<?xml version="1.0"?><MPD type="static"><Period><AdaptationSet><ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011"/></AdaptationSet></Period></MPD>');

  server = http.createServer(async (req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.startsWith('/file')) {
      res.writeHead(200, { 'Content-Length': FILE.length });
      return res.end(FILE);
    }
    try {
      const body = await readFile(path.join(media, path.normalize(p).replace(/^[/\\]+/, '')));
      res.writeHead(200);
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(tmp, { recursive: true, force: true });
});

test('batch patterns expand like IDM', () => {
  assert.deepEqual(expandPattern('http://x/p[08-11].jpg'), ['http://x/p08.jpg', 'http://x/p09.jpg', 'http://x/p10.jpg', 'http://x/p11.jpg']);
  assert.deepEqual(expandPattern('http://x/e[1-7:3].mp4'), ['http://x/e1.mp4', 'http://x/e4.mp4', 'http://x/e7.mp4']);
  assert.deepEqual(expandPattern('http://x/[a-c].zip'), ['http://x/a.zip', 'http://x/b.zip', 'http://x/c.zip']);
  assert.equal(expandPattern('http://x/s[1-2]/e[1-3].mp4').length, 6);
  assert.deepEqual(expandPattern('http://[::1]:8080/a?x[]=1'), ['http://[::1]:8080/a?x[]=1']); // ordinary brackets untouched
  assert.equal(hasPattern('http://x/a.zip'), false);
  assert.throws(() => expandPattern('http://x/[0-9999]/[0-9].jpg'), /more than/);
});

test('checksums are read the way websites publish them', () => {
  assert.deepEqual(parseChecksum(`SHA-256: ${FILE_SHA256.toUpperCase()}`), { algo: 'sha256', value: FILE_SHA256 });
  assert.deepEqual(parseChecksum(`${FILE_SHA256}  blitz.zip`), { algo: 'sha256', value: FILE_SHA256 });
  assert.equal(parseChecksum('d41d8cd98f00b204e9800998ecf8427e').algo, 'md5');
  assert.equal(parseChecksum('da39a3ee5e6b4b0d3255bfef95601890afd80709').algo, 'sha1');
  assert.throws(() => parseChecksum('not-a-hash'));
  assert.throws(() => parseChecksum(`md5:${FILE_SHA256}`)); // wrong length for md5
});

test('manager: checksum verified after download, mismatch reported, batch via add', async () => {
  const dir = path.join(tmp, 'mgr');
  const m = new DownloadManager({ dataFile: path.join(dir, 'state.json'), defaults: { downloadDir: dir, maxConcurrent: 3, connections: 2 } });
  await m.init();
  const good = m.add({ url: `${base}/file-good.bin`, checksum: `sha256:${FILE_SHA256}` });
  const bad = m.add({ url: `${base}/file-bad.bin`, checksum: 'sha256:' + '0'.repeat(64) });
  while (![good, bad].every((d) => d.verify && d.verify.state !== 'checking')) await sleep(30);
  assert.equal(good.verify.state, 'ok');
  assert.equal(bad.verify.state, 'mismatch');
  assert.equal(bad.status, 'completed', 'file is kept; the user decides');
  // checking an already-finished file later
  await m.verify(bad.id, FILE_SHA256);
  assert.equal(bad.verify.state, 'ok');
  assert.throws(() => m.add({ url: `${base}/file.bin`, checksum: 'nonsense' }));
  await m.shutdown();
});

test('HLS with separate audio: both tracks downloaded and joined into one MP4', async () => {
  const d = new HlsDownload({ url: `${base}/hls/master.m3u8`, dir: path.join(tmp, 'out'), filename: 'clip', connections: 4 });
  await d.start();
  assert.equal(d.status, 'completed', d.error);
  assert.equal(d.filename, 'clip.mp4');
  assert.equal(d.hls.tracks.length, 2, 'video and audio tracks');
  const info = await probeStreams(d.filePath);
  assert.equal(info.video.length, 1, 'has picture');
  assert.equal(info.audio.length, 1, 'has sound');
  assert.ok(info.duration > 5 && info.duration < 7, `duration ${info.duration}`);
});

test('DASH: picture and sound saved into one file', async () => {
  const d = new DashDownload({ url: `${base}/dash/stream.mpd`, dir: path.join(tmp, 'out'), filename: 'dashclip' });
  await d.start();
  assert.equal(d.status, 'completed', d.error);
  assert.match(d.filename, /^dashclip 360p\.mp4$/);
  const info = await probeStreams(d.filePath);
  assert.equal(info.video.length, 1);
  assert.equal(info.audio.length, 1);
});

test('DASH: copy-protected manifests are refused', async () => {
  const d = new DashDownload({ url: `${base}/dash/drm.mpd`, dir: path.join(tmp, 'out') });
  await d.start();
  assert.equal(d.status, 'error');
  assert.match(d.error, /copy-protected|DRM/);
});
