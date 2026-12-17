import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { joinPath } from '../kernel/vfs.js';
import { ShellSession } from '../shell/shell.js';
import { mimeFor } from '../kernel/http.js';
import { defaultEnvironment } from '../kernel/kernel.js';

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const UI_FILES = new Map([
  ['/', 'index.html'],
  ['/assets/dashboard.css', 'dashboard.css'],
  ['/assets/dashboard.js', 'dashboard.js'],
  ['/favicon.ico', 'favicon.ico'],
  ['/favicon.svg', 'favicon.svg'],
]);

function json(status, body) {
  return {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
    body: JSON.stringify(body),
  };
}

function text(status, body, type = 'text/plain; charset=utf-8') {
  return { status, headers: { 'content-type': type, 'cache-control': 'no-store' }, body };
}

function parseUrl(req) {
  try { return new URL(req.url || '/', 'http://localhost'); }
  catch { return null; }
}

/**
 * The optional NOCTIS control room. It is ordinary NOCTIS HTTP server code
 * running on the NetworkSubsystem; static UI assets come from the host ui/
 * folder, and all live data comes from the kernel over /api/state.
 */
export async function startDashboard({
  kernel, host = '127.0.0.1', port = 7341,
  uiDir = path.join(PACKAGE_ROOT, 'ui'), afterExec = null,
} = {}) {
  if (!kernel) throw new TypeError('startDashboard requires a kernel');
  const shell = new ShellSession(kernel, {
    cwd: '/home/guest',
    env: defaultEnvironment(kernel.hostname, kernel.username),
    color: false, tty: false,
  });
  const uiCache = new Map();

  async function asset(name) {
    if (uiCache.has(name)) return uiCache.get(name);
    let data;
    try { data = await fsp.readFile(path.join(uiDir, name)); }
    catch (error) { if (error && error.code === 'ENOENT') return null; throw error; }
    uiCache.set(name, data);
    return data;
  }

  async function handleApi(req, url) {
    if (url.pathname === '/api/health') return json(200, { ok: true, name: 'NOCTIS control room' });

    if (url.pathname === '/api/state') {
      if (req.method !== 'GET' && req.method !== 'HEAD') return json(405, { ok: false, error: 'method not allowed' });
      try { return json(200, kernel.snapshot()); }
      catch (error) { return json(500, { ok: false, error: 'state unavailable: ' + (error.message || String(error)) }); }
    }

    if (url.pathname === '/api/exec') {
      if (req.method !== 'POST') return json(405, { ok: false, error: 'method not allowed; use POST JSON' });
      let payload;
      try {
        const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '');
        payload = JSON.parse(raw || '{}');
      } catch { return json(400, { ok: false, error: 'request body must be valid JSON' }); }
      const command = typeof payload.command === 'string' ? payload.command : null;
      if (!command || !command.trim()) return json(400, { ok: false, error: 'missing command' });
      if (command.length > 8000) return json(413, { ok: false, error: 'command too long (max 8000 chars)' });
      try {
        const result = await shell.execute(command);
        if (afterExec) { try { await afterExec(); } catch { /* persistence errors are reported by CLI */ } }
        return json(200, { ok: true, stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, cwd: result.cwd, durationMs: result.durationMs });
      } catch (error) {
        return json(500, { ok: false, error: 'command failed: ' + (error.message || String(error)) });
      }
    }

    if (url.pathname === '/api/file') {
      if (req.method !== 'GET') return json(405, { ok: false, error: 'method not allowed' });
      const requested = url.searchParams.get('path');
      if (!requested) return json(400, { ok: false, error: 'missing path query parameter' });
      let absolute;
      try { absolute = joinPath('/home/guest', requested); }
      catch { return json(400, { ok: false, error: 'invalid path' }); }
      try {
        const stat = kernel.vfs.stat(absolute);
        if (stat.type === 'dir') return json(400, { ok: false, error: 'is a directory' });
        const content = kernel.vfs.readFile(absolute, 'utf8');
        return json(200, { ok: true, path: absolute, content, size: stat.size });
      } catch (error) {
        return json(404, { ok: false, error: error.message || String(error) });
      }
    }

    if (url.pathname === '/api/events') {
      const since = Number(url.searchParams.get('since') || 0) || 0;
      const limit = Math.min(400, Math.max(1, Number(url.searchParams.get('limit') || 120) || 120));
      return json(200, { ok: true, events: kernel.events.list({ since, limit }) });
    }

    return json(404, { ok: false, error: 'not found' });
  }

  async function handler(req) {
    const url = parseUrl(req);
    if (!url) return text(400, 'bad request\n');
    if (url.pathname.startsWith('/api/')) return handleApi(req, url);

    if (req.method !== 'GET' && req.method !== 'HEAD') return text(405, 'method not allowed\n');
    const fileName = UI_FILES.get(url.pathname);
    if (!fileName) return text(404, 'not found\n');
    let data;
    try { data = await asset(fileName); }
    catch (error) { return text(500, 'asset read failed: ' + (error.message || String(error)) + '\n'); }
    if (data === null) return text(503, 'NOCTIS control room UI is not installed. Expected ui/' + fileName + '\n');
    return {
      status: 200,
      headers: { 'content-type': mimeFor(fileName, 'application/octet-stream'), 'cache-control': 'no-store' },
      body: data,
    };
  }

  const handle = await kernel.network.listenHttp(handler, { host, port, label: 'control-room' });

  return {
    shell,
    handle,
    id: handle.id,
    host: handle.host,
    port: handle.port,
    url: handle.url,
    async close() { try { await handle.close(); } catch { /* already closed by closeAll */ } },
    async invalidateAssets() { uiCache.clear(); },
  };
}
