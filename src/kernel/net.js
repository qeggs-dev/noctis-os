/**
 * NOCTIS NetworkSubsystem: real DNS, HTTP(S) client/server and TCP transport.
 * Built only on Node built-ins; all socket/server emitters get error listeners.
 */
import { lookup as dnsLookupCallback, promises as dnsPromises } from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { performance } from "node:perf_hooks";
import { normalizeResponse, parseRequestTarget, problem } from "./http.js";
import { BodyTooLargeError, bodyToBuffer, chunkByteLength, decodeContent } from "./net/content.js";

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_BYTES = 2_000_000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_TCP_TIMEOUT_MS = 10000;
const DEFAULT_MAX_REQUEST_BODY_BYTES = Number.MAX_SAFE_INTEGER;
const USER_AGENT = "NOCTIS/0.1";
const MAX_REQUEST_RECORDS = 50;
const MAX_RECENT = 50;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SENSITIVE_REDIRECT_HEADERS = ["authorization", "cookie", "proxy-authorization"];
const BODY_HEADERS = ["content-length", "content-type", "content-encoding", "content-language", "content-location", "transfer-encoding"];
const TOKEN_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const CONTEXTUALIZED = Symbol("contextualized");

function elapsedSince(start, end) {
  const value = Number(end) - Number(start);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

function messageOf(error) {
  if (error instanceof Error) return error.message || error.name || "Error";
  return String(error ?? "Error");
}

/** Attach URL/operation context while keeping the original class, code and cause. */
function contextualize(cause, prefix) {
  const err = cause instanceof Error ? cause : new Error(String(cause));
  if (!err[CONTEXTUALIZED] && prefix) {
    err.message = `${prefix}: ${err.message}`;
    err[CONTEXTUALIZED] = true;
  }
  return err;
}

function setOwn(target, key, value) {
  Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function cloneHeaders(headers) {
  const out = {};
  if (!headers) return out;
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    setOwn(out, String(name).toLowerCase(), Array.isArray(value) ? value.slice() : value);
  }
  return out;
}

function normalizeHost(host, name = "host") {
  if (typeof host !== "string" || host.trim() === "") throw new TypeError(`${name} must be a non-empty string`);
  return host.trim();
}

function unbracketHost(host) {
  return host.length > 2 && host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function bracketHost(host) {
  const value = String(host);
  return value.includes(":") && !value.startsWith("[") ? `[${value}]` : value;
}

function validatePort(port, { allowZero = true } = {}) {
  const value = Number(port);
  if (!Number.isInteger(value) || value < 0 || value > 65535 || (!allowZero && value === 0)) {
    throw new RangeError(allowZero ? "port must be an integer from 0 to 65535" : "port must be an integer from 1 to 65535");
  }
  return value;
}

function normalizeTimeout(value, fallback, name) {
  const result = value === undefined ? fallback : value;
  if (typeof result !== "number" || !Number.isFinite(result) || result < 0) {
    throw new RangeError(`${name} must be a non-negative finite number`);
  }
  return result;
}

function normalizeLimit(value, fallback, name, allowZero = false) {
  const result = value === undefined ? fallback : value;
  if (!Number.isInteger(result) || result < (allowZero ? 0 : 1)) {
    throw new RangeError(`${name} must be a ${allowZero ? "non-negative" : "positive"} integer`);
  }
  return result;
}

function parseHttpUrl(input) {
  let url;
  if (input instanceof URL) {
    url = new URL(input.href);
  } else {
    try {
      url = new URL(String(input));
    } catch (cause) {
      const err = new Error(`invalid URL: ${String(input)}`);
      err.code = "ERR_INVALID_URL";
      err.cause = cause;
      throw err;
    }
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    const err = new Error(`unsupported URL protocol: ${url.protocol}`);
    err.code = "ERR_INVALID_PROTOCOL";
    throw err;
  }
  url.hash = "";
  return url;
}

function displayUrl(value) {
  try {
    const url = value instanceof URL ? new URL(value.href) : new URL(String(value));
    if (url.username || url.password) { url.username = ""; url.password = ""; }
    return url.href;
  } catch {
    return String(value);
  }
}

function copyClientHeaders(input) {
  if (input == null) return Object.assign(Object.create(null), { "user-agent": USER_AGENT, "accept-encoding": "gzip, deflate, br", connection: "close" });
  if (typeof input !== "object" || Array.isArray(input)) throw new TypeError("opts.headers must be an object");
  const out = Object.create(null);
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined) continue;
    out[String(name).toLowerCase()] = Array.isArray(value) ? value.slice() : value;
  }
  if (!("user-agent" in out)) out["user-agent"] = USER_AGENT;
  if (!("accept-encoding" in out)) out["accept-encoding"] = "gzip, deflate, br";
  out.connection = "close";
  return out;
}

function timeoutError(ms) {
  const shown = Math.max(1, Math.ceil(Number(ms) || 0));
  const err = new Error(`request timed out after ${shown}ms`);
  err.code = "ETIMEDOUT";
  err.timeout = true;
  return err;
}

function normalizeSignal(signal) {
  if (signal === undefined || signal === null) return null;
  if (typeof signal !== "object" || typeof signal.aborted !== "boolean" ||
      typeof signal.addEventListener !== "function" || typeof signal.removeEventListener !== "function") {
    const err = new TypeError("opts.signal must be an AbortSignal");
    err.code = "ERR_INVALID_SIGNAL";
    throw err;
  }
  return signal;
}

function abortErrorFromSignal(signal) {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(reason === undefined ? "The operation was aborted" : String(reason));
  err.name = "AbortError";
  err.code = "ABORT_ERR";
  return err;
}

function readRequestBody(req, limit) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let total = 0;
    const chunks = [];
    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
    };
    const done = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > limit) {
        const err = new Error(`request body exceeds ${limit} bytes`);
        err.code = "ERR_REQUEST_TOO_LARGE";
        err.statusCode = 413;
        done(err);
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => done(null, Buffer.concat(chunks, total));
    const onError = (err) => done(err);
    const onAborted = () => {
      const err = new Error("request aborted before body completed");
      err.code = "ECONNRESET";
      done(err);
    };
    const onClose = () => {
      if (!settled && !req.complete) onAborted();
    };
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
    if (req.readableEnded) done(null, Buffer.alloc(0));
  });
}

