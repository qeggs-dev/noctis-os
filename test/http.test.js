import test from "node:test";
import assert from "node:assert/strict";
import {
  MIME_TYPES, mimeFor, parseQuery, parseRequestTarget, json, text, html, redirect, problem,
  normalizeResponse, Router, jsonResponse, textResponse, htmlResponse,
} from "../src/kernel/http.js";

test("mimeFor resolves common extensions case-insensitively and keeps the table immutable", () => {
  assert.ok(Object.isFrozen(MIME_TYPES));
  assert.equal(mimeFor("/index.HTML"), "text/html; charset=utf-8");
  assert.equal(mimeFor("assets/theme.CSS?v=1#frag"), "text/css; charset=utf-8");
  assert.equal(mimeFor("app.mjs"), "text/javascript; charset=utf-8");
  assert.equal(mimeFor("data.json"), "application/json; charset=utf-8");
  assert.equal(mimeFor("picture.PNG"), "image/png");
  assert.equal(mimeFor("font.woff2"), "font/woff2");
  assert.equal(mimeFor("archive.unknown"), "application/octet-stream");
  assert.equal(mimeFor("Makefile"), "application/octet-stream");
  assert.equal(mimeFor("", "text/plain"), "text/plain");
  assert.equal(mimeFor("file.unknown", "custom/type"), "custom/type");
});

test("parseQuery decodes values, keeps repeated keys as arrays, and resists prototype pollution", () => {
  assert.deepEqual(parseQuery("?a=1&b=hello+world&tag=x&tag=y"), {
    a: "1", b: "hello world", tag: ["x", "y"],
  });
  assert.deepEqual(parseQuery("q=noctis%20%E5%A4%9C%E5%BA%8F"), { q: "noctis 夜序" });
  assert.deepEqual(parseQuery(""), {});
  assert.deepEqual(parseQuery("flag"), { flag: "" });
  assert.deepEqual(parseQuery("a=1#fragment"), { a: "1" });
  assert.deepEqual(parseQuery("x=1&x=2&x=3"), { x: ["1", "2", "3"] });
  assert.deepEqual(parseQuery(new URLSearchParams("m=1&m=2")), { m: ["1", "2"] });
  const polluted = parseQuery("__proto__=x&constructor=y&safe=1");
  assert.equal(Object.getPrototypeOf(polluted), Object.prototype);
  assert.equal({}.x, undefined);
  assert.equal(Object.hasOwn(polluted, "__proto__"), true);
  assert.equal(polluted.__proto__, "x");
  assert.equal(polluted.constructor, "y");
  assert.equal(polluted.safe, "1");
});

test("parseRequestTarget splits path, decoded query and raw query string including absolute targets", () => {
  const target = parseRequestTarget("/hello/noctis?q=a+b&tag=1&tag=2");
  assert.equal(target.path, "/hello/noctis");
  assert.deepEqual(target.query, { q: "a b", tag: ["1", "2"] });
  assert.equal(target.queryString, "q=a+b&tag=1&tag=2");
  assert.deepEqual(parseRequestTarget("*"), { path: "*", query: {}, queryString: "" });
  const absolute = parseRequestTarget("http://other.test/abs?z=9", "http://base.test");
  assert.equal(absolute.path, "/abs");
  assert.deepEqual(absolute.query, { z: "9" });
  assert.equal(parseRequestTarget("relative?ok=1", "http://base.test/dir/").path, "/dir/relative");
  assert.equal(parseRequestTarget(undefined).path, "/");
});

test("json/text/html/redirect/problem builders produce return-style responses", () => {
  const j = json({ ok: true, value: "夜" }, { status: 201, headers: { "x-test": "1" } });
  assert.equal(j.status, 201);
  assert.equal(j.headers["content-type"], "application/json; charset=utf-8");
  assert.equal(j.headers["x-test"], "1");
  assert.deepEqual(JSON.parse(j.body), { ok: true, value: "夜" });
  assert.equal(json(undefined).body, "null");
  const custom = json({ a: 1 }, { headers: { "Content-Type": "application/vnd.test+json" } });
  assert.equal(custom.headers["Content-Type"], "application/vnd.test+json");
  assert.equal(custom.headers["content-type"], undefined);
  assert.equal(jsonResponse, json);
  assert.equal(textResponse, text);
  assert.equal(htmlResponse, html);
  const t = text("plain");
  assert.equal(t.status, 200);
  assert.equal(t.headers["content-type"], "text/plain; charset=utf-8");
  assert.equal(t.body, "plain");
  const h = html("<h1>Night</h1>", { status: 202 });
  assert.equal(h.status, 202);
  assert.equal(h.headers["content-type"], "text/html; charset=utf-8");
  const r = redirect("/next", 307, { "x-why": "moved" });
  assert.deepEqual(r, { status: 307, headers: { "x-why": "moved", location: "/next" }, body: "" });
  assert.equal(redirect("/x").status, 302);
  assert.throws(() => redirect(""), TypeError);
  const p = problem(404, "Missing");
  assert.equal(p.status, 404);
  assert.deepEqual(JSON.parse(p.body), { ok: false, error: "Missing" });
});

