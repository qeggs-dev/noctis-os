/**
 * Pure HTTP helpers shared by the NOCTIS network subsystem and user handlers.
 * Nothing in this module performs I/O.
 */

/** Common file extensions to response MIME types. */
export const MIME_TYPES = Object.freeze({
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  cjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  wasm: "application/wasm",
  pdf: "application/pdf",
  zip: "application/zip",
  gz: "application/gzip",
  tar: "application/x-tar",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  bin: "application/octet-stream",
});

/**
 * Look up the MIME type for a file path (query strings and fragments ignored).
 * Unknown extensions and extensionless paths use the supplied fallback.
 */
export function mimeFor(filePath, fallback = "application/octet-stream") {
  if (typeof filePath !== "string" || filePath.length === 0) return fallback;
  let clean = filePath.split(/[?#]/, 1)[0];
  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  clean = clean.slice(slash + 1).toLowerCase();
  const dot = clean.lastIndexOf(".");
  if (dot < 0 || dot === clean.length - 1) return fallback;
  return MIME_TYPES[clean.slice(dot + 1)] || fallback;
}

/**
 * Parse a query string into a plain object. Repeated keys become arrays.
 * Values are decoded with URLSearchParams semantics (plus signs are spaces).
 * Keys such as __proto__ are stored as own data properties, never assigned.
 */
export function parseQuery(input = "") {
  const out = {};
  let text;
  if (input instanceof URLSearchParams) {
    text = input.toString();
  } else {
    text = input == null ? "" : String(input);
  }
  if (!(input instanceof URLSearchParams)) {
    const question = text.indexOf("?");
    if (question >= 0) text = text.slice(question + 1);
    const hash = text.indexOf("#");
    if (hash >= 0) text = text.slice(0, hash);
    if (text.startsWith("?")) text = text.slice(1);
  }
  for (const [key, value] of new URLSearchParams(text)) {
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      const current = out[key];
      const next = Array.isArray(current) ? current.concat(value) : [current, value];
      Object.defineProperty(out, key, { value: next, enumerable: true, writable: true, configurable: true });
    } else {
      Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
    }
  }
  return out;
}

/**
 * Split an HTTP request target into path, decoded query object and raw query string.
 * Absolute-form request targets are supported through the base URL.
 */
export function parseRequestTarget(target = "/", base = "http://noctis.local") {
  const raw = String(target ?? "/");
  if (raw === "*") return { path: "*", query: {}, queryString: "" };
  let parsed;
  try {
    parsed = new URL(raw, base);
  } catch {
    parsed = new URL("/", base);
  }
  const search = parsed.search || "";
  const queryString = search.startsWith("?") ? search.slice(1) : search;
  return { path: parsed.pathname || "/", query: parseQuery(parsed.searchParams), queryString };
}

function addDefaultHeader(headers, name, value) {
  const out = {};
  if (headers) {
    for (const [key, entry] of Object.entries(headers)) out[key] = entry;
  }
  const lower = name.toLowerCase();
  if (!Object.keys(out).some((key) => key.toLowerCase() === lower)) out[name] = value;
  return out;
}

function responseOptions(options) {
  if (options == null) return { status: 200, headers: {} };
  if (typeof options !== "object" || Array.isArray(options)) {
    throw new TypeError("response options must be an object");
  }
  return { status: options.status ?? 200, headers: options.headers ?? {} };
}

/** Build a JSON response object for a return-style listenHttp handler. */
export function json(data, options = {}) {
  const { status, headers } = responseOptions(options);
  let serialized;
  try {
    serialized = JSON.stringify(data === undefined ? null : data);
  } catch (err) {
    throw err;
  }
  if (serialized === undefined) serialized = "null";
  return {
    status,
    headers: addDefaultHeader(headers, "content-type", "application/json; charset=utf-8"),
    body: serialized,
  };
}

/** Build a text/plain response object. */
export function text(body = "", options = {}) {
  const { status, headers } = responseOptions(options);
  return {
    status,
    headers: addDefaultHeader(headers, "content-type", "text/plain; charset=utf-8"),
    body,
  };
}

/** Build a text/html response object. */
export function html(body = "", options = {}) {
  const { status, headers } = responseOptions(options);
  return {
    status,
    headers: addDefaultHeader(headers, "content-type", "text/html; charset=utf-8"),
    body,
  };
}

/** Build a redirect response object (302 by default). */
export function redirect(location, status = 302, headers = {}) {
  if (typeof location !== "string" || location.length === 0) {
    throw new TypeError("redirect location must be a non-empty string");
  }
  return { status, headers: { ...headers, location }, body: "" };
}

/** Build a JSON error response `{ ok: false, error }`. */
export function problem(status, message, headers = {}) {
  return json({ ok: false, error: String(message ?? "Error") }, { status, headers });
}

/** Convenience aliases used by handlers and examples. */
export const jsonResponse = json;
export const textResponse = text;
export const htmlResponse = html;

/**
 * Validate and normalize a return-style handler result.
 * Returns null for undefined/null (the res.end style), accepts a bare string or
 * Buffer as a 200 body, or an object shaped { status, headers, body }.
 */
export function normalizeResponse(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return { status: 200, headers: {}, body: value };
  }
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("HTTP handler must return a response object, string, Buffer, or end res directly");
  }
  const status = value.status ?? 200;
  if (!Number.isInteger(status) || status < 100 || status > 999) {
    throw new RangeError("HTTP response status must be an integer between 100 and 999");
  }
  const headers = value.headers ?? {};
  if (typeof headers !== "object" || Array.isArray(headers)) {
    throw new TypeError("HTTP response headers must be an object");
  }
  const body = value.body ?? "";
  if (typeof body !== "string" && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
    throw new TypeError("HTTP response body must be a string, Buffer, or Uint8Array");
  }
  return { status, headers, body };
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compilePattern(pattern) {
  if (typeof pattern !== "string" || !pattern.startsWith("/")) {
    throw new TypeError("route path must be a string starting with /");
  }
  const normalized = pattern.length > 1 ? pattern.replace(/\/+$/, "") || "/" : pattern;
  if (normalized === "/") return { regex: /^\/$/, keys: [] };
  const keys = [];
  let source = "^";
  for (const segment of normalized.split("/").slice(1)) {
    if (segment === "*") {
      keys.push("wildcard");
      source += "/(.*)";
    } else if (segment.startsWith(":") && segment.length > 1) {
      keys.push(segment.slice(1));
      source += "/([^/]+)";
    } else {
      source += "/" + escapeRegExp(segment);
    }
  }
  source += "/?$";
  return { regex: new RegExp(source), keys };
}

