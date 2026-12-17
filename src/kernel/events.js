/**
 * Bounded in-memory kernel log. Every item is JSON-serializable and appears
 * in the control room's event stream.
 */
export class EventLog {
  constructor({ limit = 400, now = Date.now } = {}) {
    this.limit = limit;
    this.now = now;
    this.seq = 0;
    this.items = [];
    this.listeners = new Set();
  }

  add(source, message, level = 'info', extra = null) {
    const item = { seq: ++this.seq, ts: this.now(), level, source: String(source), message: String(message).slice(0, 4000) };
    if (extra && typeof extra === 'object') {
      for (const key of Object.keys(extra)) {
        if (key === 'seq' || key === 'ts' || key === 'level' || key === 'source' || key === 'message') continue;
        item[key] = extra[key];
      }
    }
    this.items.push(item);
    if (this.items.length > this.limit) this.items.splice(0, this.items.length - this.limit);
    for (const listener of this.listeners) {
      try { listener(item); } catch { /* logging is not a failure point */ }
    }
    return item;
  }

  info(source, message, extra) { return this.add(source, message, 'info', extra); }
  warn(source, message, extra) { return this.add(source, message, 'warn', extra); }
  error(source, message, extra) { return this.add(source, message, 'error', extra); }

  list({ since = 0, limit = 200 } = {}) {
    const out = [];
    for (const item of this.items) {
      if (item.seq <= since) continue;
      out.push(item);
    }
    return out.length > limit ? out.slice(out.length - limit) : out;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

export class ProcessExit extends Error {
  constructor(code = 0) {
    super('process exited with code ' + code);
    this.name = 'ProcessExit';
    this.code = Number.isFinite(code) ? code : 0;
  }
}

export class KernelError extends Error {
  constructor(message, code = 'EKERNEL') {
    super(message);
    this.name = 'KernelError';
    this.code = code;
  }
}
