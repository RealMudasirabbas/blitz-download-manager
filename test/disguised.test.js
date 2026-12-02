// Streams whose pieces are disguised as images (a 1x1 PNG in front of every video/audio piece).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runFfmpeg, probeStreams } from '../src/ffmpeg.js';
import { HlsDownload } from '../src/hls.js';
import { TsCleaner, cleanTsPiece, isCleanTs } from '../src/tsclean.js';
import { PART_EXT } from '../src/util.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
let tmp, media, base, server;

before(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'blitz-disguise-'));
  media = path.join(tmp, 'media');
  await mkdir(media, { recursive: true });
  await runFfmpeg(
    [
      '-y', '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=25:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '25', '-c:a', 'aac', '-map', '0:v', '-map', '1:a',
      '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-master_pl_name', 'master.m3u8',
      '-var_stream_map', 'v:0,agroup:aud a:0,agroup:aud,default:yes', '-hls_segment_filename', 's%v_%03d.ts', 'p%v.m3u8',
    ],
    { cwd: media },
  );
  // Rename the pieces to .png in the playlists, like the sites do.
  for (const f of await readdir(media)) {
    if (f.startsWith('p') && f.endsWith('.m3u8')) {
      const p = path.join(media, f);
      await writeFile(p, (await readFile(p, 'utf8')).replace(/\.ts/g, '.png'));
    }
  }
  server = http.createServer(async (req, res) => {
    const name = path.basename(new URL(req.url, 'http://x').pathname);
    try {
      if (name.endsWith('.png')) {
        const ts = await readFile(path.join(media, name.replace(/\.png$/, '.ts')));
        res.writeHead(200, { 'Content-Type': 'image/png' });
        return res.end(Buffer.concat([PNG, ts])); // fake image header + real video
      }
      res.end(await readFile(path.join(media, name)));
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

test('the cleaner keeps exactly the video packets, however the data is split into chunks', () => {
  const packets = Buffer.alloc(188 * 50);
  for (let i = 0; i < 50; i++) packets[i * 188] = 0x47;
  const dirty = Buffer.concat([PNG, packets.subarray(0, 188 * 20), PNG, packets.subarray(188 * 20)]);
  for (const step of [1000, 187, 189, 4096, dirty.length]) {
    const c = new TsCleaner();
    const out = [];
    for (let i = 0; i < dirty.length; i += step) out.push(c.push(dirty.subarray(i, i + step)));
    out.push(c.end());
    assert.deepEqual(Buffer.concat(out), packets, `chunk size ${step}`);
  }
  assert.equal(cleanTsPiece(packets), packets, 'clean pieces untouched');
  assert.ok(isCleanTs(cleanTsPiece(Buffer.concat([PNG, packets]))));
});

test('pieces disguised as PNG images: picture and sound come out as one proper MP4', async () => {
  const d = new HlsDownload({ url: `${base}/master.m3u8`, dir: path.join(tmp, 'out'), filename: 'show', connections: 3 });
  await d.start();
  assert.equal(d.status, 'completed', d.error);
  const info = await probeStreams(d.filePath);
  assert.equal(info.video.length, 1, 'has picture');
  assert.equal(info.video[0].height, 360);
  assert.equal(info.audio.length, 1, 'has sound');
  assert.ok(info.duration > 5 && info.duration < 7, `duration ${info.duration}`);
});

test('repair: a download saved with the fake headers still in it is cleaned and joined on Resume', async () => {
  const d = new HlsDownload({ url: `${base}/master.m3u8`, dir: path.join(tmp, 'old'), filename: 'old show' });
  // Fetch the playlists, then save every piece exactly as served (what older Blitz did).
  d._abort = new AbortController();
  await d._prepare();
  for (const t of d.hls.tracks) {
    const raw = [];
    for (const u of t.segments) raw.push(Buffer.from(await (await fetch(u)).arrayBuffer()));
    const data = Buffer.concat(raw);
    await mkdir(path.dirname(d.filePath), { recursive: true });
    await writeFile(d._partFor(t), data);
    Object.assign(t, { next: t.segments.length, bytes: data.length });
  }
  d.status = 'error'; // the join had failed
  await d.start(); // Resume
  assert.equal(d.status, 'completed', d.error);
  const info = await probeStreams(d.filePath);
  assert.equal(info.video.length, 1);
  assert.equal(info.audio.length, 1);
});
