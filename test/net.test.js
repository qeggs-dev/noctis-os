import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import netNative from "node:net";
import zlib from "node:zlib";
import { NetworkSubsystem } from "../src/kernel/net.js";
import { json, text, html, redirect, problem } from "../src/kernel/http.js";

function makeNet(t) {
  const ns = new NetworkSubsystem();
  t.after(async () => { await ns.closeAll(); });
  return ns;
}

async function startRawHttp(t, handler) {
  const server = http.createServer(handler);
  server.on("error", () => { /* keep late server errors from becoming uncaught */ });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  t.after(async () => {
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
  });
  const port = server.address().port;
  return { base: `http://127.0.0.1:${port}`, port, server };
}

async function unusedPort() {
  const probe = netNative.createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

test("initial snapshot is empty, JSON-safe and independent from later snapshots", (t) => {
  const ns = makeNet(t);
  const snap = ns.snapshot();
  assert.deepEqual(snap, {
    stats: { requests: 0, errors: 0, dnsLookups: 0, connectionsOpened: 0, bytesSent: 0, bytesReceived: 0, activeRequests: 0 },
    listeners: [], requests: [], recent: [],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap);
  snap.stats.requests = 99;
  snap.recent.push("mutated");
  const fresh = ns.snapshot();
  assert.equal(fresh.stats.requests, 0);
  assert.deepEqual(fresh.recent, []);
  assert.throws(() => ns.onEvent("nope"), /function/);
});

test("dnsLookup returns addresses, emits a dns event, and isolates throwing subscribers", async (t) => {
  const ns = makeNet(t);
  const events = [];
  const off = ns.onEvent((event) => events.push(event));
  const result = await ns.dnsLookup("localhost");
  assert.equal(result.host, "localhost");
  assert.ok(Array.isArray(result.addresses) && result.addresses.length >= 1);
  assert.ok(result.addresses.every((entry) => entry.family === 4 || entry.family === 6));
  assert.ok(result.addresses.some((entry) => entry.address === "127.0.0.1" || entry.address === "::1"));
  assert.ok(Number.isInteger(result.elapsedMs) && result.elapsedMs >= 0);
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, "dns");
  assert.equal(events[0].host, "localhost");
  assert.deepEqual(events[0].addresses, result.addresses);
  assert.equal(ns.snapshot().stats.dnsLookups, 1);
  assert.ok(ns.snapshot().recent.some((line) => line.startsWith("DNS localhost")));
  off();
  ns.onEvent(() => { throw new Error("subscriber exploded"); });
  const literal = await ns.dnsLookup("127.0.0.1");
  assert.equal(literal.addresses[0].address, "127.0.0.1");
  assert.equal(literal.addresses[0].family, 4);
  assert.equal(events.length, 1);
  assert.equal(ns.snapshot().stats.dnsLookups, 2);
});

test("dnsLookup rejects an empty host, counts the error, and records an error event", async (t) => {
  const ns = makeNet(t);
  const events = [];
  ns.onEvent((event) => events.push(event));
  await assert.rejects(ns.dnsLookup("  "), (err) => err.code === "ERR_INVALID_HOST" && /DNS lookup failed/.test(err.message));
  const snap = ns.snapshot();
  assert.equal(snap.stats.errors, 1);
  assert.equal(snap.stats.dnsLookups, 0);
  assert.ok(snap.recent.some((line) => line.startsWith("ERROR dns")));
  assert.ok(events.some((event) => event.kind === "error" && event.scope === "dns"));
});

test("return-style HTTP server and client capture request shape, default headers and snapshot", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  const seen = [];
  const srv = await ns.listenHttp((req) => {
    seen.push(req);
    return { status: 201, headers: { "content-type": "text/plain; charset=utf-8", "x-server": "noctis" }, body: "hello night" };
  }, { label: "greeter" });
  assert.match(srv.id, /^http-\d+$/);
  assert.equal(srv.host, "127.0.0.1");
  assert.ok(Number.isInteger(srv.port) && srv.port > 0);
  assert.equal(srv.url, `http://127.0.0.1:${srv.port}`);
  assert.equal(typeof srv.close, "function");

  const requestedUrl = `${srv.url}/greet?name=noctis&tag=a&tag=b`;
  const res = await ns.httpRequest(requestedUrl, { headers: { "x-client": "night-client" } });
  assert.equal(res.ok, true);
  assert.equal(res.status, 201);
  assert.equal(res.statusText, "Created");
  assert.equal(res.url, requestedUrl);
  assert.deepEqual(res.redirects, []);
  assert.ok(Buffer.isBuffer(res.body));
  assert.equal(res.body.toString(), "hello night");
  assert.equal(res.bodyText, "hello night");
  assert.equal(res.bytes, 11);
  assert.ok(res.elapsedMs >= 0);
  assert.equal(res.headers["content-type"], "text/plain; charset=utf-8");
  assert.equal(res.headers["x-server"], "noctis");
  assert.equal(res.headers["content-length"], "11");
  assert.equal(seen.length, 1);
  const req = seen[0];
  assert.deepEqual(Object.keys(req).sort(), ["body", "headers", "method", "path", "query", "remoteAddress", "url"]);
  assert.equal(req.method, "GET");
  assert.equal(req.url, "/greet?name=noctis&tag=a&tag=b");
  assert.equal(req.path, "/greet");
  assert.deepEqual(req.query, { name: "noctis", tag: ["a", "b"] });
  assert.ok(Buffer.isBuffer(req.body) && req.body.length === 0);
  assert.equal(req.headers["x-client"], "night-client");
  assert.equal(req.headers["user-agent"], "NOCTIS/0.1");
  assert.match(req.headers["accept-encoding"], /gzip/);
  assert.match(req.remoteAddress, /127\.0\.0\.1|::ffff:127\.0\.0\.1/);

  const res2 = await ns.httpRequest(`${srv.url}/second`, { headers: { "User-Agent": "custom-agent/1" } });
  assert.equal(res2.status, 201);
  assert.equal(seen[1].headers["user-agent"], "custom-agent/1");
  const snap = ns.snapshot();
  assert.equal(snap.stats.requests, 4);
  assert.equal(snap.stats.errors, 0);
  assert.equal(snap.stats.connectionsOpened, 4);
  assert.equal(snap.stats.activeRequests, 0);
  assert.equal(snap.stats.bytesSent, 22);
  assert.equal(snap.stats.bytesReceived, 22);
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap);
  assert.equal(snap.listeners.length, 1);
  assert.deepEqual(Object.keys(snap.listeners[0]).sort(), ["host", "id", "kind", "label", "port", "requests", "startedAt"]);
  assert.equal(snap.listeners[0].id, srv.id);
  assert.equal(snap.listeners[0].kind, "http");
  assert.equal(snap.listeners[0].label, "greeter");
  assert.equal(snap.listeners[0].requests, 2);
  assert.equal(snap.requests.length, 4);
  const outgoing = snap.requests.filter((entry) => entry.direction === "outbound");
  const incoming = snap.requests.filter((entry) => entry.direction === "inbound");
  assert.equal(outgoing.length, 2);
  assert.equal(incoming.length, 2);
  for (const entry of outgoing) {
    assert.equal(entry.state, "complete");
    assert.equal(entry.status, 201);
    assert.equal(entry.bytes, 11);
    assert.ok(entry.elapsedMs >= 0);
    assert.equal(entry.error, undefined);
  }
  assert.equal(outgoing[0].url, requestedUrl);
  assert.equal(outgoing[0].method, "GET");
  assert.equal(typeof outgoing[0].id, "string");
  assert.equal(typeof outgoing[0].at, "number");
  assert.equal(incoming[0].status, 201);
  assert.ok(snap.recent.some((line) => line.startsWith("LISTEN http")));
  assert.ok(snap.recent.some((line) => line.includes("-> 201")));
});