test("normalizeResponse accepts supported shapes and rejects invalid status, headers and body", () => {
  assert.equal(normalizeResponse(undefined), null);
  assert.equal(normalizeResponse(null), null);
  const str = normalizeResponse("hello");
  assert.deepEqual(str, { status: 200, headers: {}, body: "hello" });
  const buf = Buffer.from("bytes");
  assert.equal(normalizeResponse(buf).body, buf);
  const obj = normalizeResponse({ body: "x" });
  assert.deepEqual(obj, { status: 200, headers: {}, body: "x" });
  const filled = normalizeResponse({ status: 201, headers: { "x-a": "b" }, body: Buffer.from("z") });
  assert.equal(filled.status, 201);
  assert.equal(filled.headers["x-a"], "b");
  assert.equal(filled.body.toString(), "z");
  assert.throws(() => normalizeResponse(42), /return a response/);
  assert.throws(() => normalizeResponse([]), /return a response/);
  assert.throws(() => normalizeResponse({ status: 99 }), /status/);
  assert.throws(() => normalizeResponse({ status: 1000 }), /status/);
  assert.throws(() => normalizeResponse({ status: 200.5 }), /status/);
  assert.throws(() => normalizeResponse({ headers: [] }), /headers/);
  assert.throws(() => normalizeResponse({ body: 42 }), /body/);
});

test("Router matches methods, params, wildcard paths, trailing slashes and decoded values", async () => {
  const router = new Router();
  const seen = [];
  router
    .get("/", () => text("home"))
    .get("/users/:id", (req, res, params) => {
      seen.push(params.id);
      return json({ id: params.id, q: req.query ? req.query.q : null });
    })
    .post("/users", () => json({ created: true }, { status: 201 }))
    .get("/static/*", (req, res, params) => text(`wild:${params.wildcard}`));

  const route = router.route("GET", "/users/a%20b?q=1");
  assert.equal(route.pattern, "/users/:id");
  assert.equal(route.params.id, "a b");
  assert.equal(router.route("GET", "/users/42/").params.id, "42");
  assert.equal(router.route("GET", "/users/1/extra"), null);
  const head = router.route("HEAD", "/users/9");
  assert.equal(head.pattern, "/users/:id");
  assert.equal(router.route("GET", "/static/a/b.txt").params.wildcard, "a/b.txt");
  assert.equal(router.route("GET", "/static/a%2Fb").params.wildcard, "a/b");
  assert.deepEqual(router.allowedMethods("/users/42"), ["GET", "HEAD"]);
  assert.deepEqual(router.allowedMethods("/nowhere"), []);

  const ok = await router.handle({ method: "GET", path: "/users/7", query: { q: "night" } });
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.body), { id: "7", q: "night" });
  assert.deepEqual(seen, ["7"]);
  const created = await router.handle({ method: "POST", path: "/users" });
  assert.equal(created.status, 201);
  const missing = await router.handle({ method: "GET", path: "/missing" });
  assert.equal(missing.status, 404);
  assert.deepEqual(JSON.parse(missing.body), { ok: false, error: "Not Found" });
  const wrong = await router.handle({ method: "DELETE", path: "/users/7" });
  assert.equal(wrong.status, 405);
  assert.equal(wrong.headers.allow, "GET, HEAD");
  assert.deepEqual(JSON.parse(wrong.body), { ok: false, error: "Method Not Allowed" });
});

test("Router supports all(), argument validation and explicit HEAD routes before GET fallback", async () => {
  const router = new Router();
  router.all("/any", (req) => text(req.method)).head("/thing", () => ({ status: 200, headers: { "x-head": "1" }, body: "" })).get("/thing", () => text("get"));
  const any = await router.handle({ method: "PATCH", path: "/any" });
  assert.equal(any.body, "PATCH");
  const head = await router.handle({ method: "HEAD", path: "/thing" });
  assert.equal(head.headers["x-head"], "1");
  assert.ok(router.allowedMethods("/any").includes("DELETE"));
  assert.throws(() => router.add("GET", "missing-slash", () => ({})), /starting with/);
  assert.throws(() => router.get("/x", null), /handler/);
});