/**
 * NetworkSubsystem
 *
 * Tracking semantics (all snapshot fields are JSON-safe):
 * - stats.requests counts every HTTP request record: outbound httpRequest calls
 *   and inbound requests handled by listenHttp. Each record also has an additive
 *   direction field ("outbound" | "inbound"); only the newest 50 are retained.
 * - listeners[].requests counts inbound HTTP requests or accepted TCP sockets.
 * - stats.activeRequests is the number of pending HTTP records (both directions).
 * - bytesSent/bytesReceived count HTTP/TCP payload bytes, not HTTP header bytes;
 *   arbitrary bytes on sockets passed to listenTcp onConnection are not counted.
 * - ok is true only for 2xx HTTP responses. Ordinary 4xx/5xx handler responses
 *   resolve as completed requests; thrown handlers and transport/timeout/size
 *   failures increment stats.errors and emit a kind:"error" event.
 * - onEvent delivers kind "dns" | "http" | "listen" (start) | "error". Listener
 *   closes and TCP exchanges are recorded in snapshot().recent.
 */
export class NetworkSubsystem {
  constructor(options = {}) {
    const { now = Date.now } = options ?? {};
    if (typeof now !== "function") throw new TypeError("now must be a function");
    this._now = now;
    this.stats = {
      requests: 0,
      errors: 0,
      dnsLookups: 0,
      connectionsOpened: 0,
      bytesSent: 0,
      bytesReceived: 0,
      activeRequests: 0,
    };
    this._listeners = new Map();
    this._requests = [];
    this._recent = [];
    this._eventListeners = new Set();
    this._activeRecords = new WeakSet();
    this._requestSeq = 0;
    this._httpSeq = 0;
    this._tcpSeq = 0;
  }

  _time() {
    const value = Number(this._now());
    return Number.isFinite(value) ? value : Date.now();
  }

  /** Register an event consumer; returns an unsubscribe function. */
  onEvent(fn) {
    if (typeof fn !== "function") throw new TypeError("onEvent requires a function");
    this._eventListeners.add(fn);
    return () => this._eventListeners.delete(fn);
  }

  _emit(event) {
    for (const fn of Array.from(this._eventListeners)) {
      try { fn(event); } catch { /* a log consumer must never break network I/O */ }
    }
  }

  _log(line) {
    const clean = String(line).replace(/[\r\n]+/g, " ").slice(0, 500);
    this._recent.push(clean);
    if (this._recent.length > MAX_RECENT) this._recent.splice(0, this._recent.length - MAX_RECENT);
  }

  _fail(scope, error, context = {}) {
    this.stats.errors += 1;
    const err = error instanceof Error ? error : new Error(String(error));
    const message = messageOf(err);
    const event = { kind: "error", scope, message };
    if (typeof err.code === "string" || typeof err.code === "number") event.code = err.code;
    for (const [key, value] of Object.entries(context)) {
      if (value !== undefined) event[key] = value;
    }
    event.at = this._time();
    this._emit(event);
    this._log(`ERROR ${scope}: ${message}`);
    return message;
  }

  _newRequestRecord({ method, url, direction }) {
    this._requestSeq += 1;
    const rec = {
      id: `req-${this._requestSeq}`,
      at: this._time(),
      method,
      url,
      elapsedMs: 0,
      bytes: 0,
      state: "pending",
      direction,
    };
    this._requests.push(rec);
    if (this._requests.length > MAX_REQUEST_RECORDS) this._requests.shift();
    this._activeRecords.add(rec);
    this.stats.requests += 1;
    this.stats.activeRequests += 1;
    return rec;
  }

  _finishRequest(rec, { status, bytes, state, error }) {
    if (!this._activeRecords.has(rec)) return;
    this._activeRecords.delete(rec);
    this.stats.activeRequests = Math.max(0, this.stats.activeRequests - 1);
    if (status !== undefined && Number.isFinite(status)) rec.status = status;
    if (bytes !== undefined) rec.bytes = bytes;
    rec.elapsedMs = elapsedSince(rec.at, this._time());
    rec.state = state || "complete";
    if (error !== undefined && error !== null) rec.error = String(error);
  }

  _snapshotRecord(rec) {
    const out = { id: rec.id, at: rec.at, method: rec.method, url: rec.url };
    if (rec.status !== undefined) out.status = rec.status;
    out.elapsedMs = rec.state === "pending" ? elapsedSince(rec.at, this._time()) : rec.elapsedMs;
    out.bytes = rec.bytes;
    if (rec.error !== undefined) out.error = rec.error;
    out.state = rec.state;
    if (rec.direction !== undefined) out.direction = rec.direction;
    return out;
  }

  _makeLookup() {
    return (hostname, options, callback) => {
      let lookupOptions = options;
      let cb = callback;
      if (typeof lookupOptions === "function") { cb = lookupOptions; lookupOptions = {}; }
      const host = unbracketHost(String(hostname));
      const startedAt = this._time();
      this.stats.dnsLookups += 1;
      const onResolved = (...args) => {
        if (!args[0]) {
          const elapsedMs = elapsedSince(startedAt, this._time());
          let addresses;
          if (Array.isArray(args[1])) addresses = args[1].map((entry) => ({ address: entry.address, family: entry.family }));
          else addresses = [{ address: args[1], family: args[2] }];
          this._log(`DNS ${host} -> ${addresses.length} address${addresses.length === 1 ? "" : "es"} (${elapsedMs}ms)`);
          this._emit({ kind: "dns", host, addresses: addresses.map((entry) => ({ ...entry })), elapsedMs, at: this._time() });
        }
        if (typeof cb === "function") cb(...args);
      };
      try { dnsLookupCallback(host, lookupOptions, onResolved); }
      catch (err) { if (typeof cb === "function") cb(err); }
    };
  }