test("POST sends string and Buffer bodies with an automatic Content-Length and server request bodies are Buffers", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  const srv = await ns.listenHttp((req) => {
    const info = {
      method: req.method, path: req.path, query: req.query,
      text: req.body.toString("utf8"), bytes: req.body.length, isBuffer: Buffer.isBuffer(req.body),
      contentType: req.headers["content-type"] || "", contentLength: req.headers["content-length"] || "",
    };
    return { headers: { "content-type": "application/json; charset=utf-8" }, body: JSON.stringify(info) };
  });
  const textRes = await ns.httpRequest(`${srv.url}/echo?mode=text`, {
    method: "post", body: "夜序", headers: { "content-type": "text/plain; charset=utf-8" },
  });
  assert.equal(textRes.ok, true);
  const info = JSON.parse(textRes.bodyText);
  assert.equal(info.method, "POST");
  assert.equal(info.path, "/echo");
  assert.deepEqual(info.query, { mode: "text" });
  assert.equal(info.text, "夜序");
  assert.equal(info.bytes, 6);
  assert.equal(info.isBuffer, true);
  assert.equal(info.contentType, "text/plain; charset=utf-8");
  assert.equal(info.contentLength, "6");
  const raw = Buffer.from([0, 1, 2, 255]);
  const bufferRes = await ns.httpRequest(`${srv.url}/binary`, { method: "PUT", body: raw, headers: { "content-type": "application/octet-stream" } });
  const binInfo = JSON.parse(bufferRes.bodyText);
  assert.equal(binInfo.method, "PUT");
  assert.equal(binInfo.bytes, 4);
  assert.equal(binInfo.contentLength, "4");
  const snap = ns.snapshot();
  assert.equal(snap.stats.bytesSent, snap.stats.bytesReceived);
  assert.ok(snap.stats.bytesSent > 20);
  assert.equal(snap.stats.activeRequests, 0);
});

test("HEAD suppresses the body but reports Content-Length, and bare-string responses get a text type", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  const methods = [];
  const srv = await ns.listenHttp((req) => {
    methods.push(req.method);
    if (req.path === "/bare") return "bare-body";
    return { status: 200, headers: { "content-type": "text/plain" }, body: "hello" };
  });
  const get = await ns.httpRequest(`${srv.url}/page`);
  assert.equal(get.bodyText, "hello");
  assert.equal(get.bytes, 5);
  assert.equal(get.headers["content-length"], "5");
  const head = await ns.httpRequest(`${srv.url}/page`, { method: "HEAD" });
  assert.equal(head.ok, true);
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.bodyText, "");
  assert.equal(head.bytes, 0);
  assert.equal(head.headers["content-length"], "5");
  assert.deepEqual(methods, ["GET", "HEAD"]);
  const bare = await ns.httpRequest(`${srv.url}/bare`);
  assert.equal(bare.status, 200);
  assert.equal(bare.bodyText, "bare-body");
  assert.equal(bare.headers["content-type"], "text/plain; charset=utf-8");
  assert.equal(bare.headers["content-length"], "9");
  assert.equal(ns.snapshot().stats.errors, 0);
});

test("404 responses resolve with ok:false and do not increment transport errors", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  const srv = await ns.listenHttp((req) => {
    if (req.path === "/here") return text("yes");
    return problem(404, "not here");
  });
  const res = await ns.httpRequest(`${srv.url}/missing`);
  assert.equal(res.ok, false);
  assert.equal(res.status, 404);
  assert.equal(res.statusText, "Not Found");
  assert.deepEqual(JSON.parse(res.bodyText), { ok: false, error: "not here" });
  assert.match(res.headers["content-type"], /^application\/json/);
  const snap = ns.snapshot();
  assert.equal(snap.stats.errors, 0);
  assert.equal(snap.stats.activeRequests, 0);
  const outbound = snap.requests.find((entry) => entry.direction === "outbound");
  assert.equal(outbound.status, 404);
  assert.equal(outbound.state, "complete");
  assert.equal(outbound.error, undefined);
  const incoming = snap.requests.find((entry) => entry.direction === "inbound");
  assert.equal(incoming.state, "complete");
  assert.equal(incoming.status, 404);
});

