import test from 'node:test';
import assert from 'node:assert/strict';
import { CoroutineScheduler } from '../src/kernel/coroutines.js';

test('coroutines round-robin on cooperative yields', async () => {
  const s = new CoroutineScheduler();
  const trace = [];
  function* a() { trace.push('a1'); yield 0; trace.push('a2'); yield 0; trace.push('a3'); }
  function* b() { trace.push('b1'); yield 0; trace.push('b2'); yield 0; trace.push('b3'); }
  function* c() { trace.push('c1'); yield 0; trace.push('c2'); yield 0; trace.push('c3'); }
  s.spawn(1, 1001, a);
  s.spawn(1, 1001, b);
  s.spawn(1, 1001, c);
  await s.waitAll(1);
  assert.deepEqual(trace, ['a1', 'b1', 'c1', 'a2', 'b2', 'c2', 'a3', 'b3', 'c3']);
  assert.equal(s.stats.created, 3);
  assert.equal(s.stats.completed, 3);
  assert.equal(s.activeCount(1), 0);
});

test('join resolves with the return value and records steps', async () => {
  const s = new CoroutineScheduler();
  function* work() { yield 0; yield 0; return 42; }
  const c = s.spawn(7, 1000, work, [], { name: 'answer' });
  assert.equal(await s.join(c.cid), 42);
  const snap = s.list(7)[0];
  assert.equal(snap.name, 'answer');
  assert.equal(snap.state, 'done');
  assert.equal(snap.steps, 3);
  assert.equal(snap.yields, 2);
  assert.equal(snap.pid, 7);
  assert.equal(snap.tid, 1000);
});

test('yielded thenables park the coroutine and resolution feeds the generator', async () => {
  const s = new CoroutineScheduler();
  const seen = [];
  function* wait() {
    seen.push('before');
    const value = yield new Promise((resolve) => setTimeout(() => resolve('late'), 10));
    seen.push(value);
    yield 0;
    seen.push('after');
    return 'ok';
  }
  const c = s.spawn(1, 1, wait);
  await s.waitAll();
  assert.deepEqual(seen, ['before', 'late', 'after']);
  assert.equal(s.join(c.cid) instanceof Promise, true);
  assert.equal(await s.join(c.cid), 'ok');
  await s.waitAll();
});

test('a rejected promise is thrown back into the generator', async () => {
  const s = new CoroutineScheduler();
  let caught = '';
  function* recover() {
    try { yield Promise.reject(new Error('nope')); }
    catch (error) { caught = error.message; }
    return 'recovered';
  }
  const c = s.spawn(1, 1, recover);
  assert.equal(await s.join(c.cid), 'recovered');
  assert.equal(caught, 'nope');
  assert.equal(s.list()[0].state, 'done');
});

test('an uncaught generator error fails the coroutine and rejects join', async () => {
  const s = new CoroutineScheduler();
  function* boom() { yield 0; throw new Error('exploded'); }
  const c = s.spawn(1, 1, boom);
  await assert.rejects(s.join(c.cid), /exploded/);
  await s.waitAll();
  const snap = s.list()[0];
  assert.equal(snap.state, 'failed');
  assert.match(snap.error, /exploded/);
  assert.equal(s.stats.failed, 1);
});

test('non-promise yield values are passed to the next resume', async () => {
  const s = new CoroutineScheduler();
  let got = null;
  function* echo() { got = yield 7; }
  s.spawn(1, 1, echo);
  await s.waitAll();
  assert.equal(got, 7);
});

test('waitAll waits for asynchronous coroutines', async () => {
  const s = new CoroutineScheduler();
  let done = false;
  function* lazy() { yield new Promise((r) => setTimeout(r, 15)); done = true; }
  s.spawn(2, 20, lazy);
  await s.waitAll(2);
  assert.equal(done, true);
});

test('non-generator functions are rejected loudly', () => {
  const s = new CoroutineScheduler();
  assert.throws(() => s.spawn(1, 1, () => 1), /generator function/);
});

test('cancelForPid marks pending coroutines cancelled and joins reject', async () => {
  const s = new CoroutineScheduler();
  function* sleeper() { yield new Promise((r) => setTimeout(r, 20)); return 1; }
  const c = s.spawn(5, 1, sleeper);
  s.cancelForPid(5);
  await assert.rejects(s.join(c.cid), /cancelled/);
  assert.equal(s.list(5)[0].state, 'cancelled');
});