function pathOf(target) {
  const value = String(target ?? "/");
  const question = value.indexOf("?");
  return question >= 0 ? value.slice(0, question) || "/" : value || "/";
}

function decodeParam(value) {
  try { return decodeURIComponent(value); } catch { return value; }
}

/**
 * Small dependency-free method + path router.
 * Patterns support exact segments, :name parameters and a trailing * wildcard.
 * Handlers receive (req, res, params) and may return a response or use res.end.
 */
export class Router {
  constructor() {
    this._routes = [];
  }

  add(method, pattern, handler) {
    if (typeof handler !== "function") throw new TypeError("route handler must be a function");
    const upper = String(method || "GET").toUpperCase();
    const compiled = compilePattern(pattern);
    this._routes.push({
      method: upper === "ALL" || upper === "*" ? "*" : upper,
      pattern,
      regex: compiled.regex,
      keys: compiled.keys,
      handler,
    });
    return this;
  }

  get(pattern, handler) { return this.add("GET", pattern, handler); }
  post(pattern, handler) { return this.add("POST", pattern, handler); }
  put(pattern, handler) { return this.add("PUT", pattern, handler); }
  patch(pattern, handler) { return this.add("PATCH", pattern, handler); }
  delete(pattern, handler) { return this.add("DELETE", pattern, handler); }
  head(pattern, handler) { return this.add("HEAD", pattern, handler); }
  options(pattern, handler) { return this.add("OPTIONS", pattern, handler); }
  all(pattern, handler) { return this.add("ALL", pattern, handler); }

  route(method, target) {
    const upper = String(method || "GET").toUpperCase();
    const path = pathOf(target);
    let headFallback = null;
    for (const entry of this._routes) {
      const match = entry.regex.exec(path);
      if (!match) continue;
      const params = {};
      for (let i = 0; i < entry.keys.length; i += 1) {
        const value = match[i + 1] ?? "";
        Object.defineProperty(params, entry.keys[i], {
          value: decodeParam(value), enumerable: true, writable: true, configurable: true,
        });
      }
      const found = { handler: entry.handler, params, method: entry.method, pattern: entry.pattern };
      if (entry.method === upper || entry.method === "*") return found;
      if (upper === "HEAD" && entry.method === "GET" && !headFallback) headFallback = found;
    }
    return headFallback;
  }

  allowedMethods(target) {
    const path = pathOf(target);
    const allowed = [];
    for (const entry of this._routes) {
      if (!entry.regex.test(path)) continue;
      if (entry.method === "*") {
        for (const m of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
          if (!allowed.includes(m)) allowed.push(m);
        }
      } else if (!allowed.includes(entry.method)) {
        allowed.push(entry.method);
      }
      if (entry.method === "GET" && !allowed.includes("HEAD")) allowed.push("HEAD");
    }
    return allowed;
  }

  async handle(req, res) {
    const method = String(req?.method || "GET").toUpperCase();
    const target = req?.path ?? req?.url ?? "/";
    const found = this.route(method, target);
    if (found) return found.handler.call(this, req, res, found.params);
    const allowed = this.allowedMethods(target);
    if (allowed.length > 0) {
      return problem(405, "Method Not Allowed", { allow: allowed.join(", ") });
    }
    return problem(404, "Not Found");
  }
}