// __NET_TEST_APPEND__
test("gzip, deflate, raw-deflate, brotli and stacked content encodings are decoded", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  const payload = "noctis ".repeat(80) + "夜序";
  const srv = await ns.listenHttp((req) => {
    if (req.path === "/gzip") return { headers: { "content-encoding": "gzip" }, body: zlib.gzipSync(payload) };
    if (req.path === "/deflate") return { headers: { "content-encoding": "deflate" }, body: zlib.deflateSync(payload) };
    if (req.path === "/raw-deflate") return { headers: { "content-encoding": "deflate" }, body: zlib.deflateRawSync(payload) };
    if (req.path === "/br") return { headers: { "content-encoding": "br" }, body: zlib.brotliCompressSync(payload) };
    if (req.path === "/multi") return { headers: { "content-encoding": "gzip, br" }, body: zlib.brotliCompressSync(zlib.gzipSync(payload)) };
    if (req.path === "/bad-gzip") return { headers: { "content-encoding": "gzip" }, body: Buffer.from("not gzip") };
    return text("plain");
  });
  for (const path of ["/gzip", "/deflate", "/raw-deflate", "/br", "/multi"]) {
    const res = await ns.httpRequest(`${srv.url}${path}`);
    assert.equal(res.ok, true, path);
    assert.equal(res.bodyText, payload, path);
    assert.equal(res.bytes, Buffer.byteLength(payload), path);
    assert.equal(res.body.length, res.bytes, path);
  }
  const headGzip = await ns.httpRequest(`${srv.url}/gzip`, { method: "HEAD" });
  assert.equal(headGzip.status, 200);
  assert.equal(headGzip.body.length, 0);
  assert.equal(headGzip.bytes, 0);
  assert.equal(headGzip.headers["content-encoding"], "gzip");
  assert.equal(ns.snapshot().stats.errors, 0);
  const bad = await ns.httpRequest(`${srv.url}/bad-gzip`).then(() => null, (err) => err);
  assert.ok(bad);
  const snap = ns.snapshot();
  assert.equal(snap.stats.activeRequests, 0);
  assert.ok(snap.stats.errors >= 1);
  const latest = snap.requests.filter((entry) => entry.direction === "outbound").at(-1);
  assert.equal(latest.state, "error");
  assert.ok(latest.error);
});

test("maxBytes rejects oversized plain and compressed-expanding responses and releases state", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  const srv = await ns.listenHttp((req) => {
    if (req.path === "/large") return { headers: { "content-type": "application/octet-stream" }, body: Buffer.alloc(600, 65) };
    if (req.path === "/bomb") return { headers: { "content-encoding": "gzip" }, body: zlib.gzipSync(Buffer.alloc(5000, 65)) };
    return text("small");
  });
  for (const [path, cap] of [["/large", 100], ["/bomb", 512]]) {
    const err = await ns.httpRequest(`${srv.url}${path}`, { maxBytes: cap }).then(() => null, (cause) => cause);
    assert.ok(err, path);
    assert.equal(err.code, "ERR_BODY_TOO_LARGE", path);
    assert.match(err.message, /maxBytes/, path);
    const snap = ns.snapshot();
    assert.equal(snap.stats.activeRequests, 0, path);
    const out = snap.requests.filter((entry) => entry.direction === "outbound").at(-1);
    assert.equal(out.state, "error", path);
    assert.match(out.error, /maxBytes/, path);
    assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap, path);
  }
  const after = await ns.httpRequest(`${srv.url}/small`, { maxBytes: 100 });
  assert.equal(after.bodyText, "small");
  assert.equal(ns.snapshot().stats.activeRequests, 0);
  assert.ok(ns.snapshot().stats.errors >= 2);
});

test("redirects resolve relative Location, rewrite 302/303 POST to GET, preserve 307 bodies, and enforce maxRedirects", { timeout: 15000 }, async (t) => {
  const ns = makeNet(t);
  const seen = [];
  const srv = await ns.listenHttp((req) => {
    seen.push({ path: req.path, method: req.method, body: req.body.toString(), ct: req.headers["content-type"] || "" });
    if (req.path === "/start") return redirect("/hop?x=1", 302);
    if (req.path === "/hop") return { status: 201, body: `arrived:${req.query.x}:${req.method}` };
    if (req.path === "/to-final") return redirect("/final", 303);
    if (req.path === "/to-final-302") return redirect("/final", 302);
    if (req.path === "/to-preserve") return redirect("/preserve", 307);
    if (req.path === "/final") return { body: `${req.method}:${req.body.toString()}:${req.headers["content-type"] || ""}` };
    if (req.path === "/preserve") return { body: `${req.method}:${req.body.toString()}:${req.headers["content-type"] || ""}` };
    if (req.path === "/loop") return redirect("/loop", 302);
    return text("root");
  });
  const started = await ns.httpRequest(`${srv.url}/start`);
  assert.equal(started.status, 201);
  assert.equal(started.url, `${srv.url}/hop?x=1`);
  assert.deepEqual(started.redirects, [`${srv.url}/hop?x=1`]);
  assert.equal(started.bodyText, "arrived:1:GET");
  assert.equal(seen[0].path, "/start");
  assert.equal(seen[1].method, "GET");

  const after303 = await ns.httpRequest(`${srv.url}/to-final`, { method: "POST", body: "secret", headers: { "content-type": "text/plain" } });
  assert.equal(after303.ok, true);
  assert.equal(after303.url, `${srv.url}/final`);
  assert.deepEqual(after303.redirects, [`${srv.url}/final`]);
  assert.equal(after303.bodyText, "GET::");
  const after302 = await ns.httpRequest(`${srv.url}/to-final-302`, { method: "POST", body: "drop-me", headers: { "content-type": "text/plain" } });
  assert.equal(after302.bodyText, "GET::");
  const after307 = await ns.httpRequest(`${srv.url}/to-preserve`, { method: "POST", body: "keep-me", headers: { "content-type": "text/plain" } });
  assert.equal(after307.bodyText, "POST:keep-me:text/plain");
  assert.equal(after307.redirects.length, 1);
  assert.equal(seen.find((entry) => entry.path === "/final" && entry.method === "GET").body, "");
  assert.ok(seen.some((entry) => entry.path === "/preserve" && entry.method === "POST" && entry.body === "keep-me"));

  const loopErr = await ns.httpRequest(`${srv.url}/loop`, { maxRedirects: 2 }).then(() => null, (err) => err);
  assert.ok(loopErr);
  assert.equal(loopErr.code, "ERR_TOO_MANY_REDIRECTS");
  assert.equal(loopErr.redirects.length, 2);
  assert.equal(ns.snapshot().stats.activeRequests, 0);
  const lastLoop = ns.snapshot().requests.filter((entry) => entry.direction === "outbound").at(-1);
  assert.equal(lastLoop.state, "error");
  assert.match(lastLoop.error, /too many redirects/);

  const zero = await ns.httpRequest(`${srv.url}/loop`, { maxRedirects: 0 });
  assert.equal(zero.status, 302);
  assert.equal(zero.ok, false);
  assert.deepEqual(zero.redirects, []);
  assert.equal(zero.headers.location, "/loop");
  assert.equal(ns.snapshot().requests.filter((entry) => entry.direction === "outbound").at(-1).state, "complete");
});

