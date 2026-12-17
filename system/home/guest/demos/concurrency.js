// NOCTIS concurrency showcase: coroutines → threads → processes.
print('NOCTIS concurrency showcase');
print('process pid=' + os.proc.pid + '  main thread=' + os.thread.current().tid);
print('');

// ── 1. User-space coroutines: explicit cooperative yield, round-robin. ──
const trace = [];
function* ticker(tag, count) {
  for (let i = 1; i <= count; i += 1) {
    trace.push(tag + i);
    if (i === 2) yield os.coro.sleep(2);
    else yield 0;
  }
  return tag + ' finished';
}
const coroutineHandles = [
  os.coro.spawn(ticker, 'A', 3),
  os.coro.spawn(ticker, 'B', 3),
  os.coro.spawn(ticker, 'C', 3),
];
const coroutineResults = await Promise.all(coroutineHandles.map((h) => h.join()));
print('coroutines  ' + trace.join(' → '));
print('            ' + coroutineResults.join(' | '));
print('');

// ── 2. Kernel threads: shared heap, independent async flows. ──
let sharedTotal = 0;
const workerHandles = [];
for (let i = 0; i < 4; i += 1) {
  const label = 'worker-' + (i + 1);
  workerHandles.push(os.thread.spawn(async () => {
    const me = os.thread.current();
    print('  [' + label + '] tid=' + me.tid + ' start');
    await os.sleep(10 + i * 4);
    sharedTotal += 1;
    print('  [' + label + '] tid=' + me.tid + ' end');
    return i + 1;
  }, { name: label }));
}
const threadResults = await Promise.all(workerHandles.map((h) => h.join()));
print('threads     sharedTotal=' + sharedTotal + '  results=' + JSON.stringify(threadResults));
print('            ' + workerHandles.map((h) => h.name + '#' + h.tid).join('  '));
print('');

// ── 3. Processes: separate VM contexts (separate globals, own pid). ──
const childA = os.proc.spawn('/home/guest/demos/child.js', ['alpha', '16'], { name: 'alpha' });
const childB = os.proc.spawn('/home/guest/demos/child.js', ['beta', '4'], { name: 'beta' });
const [a, b] = await Promise.all([childA.wait(), childB.wait()]);
print('processes   alpha pid=' + a.pid + ' code=' + a.exitCode + ' | beta pid=' + b.pid + ' code=' + b.exitCode);
print('');
print('all three concurrency levels exercised. the night is yours.');
