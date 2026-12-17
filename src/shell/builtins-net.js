import { joinPath } from '../kernel/vfs.js';
import { formatTable, formatBytes, paint, ANSI } from './format.js';

const serviceHandlesByKernel = new WeakMap();
function handlesFor(kernel) {
  if (!serviceHandlesByKernel.has(kernel)) serviceHandlesByKernel.set(kernel, new Map());
  return serviceHandlesByKernel.get(kernel);
}
function line(ctx, text) { ctx.stdout(String(text) + '\n'); }
function fail(ctx, cmd, message) { ctx.stderr(cmd + ': ' + message + '\n'); return 1; }

const MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.ico': 'image/x-icon', '.wasm': 'application/wasm', '.xml': 'application/xml; charset=utf-8',
};

function tryJson(ctx) {
  const s = ctx.kernel.network.snapshot();
  return s;
}

function summaryOf(ctx, snap) {
  const st = snap.stats || {};
  line(ctx, 'network   requests=' + (st.requests || 0) + '  errors=' + (st.errors || 0) + '  dns=' + (st.dnsLookups || 0)
    + '  connections=' + (st.connectionsOpened || 0) + '  active=' + (st.activeRequests || 0));
  line(ctx, 'bytes     sent=' + formatBytes(st.bytesSent || 0) + '  received=' + formatBytes(st.bytesReceived || 0));
  const listeners = snap.listeners || [];
  if (listeners.length) {
    const rows = listeners.map((l) => [String(l.id || '-'), String(l.kind || 'http'), String(l.host || '127.0.0.1') + ':' + l.port, l.label || '-', String(l.requests ?? 0)]);
    line(ctx, '');
    line(ctx, formatTable(['LISTENER', 'KIND', 'ADDRESS', 'LABEL', 'REQS'], rows));
  } else line(ctx, 'listeners none');
  const requests = snap.requests || [];
  if (requests.length) {
    line(ctx, '');
    const recent = requests.slice(-10).reverse().map((r) => [String(r.id || '-'), String(r.method || 'GET'), String(r.url || '').slice(0, 64), r.status === undefined ? String(r.state || '-') : String(r.status), r.elapsedMs === undefined ? '-' : String(r.elapsedMs) + 'ms', r.bytes === undefined ? '-' : String(r.bytes)]);
    line(ctx, formatTable(['REQ', 'METHOD', 'URL', 'STATUS', 'TIME', 'BYTES'], recent));
  } else line(ctx, 'requests  none yet');
  return 0;
}

function staticHandler(kernel, rootPath) {
  return async function handler(req) {
    let pathname;
    try { pathname = decodeURIComponent(new URL(req.url || '/', 'http://localhost').pathname); }
    catch { return { status: 400, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: 'bad request\n' }; }
    let full;
    try { full = joinPath(rootPath, '.' + pathname); }
    catch { return { status: 400, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: 'bad path\n' }; }
    const inRoot = full === rootPath || full.startsWith(rootPath === '/' ? '/' : rootPath + '/');
    if (!inRoot) return { status: 403, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: 'forbidden\n' };
    let stat;
    try { stat = kernel.vfs.stat(full); } catch { stat = null; }
    if (stat && stat.type === 'dir') {
      full = joinPath(full, 'index.html');
      try { stat = kernel.vfs.stat(full); } catch { stat = null; }
    }
    if (!stat || stat.type !== 'file') return { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: '404 — not found in NOXFS\n' };
    const ext = full.slice(full.lastIndexOf('.'));
    const body = kernel.vfs.readBuffer(full);
    return { status: 200, headers: { 'content-type': MIME[ext.toLowerCase()] || 'application/octet-stream', 'content-length': body.length }, body };
  };
}

async function netFetch(ctx) {
  const args = ctx.argv.slice(2);
  const options = { json: false, head: false, save: null, url: null };
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--json') options.json = true;
    else if (a === '--head' || a === '-I') options.head = true;
    else if (a === '--save' || a === '-o') options.save = args[++i];
    else if (!options.url) options.url = a;
  }
  if (!options.url) return fail(ctx, 'net fetch', 'usage: net fetch [--head] [--json] [--save path] <url>');
  let res;
  try { res = await ctx.kernel.network.httpRequest(options.url, { method: options.head ? 'HEAD' : 'GET', timeoutMs: 30000 }); }
  catch (error) { return fail(ctx, 'net fetch', error.message || String(error)); }
  if (options.json) {
    line(ctx, JSON.stringify({ ok: res.ok, status: res.status, statusText: res.statusText, url: res.url, bytes: res.bytes, elapsedMs: res.elapsedMs, redirects: res.redirects || [], headers: res.headers, bodyPreview: String(res.bodyText || '').slice(0, 1200) }, null, 2));
  } else {
    line(ctx, 'HTTP ' + res.status + ' ' + (res.statusText || ''));
    line(ctx, 'url         ' + (res.url || options.url));
    const interesting = ['content-type', 'content-length', 'server', 'last-modified', 'location'];
    for (const key of interesting) if (res.headers && res.headers[key] !== undefined) line(ctx, (key + '        ').slice(0, 12) + String(res.headers[key]));
    line(ctx, 'received    ' + res.bytes + ' bytes in ' + res.elapsedMs + ' ms');
    if ((res.redirects || []).length) line(ctx, 'redirects   ' + res.redirects.join(' → '));
    if (!options.head && !options.save) {
      line(ctx, '');
      const preview = String(res.bodyText || '').slice(0, 1600);
      ctx.stdout(preview);
      if (res.bodyText && res.bodyText.length > preview.length) ctx.stdout('\n... [' + (res.bodyText.length - preview.length) + ' more chars]\n');
      else if (preview && !preview.endsWith('\n')) ctx.stdout('\n');
    }
  }
  if (options.save) {
    try {
      const abs = ctx.shell.resolvePath(options.save);
      ctx.kernel.vfs.writeFile(abs, res.body);
      line(ctx, 'saved ' + abs + ' (' + res.bytes + ' bytes)');
    } catch (error) { return fail(ctx, 'net fetch', 'cannot save: ' + error.message); }
  }
  return 0;
}