test("chunked responses from a native HTTP server are reassembled and Content-Length bodies are read exactly", { timeout: 10000 }, async (t) => {
  const raw = await startRawHttp(t, (req, res) => {
    if (req.url === "/chunked") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "transfer-encoding": "chunked" });
      res.write("first-");
      setTimeout(() => { res.write("second-"); res.end("third"); }, 10);
      return;
    }
    if (req.url === "/fixed") {
      res.writeHead(200, { "content-type": "text/plain", "content-length": "5" });
      res.end("fixed");
      return;
    }
    res.statusCode = 404; res.end("no");
  });
  const ns = makeNet(t);
  const chunked = await ns.httpRequest(`${raw.base}/chunked`);
  assert.equal(chunked.ok, true);
  assert.equal(chunked.bodyText, "first-second-third");
  assert.equal(chunked.bytes, 18);
  assert.equal(chunked.headers["transfer-encoding"], "chunked");
  const fixed = await ns.httpRequest(`${raw.base}/fixed`);
  assert.equal(fixed.bodyText, "fixed");
  assert.equal(fixed.bytes, 5);
  assert.equal(fixed.headers["content-length"], "5");
});

test("timeout aborts hanging headers and partial bodies with ETIMEDOUT and consistent error state", { timeout: 10000 }, async (t) => {
  const raw = await startRawHttp(t, (req, res) => {
    if (req.url === "/partial-body") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("partial");
      return;
    }
    /* /hang never responds */
  });
  const ns = makeNet(t);
  const started = performance.now();
  const first = await ns.httpRequest(`${raw.base}/hang`, { timeoutMs: 80 }).then(() => null, (err) => err);
  assert.ok(first);
  assert.equal(first.code, "ETIMEDOUT");
  assert.equal(first.timeout, true);
  assert.match(first.message, /timed out after \d+ms/);
  assert.ok(performance.now() - started < 4000);
  let snap = ns.snapshot();
  assert.equal(snap.stats.activeRequests, 0);
  assert.equal(snap.stats.errors, 1);
  let out = snap.requests.filter((entry) => entry.direction === "outbound").at(-1);
  assert.equal(out.state, "error");
  assert.match(out.error, /timed out/);
  assert.equal(out.status, undefined);

  const second = await ns.httpRequest(`${raw.base}/partial-body`, { timeoutMs: 120 }).then(() => null, (err) => err);
  assert.ok(second);
  assert.equal(second.code, "ETIMEDOUT");
  assert.equal(second.status, 200);
  assert.equal(second.partialBytes, 7);
  assert.match(second.message, /timed out after \d+ms/);
  snap = ns.snapshot();
  assert.equal(snap.stats.activeRequests, 0);
  assert.equal(snap.stats.errors, 2);
  out = snap.requests.filter((entry) => entry.direction === "outbound").at(-1);
  assert.equal(out.state, "error");
  assert.equal(out.status, 200);
  assert.equal(out.bytes, 7);
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap);
});

test("connection refused and abrupt resets reject with transport codes and leave no active request", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  const closedPort = await unusedPort();
  const refused = await ns.httpRequest(`http://127.0.0.1:${closedPort}/`).then(() => null, (err) => err);
  assert.ok(refused);
  assert.equal(refused.code, "ECONNREFUSED");
  let snap = ns.snapshot();
  assert.equal(snap.stats.activeRequests, 0);
  assert.equal(snap.stats.errors, 1);
  assert.equal(snap.requests[0].state, "error");
  assert.match(snap.requests[0].error, /ECONNREFUSED/);
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap);

  let accepted = 0;
  const resetServer = netNative.createServer((socket) => {
    accepted += 1;
    socket.on("error", () => {});
    socket.once("data", () => socket.destroy());
  });
  resetServer.on("error", () => {});
  await new Promise((resolve, reject) => {
    resetServer.once("error", reject);
    resetServer.listen(0, "127.0.0.1", () => { resetServer.off("error", reject); resolve(); });
  });
  t.after(async () => { await new Promise((resolve) => resetServer.close(() => resolve())); });
  const resetPort = resetServer.address().port;
  const reset = await ns.httpRequest(`http://127.0.0.1:${resetPort}/`).then(() => null, (err) => err);
  assert.ok(reset);
  assert.equal(reset.code, "ECONNRESET");
  assert.equal(accepted, 1);
  snap = ns.snapshot();
  assert.equal(snap.stats.activeRequests, 0);
  assert.equal(snap.stats.errors, 2);
  assert.equal(snap.requests.at(-1).state, "error");
  assert.match(snap.requests.at(-1).error, /socket hang up|ECONNRESET/);
});