  async dnsLookup(host) {
    let name;
    const startedAt = this._time();
    try {
      name = normalizeHost(host);
    } catch (cause) {
      const err = contextualize(cause, "DNS lookup failed");
      err.code = "ERR_INVALID_HOST";
      this._fail("dns", err, { host: String(host ?? "") });
      throw err;
    }
    this.stats.dnsLookups += 1;
    try {
      const rows = await dnsPromises.lookup(unbracketHost(name), { all: true, verbatim: true });
      const elapsedMs = elapsedSince(startedAt, this._time());
      const addresses = rows.map((entry) => ({ address: entry.address, family: entry.family }));
      this._log(`DNS ${name} -> ${addresses.length} address${addresses.length === 1 ? "" : "es"} (${elapsedMs}ms)`);
      this._emit({ kind: "dns", host: name, addresses: addresses.map((entry) => ({ ...entry })), elapsedMs, at: this._time() });
      return { host: name, addresses, elapsedMs };
    } catch (cause) {
      const err = contextualize(cause, `DNS lookup failed for ${name}`);
      err.code = err.code || "ERR_DNS_LOOKUP";
      this._fail("dns", err, { host: name });
      throw err;
    }
  }

  /**
   * Perform an HTTP(S) request with redirect, decompression, byte-limit, timeout
   * and progress tracking. Transport/protocol failures reject with an Error
   * carrying a code; HTTP error statuses resolve with ok:false.
   */
  async httpRequest(urlInput, options = {}) {
    const opts = options ?? {};
    let url;
    let method;
    let headers;
    let body;
    let timeoutMs;
    let maxRedirects;
    let maxBytes;
    let signal;
    try {
      if (typeof opts !== "object" || Array.isArray(opts)) throw new TypeError("httpRequest options must be an object");
      url = parseHttpUrl(urlInput);
      method = String(opts.method ?? "GET").toUpperCase();
      if (!TOKEN_RE.test(method)) {
        const err = new Error("invalid HTTP method");
        err.code = "ERR_INVALID_METHOD";
        throw err;
      }
      timeoutMs = normalizeTimeout(opts.timeoutMs, DEFAULT_TIMEOUT_MS, "timeoutMs");
      maxRedirects = normalizeLimit(opts.maxRedirects, DEFAULT_MAX_REDIRECTS, "maxRedirects", true);
      maxBytes = normalizeLimit(opts.maxBytes, DEFAULT_MAX_BYTES, "maxBytes", true);
      headers = copyClientHeaders(opts.headers);
      body = opts.body === undefined || opts.body === null ? null : bodyToBuffer(opts.body);
      signal = normalizeSignal(opts.signal);
    } catch (cause) {
      let err = cause instanceof Error ? cause : new Error(String(cause));
      if (!err.code) err.code = "ERR_INVALID_HTTP_REQUEST";
      err = contextualize(err, "invalid HTTP request");
      this._fail("http-client", err, { url: String(urlInput ?? "") });
      throw err;
    }

    const rec = this._newRequestRecord({ method, url: url.href, direction: "outbound" });
    const startedReal = performance.now();
    let activeUrl = url;
    let activeMethod = method;
    let activeHeaders = headers;
    let activeBody = body;
    const redirects = [];
    let redirectCount = 0;
    let lastStatus;
    let partialBytes = 0;

    try {
      while (true) {
        if (signal && signal.aborted) throw abortErrorFromSignal(signal);
        let remaining = 0;
        if (timeoutMs > 0) {
          remaining = timeoutMs - (performance.now() - startedReal);
          if (remaining <= 0) throw timeoutError(timeoutMs);
        }
        const attempt = await this._httpAttempt(activeUrl, {
          method: activeMethod, headers: activeHeaders, body: activeBody,
          timeoutMs: remaining > 0 ? remaining : timeoutMs, maxBytes, requestId: rec.id, signal,
        });
        lastStatus = attempt.status;
        partialBytes = attempt.rawBytes;
        let location = attempt.headers.location;
        if (Array.isArray(location)) location = location[0];
        const isRedirect = REDIRECT_STATUSES.has(attempt.status) && typeof location === "string" && location.trim() !== "";
        if (isRedirect && maxRedirects > 0) {
          if (redirectCount >= maxRedirects) {
            const err = new Error(`too many redirects (maximum ${maxRedirects})`);
            err.code = "ERR_TOO_MANY_REDIRECTS";
            err.status = attempt.status;
            err.redirects = redirects.slice();
            throw err;
          }
          let nextUrl;
          try {
            nextUrl = new URL(location.trim(), activeUrl);
          } catch (cause) {
            const err = new Error(`invalid redirect location: ${location}`);
            err.code = "ERR_INVALID_REDIRECT";
            err.cause = cause;
            err.status = attempt.status;
            throw err;
          }
          if (nextUrl.protocol !== "http:" && nextUrl.protocol !== "https:") {
            const err = new Error(`unsupported redirect protocol: ${nextUrl.protocol}`);
            err.code = "ERR_INVALID_REDIRECT";
            err.status = attempt.status;
            throw err;
          }
          nextUrl.hash = "";
          let nextMethod = activeMethod;
          let nextBody = activeBody;
          let dropBody = false;
          if (attempt.status === 303) {
            if (activeMethod !== "HEAD") nextMethod = "GET";
            dropBody = true;
          } else if ((attempt.status === 301 || attempt.status === 302) && activeMethod === "POST") {
            nextMethod = "GET";
            dropBody = true;
          }
          const nextHeaders = { ...activeHeaders };
          delete nextHeaders.host;
          delete nextHeaders["content-length"];
          if (activeUrl.origin !== nextUrl.origin) {
            for (const name of SENSITIVE_REDIRECT_HEADERS) delete nextHeaders[name];
          }
          if (dropBody) {
            nextBody = null;
            for (const name of BODY_HEADERS) delete nextHeaders[name];
          }
          activeUrl = nextUrl;
          activeMethod = nextMethod;
          activeHeaders = nextHeaders;
          activeBody = nextBody;
          redirectCount += 1;
          redirects.push(nextUrl.href);
          this._log(`HTTP redirect ${attempt.status} ${displayUrl(url.href)} -> ${displayUrl(nextUrl.href)}`);
          continue;
        }
        const decoded = attempt.body;
        const result = {
          ok: attempt.status >= 200 && attempt.status < 300,
          status: attempt.status,
          statusText: attempt.statusText,
          url: activeUrl.href,
          headers: attempt.headers,
          body: decoded,
          bodyText: decoded.toString("utf8"),
          elapsedMs: 0,
          bytes: decoded.length,
          redirects: redirects.slice(),
        };
        this._finishRequest(rec, { status: attempt.status, bytes: result.bytes, state: "complete" });
        result.elapsedMs = rec.elapsedMs;
        this._log(`HTTP ${method} ${displayUrl(activeUrl.href)} -> ${attempt.status} ${result.elapsedMs}ms ${result.bytes}B`);
        this._emit({
          kind: "http", direction: "outbound", requestId: rec.id, method, url: activeUrl.href,
          status: attempt.status, ok: result.ok, elapsedMs: result.elapsedMs, bytes: result.bytes,
          redirects: redirects.length, at: this._time(),
        });
        return result;
      }
    } catch (cause) {
      let err = cause instanceof Error ? cause : new Error(String(cause));
      if (!err.code) err.code = "ERR_HTTP_REQUEST";
      err = contextualize(err, `HTTP ${method} ${displayUrl(url.href)} failed`);
      if (err.status === undefined && lastStatus !== undefined) err.status = lastStatus;
      if (typeof err.partialBytes === "number") partialBytes = err.partialBytes;
      err.requestId = rec.id;
      this._finishRequest(rec, { status: err.status, bytes: partialBytes, state: "error", error: messageOf(err) });
      this._fail("http-client", err, { requestId: rec.id, method, url: displayUrl(url.href) });
      throw err;
    }
  }

