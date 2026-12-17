import { EventLog } from './events.js';
import { ThreadManager } from './threads.js';
import { CoroutineScheduler } from './coroutines.js';
import { ProcessManager } from './process.js';
import { NetworkSubsystem } from './net.js';
import { OS_NAME, VERSION, TAGLINE } from '../version.js';

export const KERNEL_VERSION = '0.1.0-night';

export function defaultEnvironment(hostname = 'noctis', username = 'guest') {
  return {
    HOME: '/home/guest',
    USER: username,
    LOGNAME: username,
    HOSTNAME: hostname,
    SHELL: '/system/nsh',
    PATH: '/system/bin:/home/guest/bin',
    TERM: 'xterm-256color',
    NOCTIS: '1',
  };
}

function changedFile(vfs, path, content) {
  try {
    if (vfs.readFile(path, 'utf8') === content) return;
  } catch { /* create it */ }
  vfs.writeFile(path, content);
}

export class Kernel {
  constructor({ vfs, now = Date.now, hostname = 'noctis', username = 'guest', network = null } = {}) {
    if (!vfs) throw new TypeError('Kernel requires a VFS instance');
    this.vfs = vfs;
    this.now = now;
    this.createdAt = now();
    this.hostname = hostname;
    this.username = username;
    this.identity = { name: OS_NAME, version: VERSION, kernel: KERNEL_VERSION, tagline: TAGLINE };

    this.events = new EventLog({ now, limit: 400 });
    this.network = network || new NetworkSubsystem({ now });
    this.threads = new ThreadManager({ now, onEvent: (event) => this._onThreadEvent(event) });
    this.coros = new CoroutineScheduler({ now, onEvent: (event) => this._onCoroEvent(event) });
    this.processes = new ProcessManager(this);

    this.booted = false;
    this.bootAt = null;
    this.shuttingDown = false;
    this.initPid = null;
    this._shutdownPromise = null;

    if (typeof this.network.onEvent === 'function') {
      this._networkUnsubscribe = this.network.onEvent((event) => this._onNetworkEvent(event));
    }
  }

  _onThreadEvent(event) {
    if (event && event.state === 'failed') {
      const line = String(event.error || 'unknown error').split('\n')[0];
      this.events.error('thread', 'tid ' + event.tid + ' (' + event.name + ') failed: ' + line);
    }
  }

  _onCoroEvent(event) {
    if (event && event.state === 'failed') {
      const line = String(event.error || 'unknown error').split('\n')[0];
      this.events.error('coro', 'cid ' + event.cid + ' (' + event.name + ') failed: ' + line);
    }
  }

  _onNetworkEvent(event) {
    if (!event || typeof event !== 'object') return;
    const kind = event.kind || event.type || 'net';
    if (kind === 'dns') {
      const host = event.host || '';
      const count = Array.isArray(event.addresses) ? event.addresses.length : '';
      if (event.error) this.events.warn('net', 'dns ' + host + ': ' + event.error);
      else this.events.info('net', 'dns ' + host + (count !== '' ? ' -> ' + count + ' address' + (count === 1 ? '' : 'es') : ''));
    } else if (kind === 'listen') {
      this.events.info('net', 'listening ' + (event.listenerKind || event.kindLabel || 'tcp') + '://' + (event.host || '127.0.0.1') + ':' + (event.port ?? '?') + (event.label ? ' (' + event.label + ')' : ''));
    } else if (kind === 'http') {
      const status = event.status ?? event.statusCode ?? '';
      if (event.error) this.events.warn('net', 'http ' + (event.method || 'GET') + ' ' + (event.url || '') + ' failed: ' + event.error);
      else if (status !== '') this.events.info('net', 'http ' + (event.method || 'GET') + ' ' + (event.url || '') + ' -> ' + status + (event.elapsedMs !== undefined ? ' in ' + event.elapsedMs + 'ms' : ''));
    } else if (kind === 'error') {
      this.events.warn('net', event.message || event.error || 'network error');
    }
  }

  async start({ init = true } = {}) {
    if (this.booted) return this;
    this.booted = true;
    this.bootAt = this.now();
    this.events.info('kernel', OS_NAME + ' ' + VERSION + ' kernel ready (' + KERNEL_VERSION + ')');
    if (init) this._spawnInit();
    return this;
  }

  _spawnInit() {
    if (this.initPid !== null) return this.initPid;
    try {
      if (!this.vfs.exists('/etc/init.js')) return null;
    } catch { return null; }
    try {
      const proc = this.processes.spawn({
        pid: 1, ppid: 0, script: '/etc/init.js', name: 'init', cwd: '/',
        env: defaultEnvironment(this.hostname, this.username),
      });
      this.initPid = proc.pid;
      return proc.pid;
    } catch (error) {
      this.events.error('init', 'failed to start /etc/init.js: ' + (error.message || String(error)));
      return null;
    }
  }

  ensureProc() {
    try { this.vfs.mkdir('/proc', { recursive: true }); } catch { /* may already exist */ }
    try { this.vfs.mkdir('/proc/net', { recursive: true }); } catch { /* may already exist */ }
  }