test("res.end-style handlers, async errors, 500 JSON and server continuity all work", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  const events = [];
  ns.onEvent((event) => events.push(event));
  const srv = await ns.listenHttp(async (req, res) => {
    if (req.path === "/manual") {
      res.statusCode = 202;
      res.setHeader("x-mode", "manual");
      res.end("manual body");
      return;
    }
    if (req.path === "/written") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.write("part1-");
      res.end("part2");
      return;
    }
    if (req.path === "/boom") { await delay(5); throw new Error("boom"); }
    if (req.path === "/bad-return") return 42;
    return text("ok");
  });
  const manual = await ns.httpRequest(`${srv.url}/manual`);
  assert.equal(manual.status, 202);
  assert.equal(manual.statusText, "Accepted");
  assert.equal(manual.bodyText, "manual body");
  assert.equal(manual.bytes, 11);
  assert.equal(manual.headers["x-mode"], "manual");
  const written = await ns.httpRequest(`${srv.url}/written`);
  assert.equal(written.bodyText, "part1-part2");
  assert.equal(written.bytes, 11);
  let snap = ns.snapshot();
  let inbound = snap.requests.filter((entry) => entry.direction === "inbound" && entry.url.endsWith("/written")).at(-1);
  assert.equal(inbound.bytes, 11);
  assert.equal(inbound.state, "complete");

  const boom = await ns.httpRequest(`${srv.url}/boom`);
  assert.equal(boom.ok, false);
  assert.equal(boom.status, 500);
  assert.match(boom.headers["content-type"], /^application\/json/);
  const boomJson = JSON.parse(boom.bodyText);
  assert.equal(boomJson.ok, false);
  assert.match(boomJson.error, /boom/);
  snap = ns.snapshot();
  inbound = snap.requests.filter((entry) => entry.direction === "inbound" && entry.url.endsWith("/boom")).at(-1);
  assert.equal(inbound.state, "error");
  assert.equal(inbound.status, 500);
  assert.match(inbound.error, /boom/);
  assert.ok(events.some((event) => event.kind === "error" && event.scope === "http-handler"));
  assert.ok(snap.stats.errors >= 1);

  const bad = await ns.httpRequest(`${srv.url}/bad-return`);
  assert.equal(bad.status, 500);
  assert.equal(JSON.parse(bad.bodyText).ok, false);
  const after = await ns.httpRequest(`${srv.url}/after`);
  assert.equal(after.bodyText, "ok");
  assert.equal(ns.snapshot().stats.activeRequests, 0);
});

// __NET_TEST_APPEND__

test("res.end-style handlers may finish asynchronously after returning undefined", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  const srv = await ns.listenHttp((req, res) => {
    if (req.path === "/timer") {
      setTimeout(() => {
        res.statusCode = 201;
        res.setHeader("x-finished", "later");
        res.end("finished later");
      }, 25);
      return;
    }
    if (req.path === "/await") {
      (async () => {
        await delay(10);
        res.statusCode = 202;
        res.end("finished after await");
      })();
      return;
    }
    res.statusCode = 404;
    res.end("missing");
  });
  const timer = await ns.httpRequest(`${srv.url}/timer`);
  assert.equal(timer.status, 201);
  assert.equal(timer.bodyText, "finished later");
  assert.equal(timer.headers["x-finished"], "later");
  const afterAwait = await ns.httpRequest(`${srv.url}/await`);
  assert.equal(afterAwait.status, 202);
  assert.equal(afterAwait.bodyText, "finished after await");
  const missing = await ns.httpRequest(`${srv.url}/missing`);
  assert.equal(missing.status, 404);
  assert.equal(missing.bodyText, "missing");
  assert.equal(ns.snapshot().stats.activeRequests, 0);
  assert.equal(ns.snapshot().listeners[0].requests, 3);
});
test("malformed HTTP reaches clientError as 400, is counted, and the listener keeps serving", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  let calls = 0;
  const srv = await ns.listenHttp(() => { calls += 1; return text("ok"); });
  const raw = await ns.tcpExchange({ host: srv.host, port: srv.port, data: "NOT-HTTP nonsense\r\n\r\n", timeoutMs: 2000 });
  const response = raw.data.toString("ascii");
  assert.match(response, /^HTTP\/1\.1 400 Bad Request\r\n/);
  assert.match(response, /Connection: close/i);
  assert.equal(calls, 0);
  const after = await ns.httpRequest(`${srv.url}/still-alive`);
  assert.equal(after.status, 200);
  assert.equal(after.bodyText, "ok");
  const snap = ns.snapshot();
  assert.ok(snap.stats.errors >= 1);
  assert.ok(snap.recent.some((line) => line.startsWith("ERROR http-client-error")));
  assert.equal(snap.stats.activeRequests, 0);
  assert.equal(snap.listeners[0].requests, 1);
});
test("httpRequest supports AbortSignal cancellation before and during a request without leaking state", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  const pre = new AbortController();
  pre.abort(new Error("pre-cancelled"));
  const preErr = await ns.httpRequest("http://127.0.0.1:9/path", { signal: pre.signal }).then(() => null, (err) => err);
  assert.ok(preErr);
  assert.match(preErr.message, /pre-cancelled/);
  let snap = ns.snapshot();
  assert.equal(snap.stats.activeRequests, 0);
  assert.equal(snap.stats.requests, 1);
  assert.equal(snap.stats.errors, 1);
  assert.equal(snap.requests.at(-1).state, "error");
  assert.match(snap.requests.at(-1).error, /pre-cancelled/);
  const raw = await startRawHttp(t, () => {});
  const controller = new AbortController();
  const pending = ns.httpRequest(`${raw.base}/hang`, { timeoutMs: 5000, signal: controller.signal });
  await delay(30);
  controller.abort(new Error("cancelled while in flight"));
  const err = await pending.then(() => null, (cause) => cause);
  assert.ok(err);
  assert.match(err.message, /cancelled while in flight/);
  snap = ns.snapshot();
  assert.equal(snap.stats.activeRequests, 0);
  assert.equal(snap.stats.errors, 2);
  assert.equal(snap.requests.at(-1).state, "error");
  assert.match(snap.requests.at(-1).error, /cancelled while in flight/);
  const bad = await ns.httpRequest(raw.base, { signal: {} }).then(() => null, (cause) => cause);
  assert.equal(bad.code, "ERR_INVALID_SIGNAL");
  assert.equal(ns.snapshot().stats.errors, 3);
  assert.equal(ns.snapshot().stats.activeRequests, 0);
});
test("oversized inbound bodies get 413 JSON without invoking the handler, and the server stays usable", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  const calls = [];
  const srv = await ns.listenHttp((req) => {
    calls.push(req.path);
    return text(`ok:${req.body.toString()}`);
  }, { maxBodyBytes: 16 });
  const tooBig = await ns.httpRequest(`${srv.url}/upload`, { method: "POST", body: "x".repeat(100) });
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.ok, false);
  assert.deepEqual(JSON.parse(tooBig.bodyText), { ok: false, error: "Payload Too Large" });
  assert.equal(tooBig.headers.connection, "close");
  assert.equal(calls.length, 0);
  const small = await ns.httpRequest(`${srv.url}/upload`, { method: "POST", body: "1234" });
  assert.equal(small.status, 200);
  assert.equal(small.bodyText, "ok:1234");
  assert.deepEqual(calls, ["/upload"]);
  const after = await ns.httpRequest(`${srv.url}/`);
  assert.equal(after.bodyText, "ok:");
  const snap = ns.snapshot();
  assert.equal(snap.stats.activeRequests, 0);
  assert.ok(snap.stats.errors >= 1);
  const big = snap.requests.find((entry) => entry.direction === "inbound" && entry.status === 413);
  assert.ok(big);
  assert.equal(big.state, "error");
  assert.match(big.error, /exceeds 16 bytes/);
});

