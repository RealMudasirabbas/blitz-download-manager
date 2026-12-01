#!/usr/bin/env node
// Usage: node src/cli.js <url> [-o <dir>] [-c <connections>] [-n <filename>]
// Ctrl+C pauses; run the same command again to resume.
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { Download } from './downloader.js';
import { formatBytes, formatDuration } from './util.js';

function parseArgs(argv) {
  const opts = { dir: process.cwd(), connections: 8 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--output') opts.dir = path.resolve(argv[++i]);
    else if (a === '-c' || a === '--connections') opts.connections = Number(argv[++i]);
    else if (a === '-n' || a === '--name') opts.filename = argv[++i];
    else if (a === '-h' || a === '--help') opts.help = true;
    else opts.url = a;
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help || !opts.url) {
  console.log('Usage: blitz <url> [-o dir] [-c connections (1-32, default 8)] [-n filename]');
  process.exit(opts.url ? 0 : 1);
}

const stateFile = path.join(opts.dir, `.blitz-${createHash('sha1').update(opts.url).digest('hex').slice(0, 12)}.json`);
let saved = null;
try {
  saved = JSON.parse(await readFile(stateFile, 'utf8'));
  console.log(`Resuming ${saved.filename}...`);
} catch {}

const d = new Download(saved ? { ...saved, status: 'queued' } : { url: opts.url, dir: opts.dir, connections: opts.connections, filename: opts.filename });

function draw() {
  const done = d.downloaded;
  const pct = d.size ? done / d.size : 0;
  const width = 30;
  const bar = '#'.repeat(Math.round(pct * width)).padEnd(width, '-');
  const eta = d.size && d.speed > 0 ? (d.size - done) / d.speed : null;
  const line = `[${bar}] ${(pct * 100).toFixed(1).padStart(5)}%  ${formatBytes(done)} / ${formatBytes(d.size)}  ${formatBytes(d.speed)}/s  ETA ${formatDuration(eta)}  ${d.activeConnections} conn`;
  process.stdout.write('\r' + line.padEnd(100));
}

d.on('change', () => {
  if (d.status === 'downloading' && d.filename) process.stdout.write(`\r${'Downloading ' + d.filename}`.padEnd(100) + '\n');
});
d.on('progress', draw);

let interrupted = false;
process.on('SIGINT', () => {
  if (interrupted) process.exit(1);
  interrupted = true;
  d.pause();
});

await d.start();
process.stdout.write('\n');

if (d.status === 'completed') {
  await unlink(stateFile).catch(() => {});
  console.log(`Saved to ${d.filePath}`);
} else if (d.status === 'paused') {
  await writeFile(stateFile, JSON.stringify(d));
  console.log('Paused. Run the same command again to resume.');
  process.exit(130);
} else {
  if (d.segments) await writeFile(stateFile, JSON.stringify(d));
  console.error(`Failed: ${d.error}`);
  process.exit(1);
}