  refreshProcfs() {
    this.ensureProc();
    const now = this.now();
    const uptimeSec = ((now - this.createdAt) / 1000).toFixed(2);
    const mem = process.memoryUsage();
    const toKb = (n) => Math.round(Number(n) / 1024);
    changedFile(this.vfs, '/proc/version', OS_NAME + ' ' + VERSION + ' (' + KERNEL_VERSION + ') JavaScript-native\n');
    changedFile(this.vfs, '/proc/uptime', uptimeSec + ' 0.00\n');
    changedFile(this.vfs, '/proc/meminfo', 'HeapUsed: ' + toKb(mem.heapUsed) + ' kB\nHeapTotal: ' + toKb(mem.heapTotal) + ' kB\nRSS: ' + toKb(mem.rss) + ' kB\nExternal: ' + toKb(mem.external) + ' kB\n');
    changedFile(this.vfs, '/proc/hostname', this.hostname + '\n');

    let procLines = ['PID\tPPID\tSTATE\tTHREADS\tNAME'];
    for (const p of this.processes.list()) procLines.push(p.pid + '\t' + p.ppid + '\t' + p.state + '\t' + p.threads + '\t' + p.name);
    changedFile(this.vfs, '/proc/processes', procLines.join('\n') + '\n');

    let threadLines = ['TID\tPID\tSTATE\tKIND\tNAME'];
    for (const t of this.threads.list(null, { limit: 300 })) threadLines.push(t.tid + '\t' + t.pid + '\t' + t.state + '\t' + t.kind + '\t' + t.name);
    changedFile(this.vfs, '/proc/threads', threadLines.join('\n') + '\n');

    let coroLines = ['CID\tPID\tTID\tSTATE\tSTEPS\tNAME'];
    for (const c of this.coros.list(null, { limit: 300 })) coroLines.push(c.cid + '\t' + c.pid + '\t' + c.tid + '\t' + c.state + '\t' + c.steps + '\t' + c.name);
    changedFile(this.vfs, '/proc/coroutines', coroLines.join('\n') + '\n');

    let netLines = ['KIND\tID\tADDR\tLABEL'];
    let netSnapshot = null;
    try { netSnapshot = this.network.snapshot(); } catch { netSnapshot = null; }
    if (netSnapshot && Array.isArray(netSnapshot.listeners)) {
      for (const l of netSnapshot.listeners) netLines.push((l.kind || 'tcp').toUpperCase() + '\t' + (l.id || '-') + '\t' + (l.host || '127.0.0.1') + ':' + l.port + '\t' + (l.label || ''));
    }
    changedFile(this.vfs, '/proc/net/tcp', netLines.join('\n') + '\n');
  }

  snapshot() {
    this.refreshProcfs();
    const netSnapshot = this.network.snapshot();
    const stats = netSnapshot.stats || {};
    return {
      identity: {
        name: this.identity.name, version: this.identity.version, kernel: this.identity.kernel,
        hostname: this.hostname, user: this.username, tagline: this.identity.tagline,
      },
      clock: {
        now: new Date(this.now()).toISOString(),
        uptimeMs: this.now() - this.createdAt,
        bootAt: new Date(this.bootAt ?? this.createdAt).toISOString(),
      },
      counts: {
        processes: this.processes.processes.size,
        activeProcesses: this.processes.aliveCount(),
        processesTotal: this.processes.processes.size,
        threads: this.threads.threads.size,
        activeThreads: this.threads.count(null, { active: true }),
        threadsTotal: this.threads.threads.size,
        coroutines: this.coros.coros.size,
        activeCoroutines: this.coros.activeCount(),
        coroutinesTotal: this.coros.coros.size,
        listeners: Array.isArray(netSnapshot.listeners) ? netSnapshot.listeners.length : 0,
        connections: stats.activeRequests || 0,
      },
      processes: this.processes.list({ limit: 200 }),
      threads: this.threads.list(null, { limit: 200 }),
      coroutines: this.coros.list(null, { limit: 200 }),
      network: netSnapshot,
      filesystem: this.vfs.usage(),
      events: this.events.list({ limit: 120 }),
      system: {
        node: process.version, platform: process.platform, arch: process.arch,
        memory: process.memoryUsage(), pid: process.pid,
        coroutineStats: this.coros.getStats(),
      },
    };
  }

  sysinfo() {
    return {
      name: this.identity.name, version: this.identity.version, kernel: this.identity.kernel,
      hostname: this.hostname, username: this.username, uptimeMs: this.now() - this.createdAt,
      node: process.version, platform: process.platform, arch: process.arch,
      processes: this.processes.aliveCount(), threads: this.threads.count(null, { active: true }),
      coroutines: this.coros.activeCount(), booted: this.booted,
    };
  }

  async shutdown() {
    if (this._shutdownPromise) return this._shutdownPromise;
    this._shutdownPromise = (async () => {
      this.shuttingDown = true;
      this.events.info('kernel', 'shutdown requested');
      try { this.processes.killAllForShutdown(); } catch { /* best effort */ }
      try { await this.network.closeAll(); } catch { /* best effort */ }
    })();
    return this._shutdownPromise;
  }
}