test("snapshot lists in-flight requests as pending and caps HTTP history at the newest 50 records", { timeout: 20000 }, async (t) => {
  const ns = makeNet(t);
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let signalEntered;
  const entered = new Promise((resolve) => { signalEntered = resolve; });
  const srv = await ns.listenHttp(async (req) => {
    if (req.path === "/wait") { signalEntered(); await gate; return text("waited"); }
    return text("ok");
  });
  const pendingRequest = ns.httpRequest(`${srv.url}/wait`);
  await entered;
  const mid = ns.snapshot();
  assert.equal(mid.stats.activeRequests, 2);
  const pending = mid.requests.filter((entry) => entry.state === "pending");
  assert.equal(pending.length, 2);
  assert.deepEqual(pending.map((entry) => entry.direction).sort(), ["inbound", "outbound"]);
  for (const entry of pending) {
    assert.equal(typeof entry.id, "string");
    assert.equal(typeof entry.at, "number");
    assert.equal(entry.status, undefined);
    assert.equal(entry.error, undefined);
    assert.equal(entry.bytes, 0);
    assert.ok(entry.elapsedMs >= 0);
  }
  assert.deepEqual(JSON.parse(JSON.stringify(mid)), mid);
  releaseGate();
  const done = await pendingRequest;
  assert.equal(done.bodyText, "waited");
  assert.equal(ns.snapshot().stats.activeRequests, 0);
  assert.ok(ns.snapshot().requests.every((entry) => entry.state === "complete"));
  assert.equal(ns.snapshot().stats.requests, 2);
  for (let i = 0; i < 30; i += 1) {
    const res = await ns.httpRequest(`${srv.url}/ok?i=${i}`);
    assert.equal(res.bodyText, "ok");
  }
  const final = ns.snapshot();
  assert.equal(final.stats.requests, 62);
  assert.equal(final.requests.length, 50);
  assert.equal(final.stats.activeRequests, 0);
  assert.equal(final.listeners[0].requests, 31);
  assert.deepEqual(JSON.parse(JSON.stringify(final)), final);
});

test("recent logs and events do not include request header values, and throwing subscribers are isolated", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  const events = [];
  ns.onEvent((event) => events.push(event));
  ns.onEvent(() => { throw new Error("subscriber bug"); });
  const srv = await ns.listenHttp(() => ({ headers: { "x-response-secret": "response-secret-value" }, body: "ok" }), { label: "private" });
  const res = await ns.httpRequest(`${srv.url}/secret?token=url-visible`, {
    headers: { authorization: "Bearer super-secret-token", "x-api-key": "another-secret", cookie: "session=very-secret" },
  });
  assert.equal(res.bodyText, "ok");
  const snap = ns.snapshot();
  const serialized = JSON.stringify(snap);
  for (const secret of ["super-secret-token", "another-secret", "very-secret", "response-secret-value"]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  for (const event of events) assert.ok(["dns", "http", "listen", "error"].includes(event.kind));
  assert.equal(JSON.stringify(events).includes("super-secret-token"), false);
  assert.ok(events.some((event) => event.kind === "listen"));
  assert.ok(events.some((event) => event.kind === "http"));
  assert.equal(snap.stats.errors, 0);
});

