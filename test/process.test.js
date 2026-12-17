import test from 'node:test';
import assert from 'node:assert/strict';
import { bootForTest, waitUntil } from './helpers.js';

test('spawn runs inline source in a fresh VM and captures stdout', async () => {
  const sys = await bootForTest();
  try {
    const k = sys.kernel;
    let out = '';
    const proc = k.processes.spawn({
      source: "print('hello ' + args.join(',')); print('cwd=' + os.cwd());",
      args: ['a', 'b'], cwd: '/home/guest', ppid: 1,
      io: { stdout: (s) => { out += s; } },
    });
    const snap = await k.processes.wait(proc.pid);
    assert.equal(snap.state, 'exited');
    assert.equal(snap.exitCode, 0);
    assert.equal(out, 'hello a,b\ncwd=/home/guest\n');
    assert.equal(snap.threads, 0);
    assert.equal(proc.context !== undefined, true);
  } finally { await sys.shutdown(); }
});

test('os.proc.exit sets the exit code and uncaught errors fail the process', async () => {
  const sys = await bootForTest();
  try {
    const k = sys.kernel;
    const a = k.processes.spawn({ source: 'print("bye"); os.proc.exit(7); print("never");', cwd: '/home/guest' });
    const as = await k.processes.wait(a.pid);
    assert.equal(as.state, 'exited');
    assert.equal(as.exitCode, 7);
    assert.equal(a.stdout, 'bye\n');

    const b = k.processes.spawn({ source: 'print("before"); throw new Error("kaboom");', cwd: '/home/guest' });
    const bs = await k.processes.wait(b.pid);
    assert.equal(bs.state, 'failed');
    assert.equal(bs.exitCode, 1);
    assert.match(bs.error, /kaboom/);
    assert.equal(b.stdout, 'before\n');
    assert.equal(k.events.list({ limit: 200 }).some((e) => e.level === 'error' && e.message.includes('kaboom')), true);
  } finally { await sys.shutdown(); }
});

test('syntax errors are reported at spawn and leave a failed process record', async () => {
  const sys = await bootForTest();
  try {
    const k = sys.kernel;
    assert.throws(() => k.processes.spawn({ source: 'const = ;', cwd: '/home/guest' }), /SyntaxError|Unexpected/);
    const last = k.processes.list().at(-1);
    assert.equal(last.state, 'failed');
    assert.equal(last.exitCode, 1);
    assert.match(last.error, /SyntaxError|Unexpected/);
  } finally { await sys.shutdown(); }
});

test('processes have separate global objects and can spawn children', async () => {
  const sys = await bootForTest();
  try {
    const k = sys.kernel;
    k.vfs.writeFile('/home/guest/probe.js', 'print("child sees: " + typeof sharedSecret);');
    let out = '';
    const p = k.processes.spawn({
      source: [
        'globalThis.sharedSecret = 123;',
        'print("parent set");',
        'const child = os.proc.spawn("/home/guest/probe.js", [], { name: "probe" });',
        'const snap = await child.wait();',
        'print("child state: " + snap.state + " code=" + snap.exitCode);',
      ].join('\n'),
      cwd: '/home/guest', ppid: 1, io: { stdout: (s) => { out += s; } },
    });
    const snap = await k.processes.wait(p.pid);
    assert.equal(snap.exitCode, 0);
    assert.match(out, /parent set/);
    assert.match(out, /child sees: undefined/);
    assert.match(out, /child state: exited code=0/);
    const child = k.processes.list().find((x) => x.name === 'probe');
    assert.ok(child);
    assert.equal(child.ppid, p.pid);
  } finally { await sys.shutdown(); }
});

test('relative paths in os.fs resolve against the process cwd and chdir works', async () => {
  const sys = await bootForTest();
  try {
    const k = sys.kernel;
    k.vfs.writeFile('/home/guest/cwd-probe.txt', 'relative works\n');
    let out = '';
    const p = k.processes.spawn({
      source: "print(os.fs.readFile('cwd-probe.txt','utf8').trim()); os.chdir('demos'); print(os.cwd()); print(os.fs.readdir('.').includes('hello.js'));",
      cwd: '/home/guest', ppid: 1, io: { stdout: (s) => { out += s; } },
    });
    const snap = await k.processes.wait(p.pid);
    assert.equal(snap.exitCode, 0);
    assert.equal(out, 'relative works\n/home/guest/demos\ntrue\n');
    assert.match(snap.error || '', /^$/);
  } finally { await sys.shutdown(); }
});