async function netDns(ctx) {
  const host = ctx.argv[2];
  if (!host) return fail(ctx, 'net dns', 'usage: net dns <host>');
  try {
    const res = await ctx.kernel.network.dnsLookup(host);
    line(ctx, host + '  (' + res.elapsedMs + ' ms)');
    for (const a of res.addresses) line(ctx, '  ' + a.address + '  family ' + a.family);
    return 0;
  } catch (error) { return fail(ctx, 'net dns', error.message || String(error)); }
}

async function netServe(ctx) {
  const args = ctx.argv.slice(2);
  let port = 8080; let rootArg = '/www'; let host = '127.0.0.1';
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--host') host = args[++i];
    else positional.push(args[i]);
  }
  if (positional[0] !== undefined) port = Number(positional[0]);
  if (positional[1] !== undefined) rootArg = positional[1];
  if (!Number.isInteger(port) || port < 0 || port > 65535) return fail(ctx, 'net serve', 'invalid port ' + positional[0]);
  let root;
  try { root = joinPath('/', rootArg); if (!ctx.kernel.vfs.isDir(root)) return fail(ctx, 'net serve', 'not a directory: ' + root); }
  catch (error) { return fail(ctx, 'net serve', error.message); }
  try {
    const handle = await ctx.kernel.network.listenHttp(staticHandler(ctx.kernel, root), { host, port, label: 'static ' + root });
    handlesFor(ctx.kernel).set(handle.id, handle);
    line(ctx, 'serving ' + root + ' at ' + handle.url + '   (listener ' + handle.id + ')');
    line(ctx, 'stop with: net stop ' + handle.id);
    return 0;
  } catch (error) { return fail(ctx, 'net serve', error.message || String(error)); }
}

async function netStop(ctx) {
  const id = ctx.argv[2];
  if (!id) return fail(ctx, 'net stop', 'usage: net stop <listener-id>');
  const handles = handlesFor(ctx.kernel);
  const handle = handles.get(id);
  if (!handle) return fail(ctx, 'net stop', 'no managed listener with id ' + id);
  try { await handle.close(); handles.delete(id); line(ctx, 'closed ' + id); return 0; }
  catch (error) { return fail(ctx, 'net stop', error.message || String(error)); }
}

async function netTcp(ctx) {
  const host = ctx.argv[2]; const port = Number(ctx.argv[3]);
  if (!host || !Number.isInteger(port)) return fail(ctx, 'net tcp', 'usage: net tcp <host> <port> [message]');
  const data = ctx.argv.slice(4).join(' ') || 'hello from NOCTIS\n';
  try {
    const res = await ctx.kernel.network.tcpExchange({ host, port, data, timeoutMs: 10000 });
    line(ctx, 'tcp ' + host + ':' + port + ' — ' + res.bytes + ' bytes in ' + res.elapsedMs + ' ms');
    ctx.stdout(Buffer.isBuffer(res.data) ? res.data.toString('utf8') : String(res.data));
    if (!String(res.data).endsWith('\n')) ctx.stdout('\n');
    return 0;
  } catch (error) { return fail(ctx, 'net tcp', error.message || String(error)); }
}

async function netCommand(ctx) {
  const sub = ctx.argv[1];
  if (!sub || sub === 'help' || sub === '--help') {
    line(ctx, 'usage: net <dns|fetch|serve|stop|status|tcp> ...');
    line(ctx, '  net dns <host>');
    line(ctx, '  net fetch [--head] [--json] [--save path] <url>');
    line(ctx, '  net serve [port] [root] [--host addr]');
    line(ctx, '  net stop <listener-id>');
    line(ctx, '  net status');
    line(ctx, '  net tcp <host> <port> [message]');
    return 0;
  }
  if (sub === 'fetch') return netFetch(ctx);
  if (sub === 'dns') return netDns(ctx);
  if (sub === 'serve') return netServe(ctx);
  if (sub === 'stop') return netStop(ctx);
  if (sub === 'tcp') return netTcp(ctx);
  if (sub === 'status') return summaryOf(ctx, tryJson(ctx));
  return fail(ctx, 'net', 'unknown subcommand: ' + sub);
}

const netstat = {
  summary: 'Show listener and HTTP request state', usage: 'netstat', group: 'network',
  run(ctx) { return summaryOf(ctx, tryJson(ctx)); },
};

export const netBuiltins = {
  net: { summary: 'DNS, HTTP(S), TCP and static HTTP serving', usage: 'net <dns|fetch|serve|stop|status|tcp> ...', group: 'network', run: netCommand },
  netstat,
};