test("port conflicts and invalid inputs reject cleanly, count errors and keep existing listeners working", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  const events = [];
  ns.onEvent((event) => events.push(event));
  const srv = await ns.listenHttp(() => text("ready"), { label: "first" });
  const conflict = await ns.listenHttp(() => text("second"), { host: "127.0.0.1", port: srv.port }).then(() => null, (err) => err);
  assert.ok(conflict);
  assert.equal(conflict.code, "EADDRINUSE");
  assert.equal(ns.snapshot().listeners.length, 1);
  assert.equal((await ns.httpRequest(`${srv.url}/`)).bodyText, "ready");
  assert.equal(events.filter((event) => event.kind === "error" && event.scope === "http-listen").length, 1);
  assert.equal(ns.snapshot().stats.errors, 1);
  const invalidUrl = await ns.httpRequest("not a url").then(() => null, (err) => err);
  assert.equal(invalidUrl.code, "ERR_INVALID_URL");
  assert.equal(ns.snapshot().stats.errors, 2);
  const badProto = await ns.httpRequest("ftp://example.com/file").then(() => null, (err) => err);
  assert.equal(badProto.code, "ERR_INVALID_PROTOCOL");
  assert.equal(ns.snapshot().stats.errors, 3);
  const badMethod = await ns.httpRequest(srv.url, { method: "BAD METHOD" }).then(() => null, (err) => err);
  assert.equal(badMethod.code, "ERR_INVALID_METHOD");
  assert.equal(ns.snapshot().stats.errors, 4);
  const badTcp = await ns.listenTcp({ onConnection: null }).then(() => null, (err) => err);
  assert.ok(badTcp instanceof TypeError);
  assert.equal(ns.snapshot().stats.errors, 5);
  const badHandler = await ns.listenHttp(null).then(() => null, (err) => err);
  assert.ok(badHandler instanceof TypeError);
  assert.equal(ns.snapshot().stats.errors, 6);
  assert.equal(ns.snapshot().listeners.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(ns.snapshot())), ns.snapshot());
});

test("cross-origin redirects strip Authorization, Cookie and Proxy-Authorization, while same-origin hops preserve them", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  const srvB = await ns.listenHttp((req) => text(`received:${req.headers.authorization || "none"}:${req.headers.cookie || "none"}:${req.headers["x-custom"] || "none"}`), { label: "target" });
  const srvA = await ns.listenHttp((req) => {
    if (req.path === "/cross") return redirect(`${srvB.url}/check`, 302);
    if (req.path === "/same") return redirect("/check", 302);
    if (req.path === "/check") return text(`same:${req.headers.authorization || "none"}:${req.headers.cookie || "none"}`);
    return text("root");
  }, { label: "origin" });
  const cross = await ns.httpRequest(`${srvA.url}/cross`, { headers: { authorization: "Bearer alpha", cookie: "c=1", "proxy-authorization": "Basic x", "x-custom": "kept" } });
  assert.equal(cross.bodyText, "received:none:none:kept");
  const same = await ns.httpRequest(`${srvA.url}/same`, { headers: { authorization: "Bearer alpha", cookie: "c=1" } });
  assert.equal(same.bodyText, "same:Bearer alpha:c=1");
});

// __NET_TEST_APPEND__
test("listenTcp and tcpExchange echo bytes after half-close, with native sockets and listener/stats tracking", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  const connected = [];
  const srv = await ns.listenTcp({
    host: "127.0.0.1",
    port: 0,
    onConnection(socket) {
      connected.push(socket instanceof netNative.Socket);
      socket.on("error", () => {});
      const chunks = [];
      socket.on("data", (chunk) => chunks.push(chunk));
      socket.on("end", () => socket.end(Buffer.concat(chunks)));
    },
  }, "echo");
  assert.match(srv.id, /^tcp-\d+$/);
  assert.equal(srv.host, "127.0.0.1");
  assert.ok(Number.isInteger(srv.port) && srv.port > 0);
  assert.equal(srv.url, `tcp://127.0.0.1:${srv.port}`);
  assert.equal(typeof srv.close, "function");
  let snap = ns.snapshot();
  assert.equal(snap.listeners.length, 1);
  assert.deepEqual(Object.keys(snap.listeners[0]).sort(), ["host", "id", "kind", "label", "port", "requests", "startedAt"]);
  assert.equal(snap.listeners[0].kind, "tcp");
  assert.equal(snap.listeners[0].label, "echo");
  assert.equal(snap.listeners[0].requests, 0);

  const textPayload = "ping 夜序";
  const first = await ns.tcpExchange({ host: srv.host, port: srv.port, data: textPayload });
  assert.ok(Buffer.isBuffer(first.data));
  assert.equal(first.data.toString(), textPayload);
  assert.equal(first.bytes, Buffer.byteLength(textPayload));
  assert.ok(first.elapsedMs >= 0);
  assert.deepEqual(connected, [true]);
  const binaryPayload = Buffer.from([0, 1, 255, 2, 128]);
  const second = await ns.tcpExchange({ host: srv.host, port: srv.port, data: binaryPayload });
  assert.deepEqual(second.data, binaryPayload);
  assert.equal(second.bytes, binaryPayload.length);
  snap = ns.snapshot();
  assert.equal(snap.listeners[0].requests, 2);
  assert.equal(snap.stats.requests, 0);
  assert.equal(snap.stats.connectionsOpened, 4);
  assert.equal(snap.stats.bytesSent, Buffer.byteLength(textPayload) + binaryPayload.length);
  assert.equal(snap.stats.bytesReceived, snap.stats.bytesSent);
  assert.equal(snap.stats.activeRequests, 0);
  assert.ok(snap.recent.some((line) => line.startsWith("TCP 127.0.0.1:")));
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap);
  assert.deepEqual(connected, [true, true]);
});

