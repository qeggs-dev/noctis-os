// A short-lived child process used by concurrency.js.
const tag = args[0] || 'child';
const wait = Number(args[1] || 10);
print('  [child ' + tag + '] pid=' + os.proc.pid + ' ppid=' + os.proc.ppid + ' start');
await os.sleep(wait);
print('  [child ' + tag + '] pid=' + os.proc.pid + ' done');
