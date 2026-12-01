#!/usr/bin/env node
// Headless mode: runs Blitz with the UI in your normal browser (the desktop app is electron/main.js).
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { DownloadManager } from './manager.js';
import { startServer, osOpen } from './app-server.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.PORT) || 9615;

const manager = new DownloadManager({
  dataFile: path.join(ROOT, 'data', 'state.json'),
  defaults: { downloadDir: path.join(os.homedir(), 'Downloads', 'Blitz'), maxConcurrent: 3, connections: 8 },
});
await manager.init();

try {
  await startServer({ manager, port: PORT });
} catch (e) {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is busy. Is Blitz already running? (set PORT to change)` : e);
  process.exit(1);
}

const link = `http://127.0.0.1:${PORT}`;
console.log(`Blitz is running at ${link}  (Ctrl+C to stop)`);
console.log(`Saving to ${manager.settings.downloadDir}`);
if (!process.argv.includes('--no-open')) osOpen(link);

let stopping = false;
async function stop() {
  if (stopping) return process.exit(0);
  stopping = true;
  console.log('\nSaving progress...');
  await manager.shutdown();
  process.exit(0);
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
