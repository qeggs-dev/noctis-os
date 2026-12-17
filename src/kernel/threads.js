import { AsyncLocalStorage } from 'node:async_hooks';

/** Async context for the currently executing kernel thread. */
export const threadContext = new AsyncLocalStorage();

function safeText(value) {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

function errorText(error) {
  if (error instanceof Error) return error.stack || error.message;
  return String(error);
}

/**
 * Kernel-visible threads: async control flows that share a process's VM realm,
 * globals and file descriptors. They are cooperatively scheduled by Node's
 * event loop. No CPU parallelism is promised.
 */
export class ThreadManager {
  constructor({ now = Date.now, onEvent = null, startTid = 1000 } = {}) {
    this.now = now;
    this.onEvent = onEvent;
    this.threads = new Map();
    this.nextTid = startTid;
    this.settledHandlers = new Set();
  }

  _emit(event) {
    try { this.onEvent?.(event); } catch { /* logging must never break scheduling */ }
  }

  onSettled(handler) {
    this.settledHandlers.add(handler);
    return () => this.settledHandlers.delete(handler);
  }

  create(pid, name, fn, { kind = 'worker' } = {}) {
    const tid = this.nextTid++;
    const createdAt = this.now();
    const record = {
      tid, pid,
      name: String(name || ('thread-' + tid)),
      kind, state: 'running',
      createdAt, startedAt: createdAt, finishedAt: null,
      result: undefined, error: null,
    };
    this.threads.set(tid, record);
    const context = { pid, tid, name: record.name };

    const promise = Promise.resolve()
      .then(() => threadContext.run(context, () => fn()))
      .then(
        (result) => {
          record.state = 'completed';
          record.result = result;
          record.finishedAt = this.now();
          this._emit({ kind: 'thread', tid, pid, name: record.name, state: 'completed' });
          this._notifySettled(record);
          return result;
        },
        (error) => {
          record.state = 'failed';
          record.error = errorText(error);
          record.finishedAt = this.now();
          this._emit({ kind: 'thread', tid, pid, name: record.name, state: 'failed', error: record.error });
          this._notifySettled(record);
          throw error;
        },
      );
    promise.catch(() => {}); // a thread failure is data; join() still rejects
    record.promise = promise;
    this._emit({ kind: 'thread', tid, pid, name: record.name, state: 'running' });
    return record;
  }

  _notifySettled(record) {
    for (const handler of this.settledHandlers) {
      try { handler(record); } catch { /* a listener must not take down the kernel */ }
    }
  }

  current() {
    const store = threadContext.getStore();
    if (!store) return null;
    return { tid: store.tid, pid: store.pid, name: store.name };
  }

  get(tid) { return this.threads.get(tid) || null; }

  join(tid) {
    const record = this.threads.get(tid);
    if (!record) return Promise.reject(new Error('unknown thread ' + tid));
    return record.promise;
  }

  activeForPid(pid) {
    let n = 0;
    for (const record of this.threads.values()) {
      if (record.pid === pid && record.state === 'running') n += 1;
    }
    return n;
  }

  count(pid = null, { active = false } = {}) {
    let n = 0;
    for (const record of this.threads.values()) {
      if (pid !== null && record.pid !== pid) continue;
      if (active && record.state !== 'running') continue;
      n += 1;
    }
    return n;
  }

  list(pid = null, { limit = 200, active = false } = {}) {
    const out = [];
    for (const record of this.threads.values()) {
      if (pid !== null && record.pid !== pid) continue;
      if (active && record.state !== 'running') continue;
      out.push(this.snapshot(record));
    }
    out.sort((a, b) => a.tid - b.tid);
    return out.length > limit ? out.slice(out.length - limit) : out;
  }

  snapshot(record) {
    return {
      tid: record.tid, pid: record.pid, name: record.name, kind: record.kind,
      state: record.state, createdAt: record.createdAt, startedAt: record.startedAt,
      finishedAt: record.finishedAt, error: record.error || null,
      result: record.state === 'completed' ? safeText(record.result) : null,
    };
  }
}