  _httpAttempt(url, { method, headers, body, timeoutMs, maxBytes, requestId, signal }) {
    return new Promise((resolve, reject) => {
      const transport = url.protocol === "https:" ? https : http;
      const display = displayUrl(url.href);
      let req = null;
      let res = null;
      let timer = null;
      let settled = false;
      let socketCounted = false;
      let receivedRaw = 0;
      let onAbort = null;
      const chunks = [];
      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (signal && onAbort) {
          try { signal.removeEventListener("abort", onAbort); } catch { /* foreign signal */ }
          onAbort = null;
        }
      };
      const fail = (cause) => {
        if (settled) return;
        settled = true;
        cleanup();
        let err = cause instanceof Error ? cause : new Error(String(cause));
        if (!err.code) err.code = "ERR_HTTP_REQUEST";
        err = contextualize(err, `HTTP ${method} ${display} failed`);
        if (err.partialBytes === undefined) err.partialBytes = receivedRaw;
        if (err.status === undefined && res && res.statusCode !== undefined) err.status = res.statusCode;
        try { res?.destroy(); } catch { /* already closed */ }
        try { req?.destroy(); } catch { /* already closed */ }
        reject(err);
      };

      try {
        const requestHeaders = { ...headers };
        requestHeaders.connection = "close";
        if (body !== null) {
          requestHeaders["content-length"] = String(body.length);
          delete requestHeaders["transfer-encoding"];
        }
        req = transport.request(url, { method, headers: requestHeaders, agent: false, lookup: this._makeLookup() });
      } catch (cause) {
        let err = cause instanceof Error ? cause : new Error(String(cause));
        if (!err.code) err.code = "ERR_HTTP_REQUEST";
        err.partialBytes = 0;
        reject(contextualize(err, `HTTP ${method} ${display} failed`));
        return;
      }

      if (timeoutMs > 0) {
        timer = setTimeout(() => fail(timeoutError(timeoutMs)), Math.max(1, Math.ceil(timeoutMs)));
        if (typeof timer.unref === "function") timer.unref();
      }
      if (signal) {
        onAbort = () => fail(abortErrorFromSignal(signal));
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
      }

      req.on("socket", (socket) => {
        socket.on("error", () => { /* surfaced through the request error event */ });
        const markOpened = () => {
          if (!socketCounted) { socketCounted = true; this.stats.connectionsOpened += 1; }
        };
        if (socket.connecting) socket.once("connect", markOpened);
        else markOpened();
        socket.once("secureConnect", markOpened);
      });
      req.on("error", (err) => fail(err));
      req.on("response", (response) => {
        res = response;
        res.on("error", (err) => fail(err));
        res.on("aborted", () => {
          const err = new Error("response aborted before completion");
          err.code = "ECONNRESET";
          fail(err);
        });
        res.on("data", (chunk) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          receivedRaw += buf.length;
          this.stats.bytesReceived += buf.length;
          if (receivedRaw > maxBytes) { fail(new BodyTooLargeError(maxBytes)); return; }
          chunks.push(buf);
        });
        res.on("close", () => {
          if (!settled && res && !res.complete) {
            const err = new Error("response closed before completion");
            err.code = "ECONNRESET";
            fail(err);
          }
        });
        res.on("end", () => {
          if (settled) return;
          if (!res.complete) {
            const err = new Error("response ended before completion");
            err.code = "ECONNRESET";
            fail(err);
            return;
          }
          const raw = Buffer.concat(chunks, receivedRaw);
          const decoding = receivedRaw === 0 ? Promise.resolve(Buffer.alloc(0)) : decodeContent(raw, res.headers["content-encoding"], maxBytes);
          decoding.then((decoded) => {
            if (settled) return;
            let result;
            try {
              const status = res.statusCode || 0;
              result = {
                status,
                statusText: res.statusMessage || http.STATUS_CODES[status] || "",
                headers: cloneHeaders(res.headers),
                body: decoded,
                rawBytes: receivedRaw,
              };
            } catch (err) {
              fail(err);
              return;
            }
            settled = true;
            cleanup();
            try { if (req && !req.destroyed) req.destroy(); } catch { /* response already ended */ }
            resolve(result);
          }, (err) => fail(err));
        });
      });
      req.on("close", () => {
        if (!settled && (!res || !res.complete)) {
          const err = new Error("connection closed before response completed");
          err.code = "ECONNRESET";
          fail(err);
        }
      });
      if (body !== null) this.stats.bytesSent += body.length;
      try {
        if (body !== null) req.end(body);
        else req.end();
      } catch (err) {
        fail(err);
      }
    });
  }

  /**
   * Open a TCP connection, write all bytes and half-close the write side, then
   * collect the peer response until FIN. Timeout/error releases the socket.
   */
  async tcpExchange(options = {}) {
    return await new Promise((resolve, reject) => {
      const opts = options ?? {};
      let host;
      let port;
      let timeoutMs;
      let payload;
      const startedAt = this._time();
      try {
        if (typeof opts !== "object" || Array.isArray(opts)) throw new TypeError("tcpExchange options must be an object");
        host = normalizeHost(opts.host);
        port = validatePort(opts.port, { allowZero: false });
        timeoutMs = normalizeTimeout(opts.timeoutMs, DEFAULT_TCP_TIMEOUT_MS, "timeoutMs");
        payload = bodyToBuffer(opts.data);
      } catch (cause) {
        let err = cause instanceof Error ? cause : new Error(String(cause));
        if (!err.code) err.code = "ERR_INVALID_TCP_EXCHANGE";
        err = contextualize(err, "invalid TCP exchange");
        this._fail("tcp-exchange", err, { host: opts && opts.host, port: opts && opts.port });
        reject(err);
        return;
      }
      const labelHost = bracketHost(host);
      let socket = null;
      let timer = null;
      let settled = false;
      let received = 0;
      const chunks = [];
      const cleanup = () => { if (timer) { clearTimeout(timer); timer = null; } };
      const fail = (cause) => {
        if (settled) return;
        settled = true;
        cleanup();
        let err = cause instanceof Error ? cause : new Error(String(cause));
        if (!err.code) err.code = "ERR_TCP_EXCHANGE";
        err = contextualize(err, `TCP exchange ${labelHost}:${port} failed`);
        err.partialBytes = received;
        this._fail("tcp-exchange", err, { host, port });
        try {
          if (socket && err.timeout && typeof socket.resetAndDestroy === "function") socket.resetAndDestroy();
          else socket?.destroy();
        } catch { try { socket?.destroy(); } catch { /* already closed */ } }
        reject(err);
      };
      try {
        socket = net.createConnection({ host: unbracketHost(host), port, lookup: this._makeLookup() });
      } catch (cause) {
        fail(cause);
        return;
      }
      socket.on("error", fail);
      socket.once("connect", () => {
        if (settled) return;
        this.stats.connectionsOpened += 1;
        this.stats.bytesSent += payload.length;
        try { socket.end(payload); } catch (err) { fail(err); }
      });
      socket.on("data", (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        chunks.push(buf);
        received += buf.length;
        this.stats.bytesReceived += buf.length;
      });
      socket.once("end", () => {
        if (settled) return;
        settled = true;
        cleanup();
        const data = Buffer.concat(chunks, received);
        const elapsedMs = elapsedSince(startedAt, this._time());
        this._log(`TCP ${labelHost}:${port} -> ${data.length}B (${elapsedMs}ms)`);
        resolve({ data, elapsedMs, bytes: data.length });
      });
      socket.once("close", () => {
        if (!settled) {
          const err = new Error("connection closed before end of response");
          err.code = "ECONNRESET";
          fail(err);
        }
      });
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          const err = new Error(`TCP exchange timed out after ${timeoutMs}ms`);
          err.code = "ETIMEDOUT";
          err.timeout = true;
          fail(err);
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      }
    });
  }

  /**
   * Start a TCP listener. The callback receives the native net.Socket; it is
   * invoked as onConnection(socket) and may throw or return a rejected promise.
   */
  async listenTcp(options = {}, label = undefined) {
    const opts = options ?? {};
    let host;
    let port;
    let onConnection;
    let effectiveLabel;
    try {
      if (typeof opts !== "object" || Array.isArray(opts)) throw new TypeError("listenTcp options must be an object");
      host = normalizeHost(opts.host === undefined ? "127.0.0.1" : opts.host);
      port = validatePort(opts.port === undefined ? 0 : opts.port, { allowZero: true });
      onConnection = opts.onConnection;
      if (typeof onConnection !== "function") {
        const err = new TypeError("listenTcp requires an onConnection function");
        err.code = "ERR_INVALID_ARG_TYPE";
        throw err;
      }
      effectiveLabel = String(label ?? opts.label ?? "tcp").replace(/[\r\n]+/g, " ").slice(0, 100);
    } catch (cause) {
      let err = cause instanceof Error ? cause : new Error(String(cause));
      err = contextualize(err, "invalid TCP listener options");
      this._fail("tcp-listen", err, {});
      throw err;
    }

    this._tcpSeq += 1;
    const id = `tcp-${this._tcpSeq}`;
    const entry = {
      id, kind: "tcp", host, port, label: effectiveLabel, startedAt: this._time(), requests: 0,
      url: "", sockets: new Set(), closing: false, closePromise: null, close: null,
    };
    const server = net.createServer();
    let listenSettled = false;
    let resolveListen;
    let rejectListen;
    const listenPromise = new Promise((resolve, reject) => { resolveListen = resolve; rejectListen = reject; });

    server.on("listening", () => {
      if (listenSettled) return;
      listenSettled = true;
      const address = server.address();
      entry.host = address && typeof address === "object" ? address.address : host;
      entry.port = address && typeof address === "object" ? address.port : port;
      entry.url = `tcp://${bracketHost(entry.host)}:${entry.port}`;
      this._listeners.set(id, entry);
      this._log(`LISTEN tcp ${id} ${bracketHost(entry.host)}:${entry.port} [${entry.label}]`);
      this._emit({ kind: "listen", action: "start", listenerKind: "tcp", id, host: entry.host, port: entry.port, url: entry.url, label: entry.label, at: this._time() });
      resolveListen();
    });
    server.on("error", (cause) => {
      if (!listenSettled) {
        listenSettled = true;
        const err = contextualize(cause, `TCP listener ${id} failed`);
        err.code = err.code || "ERR_TCP_LISTEN";
        this._fail("tcp-listen", err, { listenerId: id, host, port, label: effectiveLabel });
        rejectListen(err);
      } else {
        const err = contextualize(cause, `TCP listener ${id} error`);
        this._fail("tcp-server", err, { listenerId: id, host: entry.host, port: entry.port, label: entry.label });
      }
    });
    server.on("connection", (socket) => { this._handleTcpConnection(entry, socket, onConnection); });

    entry.close = () => {
      if (entry.closePromise) return entry.closePromise;
      entry.closing = true;
      entry.closePromise = new Promise((resolve) => {
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          this._listeners.delete(id);
          this._log(`CLOSE tcp ${id} ${bracketHost(entry.host)}:${entry.port}`);
          resolve();
        };
        if (!server.listening) {
          for (const socket of entry.sockets) { try { socket.destroy(); } catch { /* already closed */ } }
          finish();
          return;
        }
        try {
          server.close((err) => {
            if (err) {
              const closeErr = contextualize(err, `TCP listener ${id} close failed`);
              this._fail("tcp-close", closeErr, { listenerId: id, host: entry.host, port: entry.port });
            }
            finish();
          });
        } catch (cause) {
          const err = contextualize(cause, `TCP listener ${id} close failed`);
          this._fail("tcp-close", err, { listenerId: id, host: entry.host, port: entry.port });
          finish();
          return;
        }
        for (const socket of Array.from(entry.sockets)) { try { socket.destroy(); } catch { /* already closed */ } }
      });
      return entry.closePromise;
    };

    try {
      server.listen({ host: unbracketHost(host), port });
    } catch (cause) {
      if (!listenSettled) {
        listenSettled = true;
        const err = contextualize(cause, `TCP listener ${id} failed`);
        err.code = err.code || "ERR_TCP_LISTEN";
        this._fail("tcp-listen", err, { listenerId: id, host, port, label: effectiveLabel });
        rejectListen(err);
      }
    }
    await listenPromise;
    return { id, host: entry.host, port: entry.port, url: entry.url, close: entry.close };
  }

  _handleTcpConnection(entry, socket, onConnection) {
    this.stats.connectionsOpened += 1;
    entry.requests += 1;
    if (entry.closing) { try { socket.destroy(); } catch { /* already closed */ } return; }
    entry.sockets.add(socket);
    socket.once("close", () => entry.sockets.delete(socket));
    socket.on("error", (cause) => {
      const err = contextualize(cause, `TCP socket on listener ${entry.id} error`);
      this._fail("tcp-socket", err, { listenerId: entry.id });
    });
    try {
      const result = onConnection(socket);
      if (result && typeof result.then === "function") {
        Promise.resolve(result).catch((cause) => {
          const err = contextualize(cause, `TCP connection handler on ${entry.id} failed`);
          this._fail("tcp-handler", err, { listenerId: entry.id });
          try { socket.destroy(); } catch { /* already closed */ }
        });
      }
    } catch (cause) {
      const err = contextualize(cause, `TCP connection handler on ${entry.id} failed`);
      this._fail("tcp-handler", err, { listenerId: entry.id });
      try { socket.destroy(); } catch { /* already closed */ }
    }
  }

  /**
   * Start an HTTP server. The handler may return a response object/string/Buffer,
   * or use Node-style (req, res) with res.end(...). Handler throws become 500 JSON.
   */
  async listenHttp(handler, options = {}) {
    const opts = options ?? {};
    let host;
    let port;
    let label;
    let maxBodyBytes;
    try {
      if (typeof handler !== "function") {
        const err = new TypeError("listenHttp requires a handler function");
        err.code = "ERR_INVALID_ARG_TYPE";
        throw err;
      }
      if (typeof opts !== "object" || Array.isArray(opts)) throw new TypeError("listenHttp options must be an object");
      host = normalizeHost(opts.host === undefined ? "127.0.0.1" : opts.host);
      port = validatePort(opts.port === undefined ? 0 : opts.port, { allowZero: true });
      label = String(opts.label === undefined ? "http" : opts.label).replace(/[\r\n]+/g, " ").slice(0, 100);
      maxBodyBytes = normalizeLimit(opts.maxBodyBytes, DEFAULT_MAX_REQUEST_BODY_BYTES, "maxBodyBytes", true);
    } catch (cause) {
      let err = cause instanceof Error ? cause : new Error(String(cause));
      err = contextualize(err, "invalid HTTP listener options");
      this._fail("http-listen", err, {});
      throw err;
    }

    this._httpSeq += 1;
    const id = `http-${this._httpSeq}`;
    const entry = {
      id, kind: "http", host, port, label, startedAt: this._time(), requests: 0,
      maxBodyBytes, url: "", sockets: new Set(), closing: false, closePromise: null, close: null,
    };
    const server = http.createServer();
    let listenSettled = false;
    let resolveListen;
    let rejectListen;
    const listenPromise = new Promise((resolve, reject) => { resolveListen = resolve; rejectListen = reject; });

    server.on("listening", () => {
      if (listenSettled) return;
      listenSettled = true;
      const address = server.address();
      entry.host = address && typeof address === "object" ? address.address : host;
      entry.port = address && typeof address === "object" ? address.port : port;
      entry.url = `http://${bracketHost(entry.host)}:${entry.port}`;
      this._listeners.set(id, entry);
      this._log(`LISTEN http ${id} ${bracketHost(entry.host)}:${entry.port} [${entry.label}]`);
      this._emit({ kind: "listen", action: "start", listenerKind: "http", id, host: entry.host, port: entry.port, url: entry.url, label: entry.label, at: this._time() });
      resolveListen();
    });
    server.on("error", (cause) => {
      if (!listenSettled) {
        listenSettled = true;
        const err = contextualize(cause, `HTTP listener ${id} failed`);
        err.code = err.code || "ERR_HTTP_LISTEN";
        this._fail("http-listen", err, { listenerId: id, host, port, label });
        rejectListen(err);
      } else {
        const err = contextualize(cause, `HTTP listener ${id} error`);
        this._fail("http-server", err, { listenerId: id, host: entry.host, port: entry.port, label: entry.label });
      }
    });
    server.on("connection", (socket) => {
      this.stats.connectionsOpened += 1;
      entry.sockets.add(socket);
      socket.once("close", () => entry.sockets.delete(socket));
      socket.on("error", (cause) => {
        const err = contextualize(cause, `HTTP socket on listener ${id} error`);
        this._fail("http-socket", err, { listenerId: id });
      });
    });
    server.on("clientError", (cause, socket) => {
      const err = contextualize(cause, `HTTP client error on listener ${id}`);
      this._fail("http-client-error", err, { listenerId: id });
      try {
        if (socket && socket.writable && !socket.destroyed) {
          socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: 11\r\n\r\nBad Request");
        } else if (socket) {
          socket.destroy();
        }
      } catch { try { socket?.destroy(); } catch { /* already closed */ } }
    });
    server.on("request", (req, res) => {
      this._handleHttpRequest(entry, handler, req, res).catch((cause) => {
        const err = contextualize(cause, `HTTP request pipeline on ${id} failed`);
        this._fail("http-internal", err, { listenerId: id });
        try {
          if (!res.headersSent && !res.writableEnded) {
            res.statusCode = 500;
            res.setHeader("content-type", "application/json; charset=utf-8");
            res.end("{\"ok\":false,\"error\":\"Internal Server Error\"}");
          } else if (!res.writableEnded) {
            res.destroy();
          }
        } catch { try { res.destroy(); } catch { /* already closed */ } }
      });
    });

    entry.close = () => {
      if (entry.closePromise) return entry.closePromise;
      entry.closing = true;
      entry.closePromise = new Promise((resolve) => {
        let finished = false;
        const finish = () => {
          if (finished) return;
          finished = true;
          this._listeners.delete(id);
          this._log(`CLOSE http ${id} ${bracketHost(entry.host)}:${entry.port}`);
          resolve();
        };
        if (!server.listening) { finish(); return; }
        try {
          server.close((err) => {
            if (err) {
              const closeErr = contextualize(err, `HTTP listener ${id} close failed`);
              this._fail("http-close", closeErr, { listenerId: id, host: entry.host, port: entry.port });
            }
            finish();
          });
          if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();
        } catch (cause) {
          const err = contextualize(cause, `HTTP listener ${id} close failed`);
          this._fail("http-close", err, { listenerId: id, host: entry.host, port: entry.port });
          finish();
        }
      });
      return entry.closePromise;
    };

    try {
      server.listen({ host: unbracketHost(host), port });
    } catch (cause) {
      if (!listenSettled) {
        listenSettled = true;
        const err = contextualize(cause, `HTTP listener ${id} failed`);
        err.code = err.code || "ERR_HTTP_LISTEN";
        this._fail("http-listen", err, { listenerId: id, host, port, label });
        rejectListen(err);
      }
    }
    await listenPromise;
    return { id, host: entry.host, port: entry.port, url: entry.url, close: entry.close };
  }

  async _handleHttpRequest(entry, handler, nodeReq, nodeRes) {
    const method = String(nodeReq.method || "GET").toUpperCase();
    const rawUrl = nodeReq.url || "/";
    const target = parseRequestTarget(rawUrl, entry.url);
    let requestUrl;
    try { requestUrl = new URL(rawUrl, entry.url).href; }
    catch { requestUrl = `${entry.url}${rawUrl.startsWith("/") ? "" : "/"}${rawUrl}`; }
    const rec = this._newRequestRecord({ method, url: requestUrl, direction: "inbound" });
    entry.requests += 1;
    nodeReq.on("error", () => { /* read errors are handled by readRequestBody */ });
    nodeRes.on("error", () => { /* close/abort is handled below; avoids unhandled error */ });

    let responseBytes = 0;
    let handlerError = null;
    let recordFinalized = false;
    let resolveFinalized;
    const finalized = new Promise((resolve) => { resolveFinalized = resolve; });
    const finalizeRecord = (state, error) => {
      if (recordFinalized) return;
      recordFinalized = true;
      this.stats.bytesSent += responseBytes;
      const status = Number(nodeRes.statusCode) || 200;
      const patch = { status, bytes: responseBytes, state };
      if (error !== undefined && error !== null) patch.error = String(error);
      this._finishRequest(rec, patch);
      const elapsedMs = rec.elapsedMs;
      const event = {
        kind: "http", direction: "inbound", requestId: rec.id, listenerId: entry.id, method, url: requestUrl,
        status, ok: status >= 200 && status < 300 && state === "complete", elapsedMs, bytes: responseBytes, at: this._time(),
      };
      if (patch.error !== undefined) event.error = patch.error;
      this._emit(event);
      if (state === "complete") this._log(`HTTP ${method} ${displayUrl(requestUrl)} <- ${status} ${elapsedMs}ms ${responseBytes}B`);
      resolveFinalized();
    };
    nodeRes.once("finish", () => {
      finalizeRecord(handlerError !== null ? "error" : "complete", handlerError ?? undefined);
    });
    nodeRes.once("close", () => {
      if (!recordFinalized) {
        if (!nodeRes.writableFinished) {
          let errMsg = handlerError;
          if (errMsg === null) {
            const err = new Error("client disconnected before response finished");
            err.code = "ECONNRESET";
            errMsg = this._fail("http-abort", err, { requestId: rec.id, listenerId: entry.id });
            handlerError = errMsg;
          }
          finalizeRecord("error", errMsg);
        } else {
          finalizeRecord(handlerError !== null ? "error" : "complete", handlerError ?? undefined);
        }
      }
      resolveFinalized();
    });

    const originalWrite = nodeRes.write;
    const originalEnd = nodeRes.end;
    nodeRes.write = function (...args) {
      if (args.length > 0 && typeof args[0] !== "function") responseBytes += chunkByteLength(args[0], args[1]);
      return originalWrite.apply(this, args);
    };
    nodeRes.end = function (...args) {
      if (args.length > 0 && typeof args[0] !== "function") responseBytes += chunkByteLength(args[0], args[1]);
      return originalEnd.apply(this, args);
    };

    const failHandler = (cause) => {
      let err = cause instanceof Error ? cause : new Error(String(cause));
      if (!err.code) err.code = "ERR_HTTP_HANDLER";
      err = contextualize(err, "HTTP handler failed");
      if (recordFinalized) {
        this._fail("http-handler", err, { requestId: rec.id, listenerId: entry.id });
        return;
      }
      handlerError = this._fail("http-handler", err, { requestId: rec.id, listenerId: entry.id });
      if (!nodeRes.headersSent && !nodeRes.destroyed) {
        try { this._sendHttpResponse(nodeReq, nodeRes, problem(500, handlerError)); }
        catch (sendErr) {
          let sendFailure = sendErr instanceof Error ? sendErr : new Error(String(sendErr));
          sendFailure = contextualize(sendFailure, "HTTP 500 response failed");
          this._fail("http-handler", sendFailure, { requestId: rec.id, listenerId: entry.id });
          try { nodeRes.destroy(); } catch { /* already closed */ }
        }
      } else if (!nodeRes.writableEnded && !nodeRes.destroyed) {
        try { nodeRes.destroy(); } catch { /* already closed */ }
      }
    };

    let body;
    try {
      body = await readRequestBody(nodeReq, entry.maxBodyBytes);
    } catch (cause) {
      if (recordFinalized) return;
      let err = cause instanceof Error ? cause : new Error(String(cause));
      if (!err.code) err.code = "ERR_REQUEST_BODY";
      err = contextualize(err, "request body read failed");
      const msg = this._fail("http-body", err, { requestId: rec.id, listenerId: entry.id });
      handlerError = msg;
      if (err.code === "ERR_REQUEST_TOO_LARGE" && !nodeRes.headersSent && !nodeRes.destroyed) {
        try {
          nodeRes.setHeader("connection", "close");
          nodeReq.resume();
          this._sendHttpResponse(nodeReq, nodeRes, problem(413, "Payload Too Large"));
        } catch (sendErr) {
          this._fail("http-body", sendErr instanceof Error ? sendErr : new Error(String(sendErr)), { requestId: rec.id, listenerId: entry.id });
          try { nodeRes.destroy(); } catch { /* already closed */ }
        }
      } else {
        try { nodeRes.destroy(); } catch { /* already closed */ }
        finalizeRecord("error", msg);
      }
      await finalized;
      return;
    }
    if (recordFinalized) { await finalized; return; }
    this.stats.bytesReceived += body.length;

    const reqObj = {
      method,
      url: rawUrl,
      path: target.path,
      query: target.query,
      headers: cloneHeaders(nodeReq.headers),
      body,
      remoteAddress: nodeReq.socket?.remoteAddress || "",
    };
    try {
      const returned = await handler(reqObj, nodeRes);
      if (!recordFinalized && !nodeRes.destroyed && !nodeRes.writableEnded) {
        if (returned !== undefined && returned !== null) {
          if (!nodeRes.headersSent) {
            try { this._sendHttpResponse(nodeReq, nodeRes, returned); }
            catch (cause) { failHandler(cause); }
          } else {
            // The handler already started a manual response and then returned a value;
            // finish that response rather than attempting a second set of headers.
            try { nodeRes.end(); } catch (cause) { failHandler(cause); }
          }
        }
        // Otherwise this is the res.end style. A callback/timer/stream may still
        // call res.end later, so wait for finish/close via await finalized below.
      }
    } catch (cause) {
      failHandler(cause);
    }
    await finalized;
  }

  _sendHttpResponse(nodeReq, nodeRes, value) {
    const response = normalizeResponse(value);
    if (!response) return false;
    const body = bodyToBuffer(response.body);
    nodeRes.statusCode = response.status;
    for (const [name, val] of Object.entries(response.headers)) {
      if (val !== undefined) nodeRes.setHeader(name, val);
    }
    if (!nodeRes.hasHeader("content-type") && body.length > 0) {
      nodeRes.setHeader("content-type", typeof response.body === "string" ? "text/plain; charset=utf-8" : "application/octet-stream");
    }
    if (!nodeRes.hasHeader("content-length") && !nodeRes.hasHeader("transfer-encoding")) {
      nodeRes.setHeader("content-length", String(body.length));
    }
    const noBody = nodeReq.method === "HEAD" || response.status === 204 || response.status === 304 || (response.status >= 100 && response.status < 200);
    nodeRes.end(noBody ? undefined : body);
    return true;
  }

  /** JSON-safe view of counters, listeners, the last 50 HTTP records and recent events. */
  snapshot() {
    return {
      stats: { ...this.stats },
      listeners: Array.from(this._listeners.values()).map((entry) => ({
        id: entry.id,
        kind: entry.kind,
        host: entry.host,
        port: entry.port,
        label: entry.label,
        startedAt: entry.startedAt,
        requests: entry.requests,
      })),
      requests: this._requests.map((rec) => this._snapshotRecord(rec)),
      recent: this._recent.slice(),
    };
  }

  /** Close every HTTP/TCP listener. Idempotent and safe to call concurrently. */
  async closeAll() {
    const seen = new Set();
    while (true) {
      const pending = Array.from(this._listeners.values()).filter((entry) => !seen.has(entry));
      if (pending.length === 0) break;
      for (const entry of pending) seen.add(entry);
      const results = await Promise.allSettled(pending.map((entry) => entry.close()));
      const failed = results.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    }
  }
}
