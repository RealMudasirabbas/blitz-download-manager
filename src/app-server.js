import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expandPattern } from './batch.js';

const PUBLIC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const EXT_ORIGIN = /^(chrome|moz)-extension:\/\//;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };

/** Default OS integration (the desktop app passes Electron's shell functions instead). */
export function osOpen(target, select = false) {
  const opts = { detached: true, stdio: 'ignore' };
  if (process.platform === 'win32') {
    const arg = select ? `/select,"${target}"` : `"${target}"`;
    spawn('explorer.exe', [arg], { ...opts, windowsVerbatimArguments: true }).unref();
  } else {
    spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [select ? path.dirname(target) : target], opts).unref();
  }
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 6_000_000) { // room for the playlists the extension passes along
        reject(new Error('Body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

/**
 * HTTP API + live updates + static UI for a DownloadManager, bound to 127.0.0.1.
 * Resolves with { server, close } once listening.
 */
export function startServer({
  manager,
  port,
  openFile = (p) => osOpen(p),
  showInFolder = (p) => osOpen(p, true),
  openUrl = (u) => osOpen(u), // opens a web page in the default browser
  askBeforeDownload = () => false, // desktop app: show the "Download File Info" popup for browser links
}) {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const selfOrigins = new Set([...allowedHosts].map((h) => `http://${h}`));

  const clients = new Set();
  let pending = null;
  const onUpdate = () => {
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      const msg = `data: ${JSON.stringify(manager.list())}\n\n`;
      for (const c of clients) c.write(msg);
    }, 250);
  };
  manager.on('update', onUpdate);

  const onCompleted = (d) => {
    if (d.onComplete === 'open') openFile(d.filePath);
    else if (d.onComplete === 'folder') showInFolder(d.filePath);
  };
  manager.on('completed', onCompleted);

  async function handleApi(req, res, url) {
    const [, resource, id, action] = url.pathname.split('/').filter(Boolean);
    const m = req.method;

    if (resource === 'events' && m === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify(manager.list())}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    if (resource === 'downloads') {
      if (!id && m === 'GET') return json(res, 200, manager.list());
      if (!id && m === 'POST') {
        const body = await readJson(req);
        const typed = (Array.isArray(body.urls) ? body.urls : String(body.urls ?? body.url ?? '').split(/\s+/))
          .map((u) => String(u).trim())
          .filter(Boolean);
        if (!typed.length) return json(res, 400, { error: 'No URL given' });
        const errors = [];
        let urls = [];
        for (const u of typed) {
          try {
            urls.push(...expandPattern(u)); // photo[001-100].jpg -> 100 links
          } catch (e) {
            errors.push(e.message);
          }
        }
        const single = urls.length === 1;
        // A download waiting for a fresh link (Refresh link → website → download again) takes it over.
        if (single && !body.later) {
          const refreshed = await manager.takeAsRefresh(urls[0], body.headers);
          if (refreshed) return json(res, 200, { added: [], refreshed: refreshed.snapshot(), errors });
        }
        if (body.checksum && !single) errors.push('A checksum can only be used with a single link; it was ignored.');
        // Links from the browser (one at a time) get the file info popup; the Add dialog already
        // asked for everything, so it skips it.
        const confirm = single && EXT_ORIGIN.test(req.headers.origin ?? '') && askBeforeDownload();
        const added = [];
        for (const u of urls) {
          try {
            const { dir, connections, headers, kind, speedLimit, onComplete, later, quality } = body;
            const extra = single ? { filename: body.filename, checksum: body.checksum, confirm, playlists: body.playlists } : {};
            added.push(
              manager.add({ url: u, dir, connections, headers, kind, speedLimit, onComplete, later: !!later, quality, ...extra }).snapshot(),
            );
          } catch (e) {
            errors.push(e.message);
          }
        }
        return json(res, added.length ? 201 : 400, { added, errors });
      }
      const d = manager.get(id);
      if (!d) return json(res, 404, { error: 'Download not found' });
      if (m === 'DELETE') {
        await manager.remove(id, url.searchParams.get('deleteFile') === '1');
        return json(res, 200, { ok: true });
      }
      if (m === 'POST') {
        if (action === 'pause') await manager.pause(id);
        else if (action === 'resume') manager.resume(id);
        else if (action === 'open' && d.status === 'completed') openFile(d.filePath);
        else if (action === 'open-folder') d.status === 'completed' ? showInFolder(d.filePath) : openFile(d.dir);
        else if (action === 'options') return json(res, 200, manager.setOptions(id, await readJson(req)).snapshot());
        else if (action === 'move') {
          // { dir, filename? }: move a download (finished or partial) elsewhere, keeping its progress
          try {
            return json(res, 200, (await manager.move(id, await readJson(req))).snapshot());
          } catch (e) {
            return json(res, 400, { error: e.message });
          }
        } else if (action === 'confirm') {
          // answer from the "Download File Info" popup: { action: start|later|cancel, dir?, filename? }
          const b = await readJson(req);
          if (!['start', 'later', 'cancel'].includes(b.action)) return json(res, 400, { error: 'Unknown answer' });
          try {
            const out = await manager.confirm(id, b);
            return json(res, 200, out ? out.snapshot() : { ok: true });
          } catch (e) {
            return json(res, 400, { error: e.message });
          }
        } else if (action === 'refresh') {
          // { url } = use this new link now; { open: true } = open the website and catch the next
          // matching download; { cancel: true } = stop waiting.
          const b = await readJson(req);
          if (b.cancel) {
            manager.cancelWaitForLink();
            return json(res, 200, { ok: true });
          }
          if (b.url) {
            try {
              return json(res, 200, (await manager.refresh(id, { url: b.url, headers: b.headers })).snapshot());
            } catch (e) {
              return json(res, 400, { error: e.message });
            }
          }
          manager.waitForLink(id);
          const page = d.snapshot().pageUrl || new URL(d.url).origin;
          if (b.open && /^https?:\/\//i.test(page)) openUrl(page);
          return json(res, 200, { ok: true, page });
        } else if (action === 'verify') {
          // Hashing a big file takes a while: answer now, the result arrives through live updates.
          const { checksum } = await readJson(req);
          const p = manager.verify(id, checksum);
          p.catch(() => {});
          await Promise.race([p, new Promise((r) => setTimeout(r, 50))]); // surface bad input as an error
          return json(res, 202, { ok: true });
        }
        else return json(res, 400, { error: 'Unknown action' });
        return json(res, 200, { ok: true });
      }
    }

    if (m === 'GET' && resource === 'batch-preview') {
      // How many links a pattern makes, for the Add dialog's live hint.
      try {
        const list = expandPattern(url.searchParams.get('url') ?? '');
        return json(res, 200, { count: list.length, first: list[0], last: list.at(-1) });
      } catch (e) {
        return json(res, 200, { count: 0, error: e.message });
      }
    }

    if (m === 'POST' && resource === 'pause-all') {
      await manager.pauseAll();
      return json(res, 200, { ok: true });
    }
    if (m === 'POST' && resource === 'resume-all') {
      manager.resumeAll();
      return json(res, 200, { ok: true });
    }
    if (m === 'POST' && resource === 'clear-completed') {
      manager.clearCompleted();
      return json(res, 200, { ok: true });
    }
    if (resource === 'settings') {
      if (m === 'GET') return json(res, 200, manager.settings);
      if (m === 'PUT') return json(res, 200, manager.updateSettings(await readJson(req)));
    }
    return json(res, 404, { error: 'Not found' });
  }

  const server = http.createServer(async (req, res) => {
    try {
      // Only answer requests addressed to this machine (blocks DNS-rebinding tricks).
      if (!allowedHosts.has(req.headers.host)) return json(res, 403, { error: 'Forbidden host' });

      const origin = req.headers.origin;
      if (origin && EXT_ORIGIN.test(origin)) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.setHeader('Vary', 'Origin');
        if (req.method === 'OPTIONS') return res.writeHead(204).end();
      }
      const url = new URL(req.url, `http://${req.headers.host}`);

      if (url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET') {
          // Websites must not be able to drive this API: only this UI, the extension, or local tools.
          if (origin && !selfOrigins.has(origin) && !EXT_ORIGIN.test(origin)) return json(res, 403, { error: 'Forbidden origin' });
          if (['POST', 'PUT'].includes(req.method) && !String(req.headers['content-type']).startsWith('application/json')) {
            return json(res, 415, { error: 'Use Content-Type: application/json' });
          }
        }
        return await handleApi(req, res, url);
      }

      const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
      const file = path.resolve(PUBLIC, rel);
      if (!file.startsWith(PUBLIC + path.sep)) return json(res, 403, { error: 'Forbidden' });
      const body = await readFile(file).catch(() => null);
      if (!body) return json(res, 404, { error: 'Not found' });
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(body);
    } catch (e) {
      if (!res.headersSent) json(res, 400, { error: e.message });
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve({
        server,
        close() {
          manager.off('update', onUpdate);
          manager.off('completed', onCompleted);
          for (const c of clients) c.end();
          server.closeAllConnections();
          return new Promise((r) => server.close(r));
        },
      });
    });
  });
}
