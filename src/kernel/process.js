import vm from 'node:vm';
import { ProcessExit } from './events.js';
import { createSyscallApi, makeConsole, formatArgs } from './syscalls.js';

const MAX_CAPTURE = 65536;

class NormalExit {
  constructor(code) { this.code = code; }
}

function appendCapture(existing, text) {
  const next = existing + text;
  return next.length > MAX_CAPTURE ? next.slice(next.length - MAX_CAPTURE) : next;
}

function baseName(path) {
  const s = String(path).replace(/\\/g, '/');
  return s.slice(s.lastIndexOf('/') + 1) || 'process';
}

function errorText(error) {
  if (error && typeof error === 'object' && error.stack) return String(error.stack);
  return String(error);
}

function isProcessExit(error) {
  return error instanceof ProcessExit || (error && error.name === 'ProcessExit' && typeof error.code === 'number');
}

export class ProcessManager {
  constructor(kernel) {
    this.kernel = kernel;
    this.nextPid = 1;
    this.processes = new Map();
    this.kernel.threads.onSettled((record) => this._onThreadSettled(record));
  }

  /**
   * Create a process from JavaScript source held in the VFS (or provided
   * inline) and run it inside its own VM context. Returns the process record.
   */
  spawn(options = {}) {
    const kernel = this.kernel;
    const vfs = kernel.vfs;
    const script = options.script || null;
    const args = Array.isArray(options.args) ? options.args.map(String) : [];
    const cwd = options.cwd || '/home/guest';
    let code = options.source;
    if (code === null || code === undefined) {
      if (!script) throw new TypeError('spawn requires script or source');
      code = vfs.readFile(script, 'utf8');
    }
    if (typeof code !== 'string') throw new TypeError('script source must be a string');
    const filename = options.filename || script || '<eval>';
    const pid = options.pid !== undefined ? options.pid : this.nextPid++;
    if (pid >= this.nextPid) this.nextPid = pid + 1;
    if (this.processes.has(pid)) throw new Error('pid already exists: ' + pid);

    const createdAt = kernel.now();
    const proc = {
      pid, ppid: options.ppid ?? 0,
      name: options.name || baseName(filename),
      state: 'running', exitCode: null, signal: null, error: null,
      cwd, args, script: script || filename, source: code,
      env: { ...(options.env || {}) },
      createdAt, startedAt: createdAt, finishedAt: null,
      stdout: '', stderr: '',
      mainTid: null, threadIds: new Set(), childPids: new Set(),
      io: options.io || {},
      killRequested: false,
      _mainSettled: false, _mainResult: undefined, _mainError: null, _finalized: false,
      context: null, api: null,
    };
    proc.abortController = new AbortController();
    proc.abortSignal = proc.abortController.signal;

    let resolveDone;
    proc._donePromise = new Promise((resolve) => { resolveDone = resolve; });
    proc._donePromise.catch(() => {});
    proc._resolveDone = resolveDone;

    this.processes.set(pid, proc);
    if (proc.ppid && this.processes.has(proc.ppid)) this.processes.get(proc.ppid).childPids.add(pid);

    const api = createSyscallApi(kernel, proc);
    proc.api = api;
    proc.emitStdout = (text) => this._emit(proc, 'stdout', text);
    proc.emitStderr = (text) => this._emit(proc, 'stderr', text);

    const consoleObj = makeConsole(proc);
    const sandbox = {
      os: api,
      console: consoleObj,
      print: (...items) => proc.emitStdout(formatArgs(items) + '\n'),
      Buffer,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      structuredClone,
    };
    proc.context = vm.createContext(sandbox, { name: 'noctis:' + proc.name });

    let entry;
    try {
      const wrapper = new vm.Script('(async (os, args) => {\n' + code + '\n})', { filename });
      entry = wrapper.runInContext(proc.context, { timeout: 10000 });
      if (typeof entry !== 'function') throw new TypeError('script did not produce a function');
    } catch (error) {
      proc.state = 'failed';
      proc.exitCode = 1;
      proc.error = errorText(error);
      proc.finishedAt = kernel.now();
      proc._finalized = true;
      kernel.events.error('proc', 'pid ' + pid + ' (' + proc.name + ') failed to compile: ' + (error.message || String(error)));
      proc._resolveDone(this.snapshot(proc));
      throw error;
    }

    const mainRecord = kernel.threads.create(pid, 'main', async () => {
      try {
        return await entry(api, Object.freeze([...args]));
      } catch (error) {
        if (isProcessExit(error)) return new NormalExit(Number(error.code) || 0);
        throw error;
      }
    }, { kind: 'main' });
    proc.mainTid = mainRecord.tid;
    proc.threadIds.add(mainRecord.tid);

    mainRecord.promise.then(
      (value) => {
        proc._mainResult = value;
        proc._mainError = null;
        proc._mainSettled = true;
        this._maybeFinish(proc);
      },
      (error) => {
        proc._mainError = error;
        proc._mainSettled = true;
        this._maybeFinish(proc);
      },
    );

    kernel.events.info('proc', 'spawned pid ' + pid + ' (' + proc.name + ')');
    return proc;
  }