test("tcpExchange times out/refuses cleanly, destroys its socket and counts the failure", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  const held = new Set();
  const blackhole = netNative.createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => {});
    held.add(socket);
    socket.once("close", () => held.delete(socket));
    socket.on("data", () => {});
  });
  blackhole.on("error", () => {});
  await new Promise((resolve, reject) => {
    blackhole.once("error", reject);
    blackhole.listen(0, "127.0.0.1", () => { blackhole.off("error", reject); resolve(); });
  });
  t.after(async () => {
    for (const socket of held) socket.destroy();
    await new Promise((resolve) => blackhole.close(() => resolve()));
  });
  const socketCount = () => process.getActiveResourcesInfo().filter((name) => name === "TCPSocketWrap").length;
  const socketsBefore = socketCount();
  const timedOut = await ns.tcpExchange({ host: "127.0.0.1", port: blackhole.address().port, data: "night", timeoutMs: 80 }).then(() => null, (err) => err);
  assert.ok(timedOut);
  assert.equal(timedOut.code, "ETIMEDOUT");
  assert.equal(timedOut.timeout, true);
  assert.match(timedOut.message, /TCP exchange .* timed out after 80ms/);
  await delay(30);
  // The allowHalfOpen peer keeps its accepted socket; the client-side socket must be gone.
  assert.ok(socketCount() <= socketsBefore + 1, `TCP timeout leaked a client socket: ${socketsBefore} -> ${socketCount()}`);
  let snap = ns.snapshot();
  assert.equal(snap.stats.errors, 1);
  assert.equal(snap.stats.activeRequests, 0);
  assert.equal(snap.stats.requests, 0);
  assert.equal(snap.stats.connectionsOpened, 1);
  assert.equal(snap.stats.bytesSent, 5);
  assert.equal(snap.stats.bytesReceived, 0);
  assert.ok(snap.recent.some((line) => line.startsWith("ERROR tcp-exchange")));

  const port = await unusedPort();
  const refused = await ns.tcpExchange({ host: "127.0.0.1", port, data: "x" }).then(() => null, (err) => err);
  assert.ok(refused);
  assert.equal(refused.code, "ECONNREFUSED");
  snap = ns.snapshot();
  assert.equal(snap.stats.errors, 2);
  assert.equal(snap.stats.activeRequests, 0);
});

test("listenTcp catches sync and async onConnection failures, logs errors and keeps accepting", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  let calls = 0;
  const srv = await ns.listenTcp({
    host: "127.0.0.1", port: 0,
    onConnection() {
      calls += 1;
      if (calls === 1) throw new Error("sync boom");
      return new Promise((resolve, reject) => setTimeout(() => reject(new Error("async boom")), 10));
    },
  }, "bad-handler");
  const waitForClose = () => new Promise((resolve, reject) => {
    const socket = netNative.connect({ host: srv.host, port: srv.port });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("socket was not closed")); }, 1500);
    socket.on("error", () => {});
    socket.once("close", () => { clearTimeout(timer); resolve(); });
    socket.resume();
  });
  await waitForClose();
  await waitForClose();
  await delay(30);
  const snap = ns.snapshot();
  assert.equal(calls, 2);
  assert.equal(snap.listeners[0].requests, 2);
  assert.equal(snap.stats.activeRequests, 0);
  assert.ok(snap.stats.errors >= 2);
  assert.ok(snap.recent.some((line) => line.startsWith("ERROR tcp-handler")));
  await waitForClose();
  await delay(20);
  assert.equal(calls, 3);
  assert.equal(ns.snapshot().listeners[0].requests, 3);
  assert.ok(ns.snapshot().stats.errors >= 3);
  assert.deepEqual(JSON.parse(JSON.stringify(ns.snapshot())), ns.snapshot());
});

test("closeAll is idempotent and concurrent-safe, closes HTTP/TCP listeners and tears down an idle TCP connection", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  const events = [];
  ns.onEvent((event) => events.push(event));
  const tcp = await ns.listenTcp({ host: "127.0.0.1", port: 0, onConnection(socket) { socket.on("error", () => {}); } }, "idle");
  const httpSrv = await ns.listenHttp(() => text("up"), { label: "web" });
  const client = netNative.connect({ host: tcp.host, port: tcp.port });
  let closed = false;
  client.on("error", () => {});
  client.once("close", () => { closed = true; });
  await new Promise((resolve, reject) => { client.once("connect", resolve); client.once("error", reject); });
  for (let i = 0; i < 50 && ns.snapshot().listeners.find((entry) => entry.id === tcp.id).requests < 1; i += 1) await delay(5);
  assert.equal(ns.snapshot().listeners.find((entry) => entry.id === tcp.id).requests, 1);
  assert.equal((await ns.httpRequest(`${httpSrv.url}/`)).bodyText, "up");
  const a = ns.closeAll();
  const b = ns.closeAll();
  await Promise.all([a, b]);
  if (!closed) await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("idle TCP peer was not closed")), 1000);
    client.once("close", () => { clearTimeout(timer); resolve(); });
  });
  assert.equal(closed, true);
  assert.deepEqual(ns.snapshot().listeners, []);
  await ns.closeAll();
  await tcp.close();
  await httpSrv.close();
  assert.equal(events.filter((event) => event.kind === "listen" && event.action === "start").length, 2);
  assert.equal(events.filter((event) => event.kind === "listen").length, 2);
  assert.ok(ns.snapshot().recent.some((line) => line.startsWith("CLOSE tcp")));
  assert.ok(ns.snapshot().recent.some((line) => line.startsWith("CLOSE http")));
  const refused = await ns.httpRequest(`${httpSrv.url}/`).then(() => null, (err) => err);
  assert.ok(refused);
  assert.equal(refused.code, "ECONNREFUSED");
  assert.deepEqual(ns.snapshot().listeners, []);
});

test("closing an HTTP listener waits for an in-flight handler to finish and then removes the listener", { timeout: 10000 }, async (t) => {
  const ns = makeNet(t);
  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let signalEntered;
  const entered = new Promise((resolve) => { signalEntered = resolve; });
  const srv = await ns.listenHttp(async () => { signalEntered(); await gate; return text("done"); });
  const request = ns.httpRequest(`${srv.url}/slow`);
  await entered;
  let closeResolved = false;
  const closing = srv.close().then(() => { closeResolved = true; });
  await delay(30);
  assert.equal(closeResolved, false);
  assert.equal(ns.snapshot().listeners.length, 1);
  releaseGate();
  const result = await request;
  assert.equal(result.bodyText, "done");
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("HTTP close did not resolve after in-flight response")), 3000);
    closing.then(() => { clearTimeout(timer); resolve(); }, reject);
  });
  assert.equal(closeResolved, true);
  assert.deepEqual(ns.snapshot().listeners, []);
  assert.equal(ns.snapshot().stats.activeRequests, 0);
});

// __NET_TEST_APPEND__
