import test from 'node:test';
import assert from 'node:assert/strict';
import { ThreadManager, threadContext } from '../src/kernel/threads.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('threads resolve values and leave completed records', async () => {
  const tm = new ThreadManager();
  const record = tm.create(12, 'worker', async () => 42);
  assert.equal(await tm.join(record.tid), 42);
  const snap = tm.list(12)[0];
  assert.equal(snap.state, 'completed');
  assert.equal(snap.pid, 12);
  assert.equal(snap.name, 'worker');
  assert.equal(snap.result, '42');
  assert.equal(tm.activeForPid(12), 0);
  assert.equal(tm.count(12, { active: true }), 0);
});

test('thread-local async context is visible across awaits', async () => {
  const tm = new ThreadManager();
  const seen = [];
  const record = tm.create(7, 'ctx', async () => {
    seen.push(tm.current());
    await pause(2);
    seen.push(tm.current());
    const nested = tm.create(7, 'child', async () => tm.current());
    seen.push(await tm.join(nested.tid));
    return tm.current();
  });
  const result = await tm.join(record.tid);
  assert.deepEqual(seen[0], { tid: record.tid, pid: 7, name: 'ctx' });
  assert.deepEqual(seen[1], { tid: record.tid, pid: 7, name: 'ctx' });
  assert.equal(seen[2].name, 'child');
  assert.equal(seen[2].pid, 7);
  assert.notEqual(seen[2].tid, record.tid);
  assert.equal(result.tid, record.tid);
  assert.equal(tm.current(), null);
});

test('threads share closure state and overlap their waits', async () => {
  const tm = new ThreadManager();
  let shared = 0;
  const trace = [];
  const a = tm.create(1, 'a', async () => { trace.push('a:start'); shared += 1; await pause(10); trace.push('a:end'); });
  const b = tm.create(1, 'b', async () => { trace.push('b:start'); await pause(5); shared += 10; trace.push('b:end'); });
  await Promise.all([tm.join(a.tid), tm.join(b.tid)]);
  assert.equal(shared, 11);
  assert.equal(trace.indexOf('b:start') < trace.indexOf('a:end'), true);
  assert.deepEqual(trace.sort(), ['a:end', 'a:start', 'b:end', 'b:start']);
});

test('failed threads record the error, reject join, and notify settled handlers', async () => {
  const tm = new ThreadManager();
  const settled = [];
  tm.onSettled((rec) => settled.push(rec.state));
  const record = tm.create(3, 'bad', async () => { throw new Error('thread exploded'); });
  await assert.rejects(tm.join(record.tid), /thread exploded/);
  assert.equal(tm.get(record.tid).state, 'failed');
  assert.match(tm.list(3)[0].error, /thread exploded/);
  assert.equal(settled.includes('failed'), true);
  assert.equal(tm.activeForPid(3), 0);
});

test('a failure without join does not produce an unhandled rejection', async () => {
  const tm = new ThreadManager();
  tm.create(4, 'quiet-failure', async () => { throw new Error('unobserved'); });
  await pause(10);
  assert.equal(tm.list(4)[0].state, 'failed');
});

test('activeForPid and list filters keep processes separate', async () => {
  const tm = new ThreadManager();
  const rec = tm.create(8, 'slow', async () => { await pause(12); });
  assert.equal(tm.activeForPid(8), 1);
  assert.equal(tm.activeForPid(9), 0);
  assert.equal(tm.list(9).length, 0);
  assert.equal(tm.list(8).length, 1);
  await tm.join(rec.tid);
  assert.equal(tm.count(8), 1);
});

test('threadContext store is empty outside a thread', () => {
  assert.equal(threadContext.getStore(), undefined);
});
