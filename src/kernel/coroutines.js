/**
 * User-space coroutine scheduler.
 *
 * A coroutine is an ordinary generator function. Every yielded value is a
 * scheduling request: a thenable parks the coroutine until it resolves, any
 * other value puts it at the back of the ready queue (round-robin).
 */
export class CoroutineScheduler {
  constructor({ now = Date.now, onEvent = null } = {}) {
    this.now = now;
    this.onEvent = onEvent;
    this.nextCid = 1;
    this.coros = new Map();
    this.queue = [];
    this.waiters = [];
    this.pumpScheduled = false;
    this.stats = { created: 0, completed: 0, failed: 0, steps: 0, contextSwitches: 0 };
  }

  _emit(event) {
    try { this.onEvent?.(event); } catch { /* logging must never break scheduling */ }
  }

  _schedule() {
    if (this.pumpScheduled || this.queue.length === 0) return;
    this.pumpScheduled = true;
    setImmediate(() => {
      this.pumpScheduled = false;
      this._pump();
    });
  }

  _pump() {
    const cid = this.queue.shift();
    if (cid === undefined) { this._notifyWaiters(); return; }
    const record = this.coros.get(cid);
    if (!record) { this._schedule(); this._notifyWaiters(); return; }
    if (record.state !== 'ready') { this._schedule(); this._notifyWaiters(); return; }
    this._step(record);
    this._schedule();
    this._notifyWaiters();
  }

  _step(record) {
    record.state = 'running';
    if (record.startedAt === null) record.startedAt = this.now();
    record.steps += 1;
    this.stats.steps += 1;
    this.stats.contextSwitches += 1;

    let outcome;
    try {
      outcome = record._throwNext
        ? record._iterator.throw(record._nextArg)
        : record._iterator.next(record._nextArg);
      record._throwNext = false;
      record._nextArg = undefined;
    } catch (error) {
      this._finishFailed(record, error);
      return;
    }

    if (outcome.done) { this._finishDone(record, outcome.value); return; }

    record.yields += 1;
    const value = outcome.value;
    if (value && typeof value.then === 'function') {
      record.state = 'waiting';
      Promise.resolve(value).then(
        (resolved) => this._resume(record, resolved, false),
        (rejected) => this._resume(record, rejected, true),
      );
    } else {
      record.state = 'ready';
      record._nextArg = value;
      this.queue.push(record.cid);
    }
  }

  _resume(record, value, isThrow) {
    if (record.state !== 'waiting') return;
    record.state = 'ready';
    record._nextArg = value;
    record._throwNext = isThrow;
    this.queue.push(record.cid);
    this._schedule();
  }

  _finishDone(record, result) {
    record.state = 'done';
    record.finishedAt = this.now();
    record.result = result;
    this.stats.completed += 1;
    record._resolve(result);
    this._emit({ kind: 'coroutine', cid: record.cid, pid: record.pid, name: record.name, state: 'done' });
    this._notifyWaiters();
  }

  _finishFailed(record, error) {
    record.state = 'failed';
    record.finishedAt = this.now();
    record.error = error instanceof Error ? (error.stack || error.message) : String(error);
    this.stats.failed += 1;
    record._reject(error);
    this._emit({ kind: 'coroutine', cid: record.cid, pid: record.pid, name: record.name, state: 'failed', error: record.error });
    this._notifyWaiters();
  }

  /**
   * Spawn a generator-function coroutine. Returns a live record. The record has
   * a non-enumerable done promise; use join(cid) to await it.
   */
  spawn(pid, tid, fn, args = [], options = {}) {
    if (typeof fn !== 'function') throw new TypeError('coroutine spawn requires a generator function');
    const iterator = fn(...args);
    if (!iterator || typeof iterator.next !== 'function' || typeof iterator.throw !== 'function') {
      throw new TypeError('coroutine spawn requires a generator function (got a normal function)');
    }
    const cid = this.nextCid++;
    const createdAt = this.now();
    const record = {
      cid, pid, tid,
      name: String(options.name || fn.name || ('coro-' + cid)),
      state: 'ready',
      createdAt, startedAt: null, finishedAt: null,
      steps: 0, yields: 0, result: undefined, error: null,
      _iterator: iterator, _nextArg: undefined, _throwNext: false,
    };
    let resolveDone, rejectDone;
    record.promise = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
    record.promise.catch(() => {});
    record._resolve = resolveDone;
    record._reject = rejectDone;
    this.coros.set(cid, record);
    this.stats.created += 1;
    this.queue.push(cid);
    this._emit({ kind: 'coroutine', cid, pid, name: record.name, state: 'spawned' });
    this._schedule();
    return record;
  }

  get(cid) { return this.coros.get(cid) || null; }

  join(cid) {
    const record = this.coros.get(cid);
    if (!record) throw new Error('unknown coroutine ' + cid);
    return record.promise;
  }

  _activeCount(pid = null) {
    let count = 0;
    for (const record of this.coros.values()) {
      if (pid !== null && record.pid !== pid) continue;
      if (record.state === 'ready' || record.state === 'running' || record.state === 'waiting') count += 1;
    }
    return count;
  }

  activeCount(pid = null) { return this._activeCount(pid); }

  _notifyWaiters() {
    if (this.waiters.length === 0) return;
    const remaining = [];
    for (const waiter of this.waiters) {
      if (this._activeCount(waiter.pid) === 0) {
        waiter.resolve();
      } else remaining.push(waiter);
    }
    this.waiters = remaining;
  }

  waitAll(pid = null) {
    return new Promise((resolve) => {
      this.waiters.push({ pid, resolve });
      this._notifyWaiters();
    });
  }

  /** Cancel queued coroutines for a process (called on process teardown). */
  cancelForPid(pid) {
    for (const record of this.coros.values()) {
      if (record.pid !== pid) continue;
      if (record.state === 'ready' || record.state === 'waiting' || record.state === 'running') {
        record.state = 'cancelled';
        record.finishedAt = this.now();
        record._reject(new Error('coroutine cancelled: process ended'));
      }
    }
    this._notifyWaiters();
  }

  snapshot(record) {
    return {
      cid: record.cid, pid: record.pid, tid: record.tid, name: record.name,
      state: record.state, steps: record.steps, yields: record.yields,
      createdAt: record.createdAt, startedAt: record.startedAt, finishedAt: record.finishedAt,
      error: record.error || null,
    };
  }

  list(pid = null, { limit = 200 } = {}) {
    const out = [];
    for (const record of this.coros.values()) {
      if (pid !== null && record.pid !== pid) continue;
      out.push(this.snapshot(record));
    }
    out.sort((a, b) => a.cid - b.cid);
    return out.length > limit ? out.slice(out.length - limit) : out;
  }

  getStats(pid = null) {
    return {
      ...this.stats,
      active: this._activeCount(pid),
      queued: this.queue.length,
    };
  }
}
