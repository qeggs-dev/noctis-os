import { inspect } from 'node:util';
import { ProcessExit } from './events.js';
import { joinPath } from './vfs.js';

export function formatArgs(items) {
  return items.map((item) => {
    if (typeof item === 'string') return item;
    return inspect(item, { depth: 4, colors: false, breakLength: 110, compact: 3 });
  }).join(' ');
}

export function makeConsole(proc) {
  const out = (...items) => proc.emitStdout(formatArgs(items) + '\n');
  const err = (...items) => proc.emitStderr(formatArgs(items) + '\n');
  return { log: out, info: out, debug: out, warn: err, error: err, dir: (item) => out(item) };
}

function isDirectoryStat(st) {
  if (!st) return false;
  if (st.type === 'dir' || st.type === 'directory') return true;
  if (st.isDirectory === true) return true;
  if (typeof st.isDirectory === 'function') return st.isDirectory();
  return false;
}

export function createSyscallApi(kernel, proc) {
  const vfs = kernel.vfs;
  const pm = kernel.processes;
  const threads = kernel.threads;
  const coros = kernel.coros;
  const net = kernel.network;
  const resolvePath = (input) => joinPath(proc.cwd, String(input));

  const sleep = (ms) => new Promise((resolve, reject) => {
    const wait = Math.max(0, Math.min(Number(ms) || 0, 2_147_483_647));
    if (proc.abortSignal.aborted) { reject(new ProcessExit(137)); return; }
    let timer = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(new ProcessExit(137));
    };
    const finish = () => {
      proc.abortSignal.removeEventListener('abort', onAbort);
      resolve();
    };
    proc.abortSignal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(finish, wait);
  });

  const fsApi = {
    resolve: (p) => resolvePath(p),
    stat: (p) => vfs.stat(resolvePath(p)),
    exists: (p) => { try { return vfs.exists(resolvePath(p)); } catch { return false; } },
    readFile: (p, encoding = 'utf8') => vfs.readFile(resolvePath(p), encoding),
    readBuffer: (p) => vfs.readBuffer(resolvePath(p)),
    writeFile: (p, data, options = {}) => vfs.writeFile(resolvePath(p), data, options),
    appendFile: (p, data) => vfs.appendFile(resolvePath(p), data),
    readdir: (p = '.') => vfs.readdir(resolvePath(p)),
    entries: (p = '.') => vfs.entries(resolvePath(p)),
    mkdir: (p, options = {}) => vfs.mkdir(resolvePath(p), options),
    rm: (p, options = {}) => vfs.rm(resolvePath(p), options),
    copy: (src, dst, options = {}) => vfs.copy(resolvePath(src), resolvePath(dst), options),
    rename: (src, dst) => vfs.rename(resolvePath(src), resolvePath(dst)),
    touch: (p) => vfs.touch(resolvePath(p)),
  };

  const procApi = {
    pid: proc.pid,
    ppid: proc.ppid,
    name: proc.name,
    exit(code = 0) { throw new ProcessExit(code); },
    spawn(script, args = [], options = {}) {
      const scriptPath = resolvePath(script);
      const child = pm.spawn({
        script: scriptPath,
        args: Array.isArray(args) ? args : [args],
        ppid: proc.pid,
        name: options.name,
        cwd: options.cwd ? resolvePath(options.cwd) : proc.cwd,
        env: { ...proc.env, ...(options.env || {}) },
        io: options.detach === true ? {} : proc.io,
      });
      return {
        pid: child.pid,
        name: child.name,
        wait: async () => {
          const snap = await pm.wait(child.pid);
          return { ...snap, stdout: child.stdout, stderr: child.stderr };
        },
        kill: () => pm.kill(child.pid),
      };
    },
    wait: (pid) => pm.wait(pid),
    kill: (pid) => pm.kill(pid),
    list: () => pm.list(),
  };

  const threadApi = {
    spawn(fn, options = {}) {
      if (typeof fn !== 'function') throw new TypeError('os.thread.spawn(fn, options) expects a function');
      if (proc._finalized) throw new Error('process has already exited');
      const rec = threads.create(proc.pid, options.name || fn.name || undefined, async () => await fn(), { kind: 'worker' });
      pm.noteThread(proc, rec.tid);
      return {
        tid: rec.tid,
        name: rec.name,
        join: () => threads.join(rec.tid),
      };
    },
    join: (tid) => threads.join(tid),
    current: () => threads.current() || { tid: proc.mainTid, pid: proc.pid, name: 'main' },
    list: () => threads.list(proc.pid),
  };

  function currentTid() {
    const cur = threads.current();
    return cur && cur.pid === proc.pid ? cur.tid : proc.mainTid;
  }

  const coroApi = {
    spawn(fn, ...args) {
      if (proc._finalized) throw new Error('process has already exited');
      const record = coros.spawn(proc.pid, currentTid(), fn, args);
      return { cid: record.cid, name: record.name, join: () => coros.join(record.cid) };
    },
    join: (cid) => coros.join(cid),
    sleep: (ms) => sleep(ms),
    waitAll: () => coros.waitAll(proc.pid),
    list: () => coros.list(proc.pid),
    stats: () => coros.getStats(proc.pid),
  };

  const normalizeResponse = (res) => {
    const body = res.body !== undefined ? res.body : Buffer.from(res.bodyText || '', 'utf8');
    const bodyText = res.bodyText !== undefined ? res.bodyText : (Buffer.isBuffer(body) ? body.toString('utf8') : String(body));
    return {
      ok: Boolean(res.ok), status: res.status, statusText: res.statusText || '',
      headers: res.headers || {}, url: res.url, redirects: res.redirects || [],
      body, bodyText, bytes: res.bytes ?? Buffer.byteLength(bodyText || ''), elapsedMs: res.elapsedMs,
      json: () => JSON.parse(bodyText),
    };
  };

  const netApi = {
    async fetch(url, options = {}) {
      const res = await net.httpRequest(String(url), { ...options, signal: options.signal || proc.abortSignal });
      return normalizeResponse(res);
    },
    dns: (host) => net.dnsLookup(String(host)),
    async tcpExchange(options = {}) {
      return net.tcpExchange(options);
    },
    async serve(handler, options = {}) {
      if (typeof handler !== 'function') throw new TypeError('os.net.serve(handler, options) expects a handler function');
      const handle = await net.listenHttp(async (req) => {
        const body = req.body ?? Buffer.alloc(0);
        return await handler({
          method: req.method, url: req.url, path: req.path, query: req.query,
          headers: req.headers, body, remoteAddress: req.remoteAddress,
        });
      }, { host: options.host || '127.0.0.1', port: options.port ?? 0, label: options.name || 'script-http' });
      return { id: handle.id, host: handle.host, port: handle.port, url: handle.url, close: () => handle.close() };
    },
  };

  const system = {
    info() {
      return {
        name: kernel.identity.name, version: kernel.identity.version,
        hostname: kernel.hostname, username: kernel.username,
        pid: proc.pid, processName: proc.name,
        uptimeMs: kernel.now() - kernel.createdAt,
        node: process.version, platform: process.platform, arch: process.arch,
        threads: threads.activeForPid(proc.pid),
        coroutines: coros.activeCount(proc.pid),
      };
    },
    memory() { return { ...process.memoryUsage() }; },
    events(limit = 20) { return kernel.events.list({ limit }); },
  };

  const api = {
    version: kernel.identity.version,
    args: Object.freeze([...proc.args]),
    pid: proc.pid,
    ppid: proc.ppid,
    sleep,
    now: () => kernel.now(),
    monotonic: () => performance.now(),
    cwd: () => proc.cwd,
    chdir(path) {
      const abs = resolvePath(path);
      const st = vfs.stat(abs);
      if (!isDirectoryStat(st)) throw new Error('not a directory: ' + abs);
      proc.cwd = abs;
      return abs;
    },
    getenv(name, fallback = '') {
      const key = String(name);
      return Object.prototype.hasOwnProperty.call(proc.env, key) ? proc.env[key] : fallback;
    },
    setenv(name, value) { proc.env[String(name)] = String(value); return proc.env[String(name)]; },
    stdout: { write(text) { proc.emitStdout(String(text)); return true; } },
    stderr: { write(text) { proc.emitStderr(String(text)); return true; } },
    print: (...items) => { proc.emitStdout(formatArgs(items) + '\n'); },
    log(message) { kernel.events.info('user', '[' + proc.pid + '] ' + String(message)); },
    fs: fsApi,
    proc: procApi,
    thread: threadApi,
    coro: coroApi,
    net: netApi,
    system,
  };
  Object.defineProperty(api, 'env', { enumerable: true, get: () => ({ ...proc.env }) });
  return api;
}