  noteThread(proc, tid) {
    if (!proc) return;
    proc.threadIds.add(tid);
  }

  _onThreadSettled(record) {
    const proc = this.processes.get(record.pid);
    if (proc) this._maybeFinish(proc);
  }

  _maybeFinish(proc) {
    if (proc._finalized || !proc._mainSettled) return;
    const alive = this.kernel.threads.activeForPid(proc.pid);
    if (alive > 0) {
      if (proc.state === 'running') proc.state = 'exiting';
      return;
    }
    if (proc.killRequested) {
      this._finalize(proc, 'killed', 137, null, 'SIGTERM');
    } else if (proc._mainError) {
      this._finalize(proc, 'failed', 1, errorText(proc._mainError), null);
    } else {
      let exitCode = 0;
      const result = proc._mainResult;
      if (result instanceof NormalExit) exitCode = result.code;
      else if (typeof result === 'number' && Number.isFinite(result)) exitCode = Math.trunc(result);
      this._finalize(proc, 'exited', exitCode, null, null);
    }
  }

  _finalize(proc, state, exitCode, error, signal) {
    if (proc._finalized) return;
    proc._finalized = true;
    proc.state = state;
    proc.exitCode = exitCode;
    proc.error = error || null;
    proc.signal = signal || null;
    proc.finishedAt = this.kernel.now();
    const aliveCoros = this.kernel.coros.activeCount(proc.pid);
    if (aliveCoros > 0) this.kernel.coros.cancelForPid(proc.pid);
    const rec = this.snapshot(proc);
    if (state === 'failed') this.kernel.events.error('proc', 'pid ' + proc.pid + ' (' + proc.name + ') failed: ' + (error || '').split('\n')[0]);
    else this.kernel.events.info('proc', 'pid ' + proc.pid + ' (' + proc.name + ') ' + state + ' code=' + exitCode);
    proc._resolveDone(rec);
  }

  _emit(proc, stream, text) {
    const chunk = String(text);
    if (!chunk) return;
    if (stream === 'stderr') {
      proc.stderr = appendCapture(proc.stderr, chunk);
      try { proc.io.stderr?.(chunk); } catch { /* sink errors are not fatal */ }
    } else {
      proc.stdout = appendCapture(proc.stdout, chunk);
      try { proc.io.stdout?.(chunk); } catch { /* sink errors are not fatal */ }
    }
  }

  get(pid) {
    const p = this.processes.get(Number(pid));
    return p || null;
  }

  wait(pid) {
    const proc = this.get(pid);
    if (!proc) return Promise.reject(new Error('no such process: ' + pid));
    return proc._donePromise;
  }

  /** Cooperative SIGTERM: abort sleeps/network waits, mark for termination. */
  kill(pid) {
    const proc = this.get(pid);
    if (!proc || proc._finalized || proc.killRequested) return false;
    proc.killRequested = true;
    proc.signal = 'SIGTERM';
    this.kernel.events.info('proc', 'signal SIGTERM -> pid ' + proc.pid);
    try { proc.abortController.abort(new ProcessExit(137)); } catch { /* ignore */ }
    this._maybeFinish(proc);
    return true;
  }

  /** Forcefully forget a process's live tasks during kernel shutdown. */
  forceFinalize(proc, state = 'killed', exitCode = 137) {
    if (!proc || proc._finalized) return;
    proc.killRequested = true;
    try { proc.abortController.abort(new ProcessExit(exitCode)); } catch { /* ignore */ }
    this._finalize(proc, state, exitCode, null, 'SIGTERM');
  }

  killAllForShutdown() {
    for (const proc of this.processes.values()) this.forceFinalize(proc);
  }

  snapshot(proc) {
    return {
      pid: proc.pid, ppid: proc.ppid, name: proc.name, state: proc.state,
      exitCode: proc.exitCode, signal: proc.signal, error: proc.error,
      cwd: proc.cwd, args: [...proc.args], script: proc.script,
      createdAt: proc.createdAt, startedAt: proc.startedAt, finishedAt: proc.finishedAt,
      mainTid: proc.mainTid, threads: this.kernel.threads.activeForPid(proc.pid),
      stdoutBytes: proc.stdout.length, stderrBytes: proc.stderr.length,
    };
  }

  list({ limit = 200 } = {}) {
    const items = [...this.processes.values()].map((proc) => this.snapshot(proc));
    items.sort((a, b) => a.pid - b.pid);
    return items.length > limit ? items.slice(items.length - limit) : items;
  }

  aliveCount() {
    let n = 0;
    for (const proc of this.processes.values()) {
      if (proc.state === 'running' || proc.state === 'exiting') n += 1;
    }
    return n;
  }
}