test('threads share heap state, are listed in the process, and join returns values', async () => {
  const sys = await bootForTest();
  try {
    const k = sys.kernel;
    let out = '';
    const p = k.processes.spawn({
      source: [
        'let total = 0;',
        'const handles = [1, 2, 3].map((n) => os.thread.spawn(async () => { await os.sleep(n * 2); total += n; print("w" + n); return n * 10; }, { name: "w" + n }));',
        'const results = await Promise.all(handles.map((h) => h.join()));',
        'print("total=" + total + " results=" + results.join(","));',
      ].join('\n'),
      cwd: '/home/guest', ppid: 1, io: { stdout: (s) => { out += s; } },
    });
    const snap = await k.processes.wait(p.pid);
    assert.equal(snap.exitCode, 0);
    assert.match(out, /w\d/);
    assert.match(out, /total=6 results=10,20,30/);
    const threadRecords = k.threads.list(p.pid);
    assert.equal(threadRecords.length, 4);
    assert.deepEqual(threadRecords.map((t) => t.state).sort(), ['completed', 'completed', 'completed', 'completed']);
    assert.equal(threadRecords.some((t) => t.name === 'w1'), true);
  } finally { await sys.shutdown(); }
});

test('calling os.coro.waitAll drives generator coroutines round-robin', async () => {
  const sys = await bootForTest();
  try {
    const k = sys.kernel;
    let out = '';
    const p = k.processes.spawn({
      source: [
        'const trace = [];',
        'function* work(tag) { trace.push(tag + "1"); yield 0; trace.push(tag + "2"); return tag; }',
        'os.coro.spawn(work, "A"); os.coro.spawn(work, "B");',
        'await os.coro.waitAll();',
        'print(trace.join(" "));',
        'print("stats:" + os.coro.stats().created + "/" + os.coro.stats().completed);',
      ].join('\n'),
      cwd: '/home/guest', ppid: 1, io: { stdout: (s) => { out += s; } },
    });
    const snap = await k.processes.wait(p.pid);
    assert.equal(snap.exitCode, 0);
    assert.equal(out, 'A1 B1 A2 B2\nstats:2/2\n');
    assert.equal(k.coros.list(p.pid).every((c) => c.state === 'done'), true);
  } finally { await sys.shutdown(); }
});

test('a process waits for its extra threads before becoming exited', async () => {
  const sys = await bootForTest();
  try {
    const k = sys.kernel;
    const p = k.processes.spawn({
      source: 'os.thread.spawn(async () => { await os.sleep(20); print("late worker"); }, { name: "slow" }); print("main returned");',
      cwd: '/home/guest', ppid: 1,
    });
    await waitUntil(() => p.state === 'exiting');
    assert.equal(p.state, 'exiting');
    const snap = await k.processes.wait(p.pid);
    assert.equal(snap.state, 'exited');
    assert.match(p.stdout, /main returned/);
    assert.match(p.stdout, /late worker/);
  } finally { await sys.shutdown(); }
});

test('kill aborts a sleeping process and records SIGTERM/137', async () => {
  const sys = await bootForTest();
  try {
    const k = sys.kernel;
    const p = k.processes.spawn({ source: 'print("about to sleep"); await os.sleep(5000); print("never");', cwd: '/home/guest' });
    await waitUntil(() => p.stdout.includes('about to sleep'));
    const started = Date.now();
    assert.equal(k.processes.kill(p.pid), true);
    assert.equal(k.processes.kill(p.pid), false);
    const snap = await k.processes.wait(p.pid);
    assert.equal(snap.state, 'killed');
    assert.equal(snap.exitCode, 137);
    assert.equal(snap.signal, 'SIGTERM');
    assert.equal(Date.now() - started < 1000, true);
    assert.equal(p.stdout.includes('never'), false);
  } finally { await sys.shutdown(); }
});

test('kernel snapshot is JSON-safe and /proc exposes processes, threads and coroutines', async () => {
  const sys = await bootForTest();
  try {
    const k = sys.kernel;
    const p = k.processes.spawn({ source: 'function* c() { yield 0; } const h = os.coro.spawn(c); await h.join(); await os.sleep(1);', cwd: '/home/guest' });
    await k.processes.wait(p.pid);
    const snap = k.snapshot();
    const text = JSON.stringify(snap);
    assert.equal(typeof text, 'string');
    assert.equal(Array.isArray(snap.processes), true);
    assert.ok(snap.counts.coroutinesTotal >= 1);
    assert.ok(k.vfs.exists('/proc/processes'));
    assert.ok(k.vfs.exists('/proc/threads'));
    assert.ok(k.vfs.exists('/proc/coroutines'));
    assert.match(k.vfs.readFile('/proc/version', 'utf8'), /NOCTIS 0\.1\.0/);
    assert.match(k.vfs.readFile('/proc/threads', 'utf8'), /TID\tPID\tSTATE/);
    assert.match(k.vfs.readFile('/proc/coroutines', 'utf8'), /CID\tPID\tTID/);
  } finally { await sys.shutdown(); }
});
