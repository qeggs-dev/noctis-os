import test from 'node:test';
import assert from 'node:assert/strict';
import { bootForTest, makeShell } from './helpers.js';

test('basic builtins: pwd, echo, cd and help work', async () => {
  const sys = await bootForTest();
  try {
    const sh = makeShell(sys.kernel);
    assert.equal((await sh.execute('pwd')).stdout, '/home/guest\n');
    assert.equal((await sh.execute('echo hello world')).stdout, 'hello world\n');
    assert.equal((await sh.execute('echo -n raw')).stdout, 'raw');
    let r = await sh.execute('cd demos');
    assert.equal(r.exitCode, 0);
    assert.equal(r.cwd, '/home/guest/demos');
    assert.equal((await sh.execute('pwd')).stdout, '/home/guest/demos\n');
    r = await sh.execute('cd -');
    assert.equal(r.cwd, '/home/guest');
    r = await sh.execute('help');
    assert.match(r.stdout, /NETWORK/);
    assert.match(r.stdout, /help\s+Show command help/);
    r = await sh.execute('help ls');
    assert.match(r.stdout, /usage: ls \[-l\] \[-a\]/);
  } finally { await sys.shutdown(); }
});

test('file builtins: mkdir, touch, redirects, cp, mv, rm and ls', async () => {
  const sys = await bootForTest();
  try {
    const sh = makeShell(sys.kernel);
    assert.equal((await sh.execute('mkdir -p work/a/b')).exitCode, 0);
    assert.equal(sys.kernel.vfs.isDir('/home/guest/work/a/b'), true);
    assert.equal((await sh.execute('cd work/a')).cwd, '/home/guest/work/a');
    assert.equal((await sh.execute('touch note.txt')).exitCode, 0);
    let r = await sh.execute('echo first line > note.txt');
    assert.equal(r.stdout, '');
    assert.equal(r.exitCode, 0);
    assert.equal(sys.kernel.vfs.readFile('/home/guest/work/a/note.txt', 'utf8'), 'first line\n');
    r = await sh.execute('echo second line >> note.txt; cat note.txt');
    assert.equal(r.stdout.replace(/\r/g, ''), 'first line\nsecond line\n');
    assert.equal((await sh.execute('cp note.txt copy.txt')).exitCode, 0);
    assert.equal((await sh.execute('cat copy.txt')).stdout, 'first line\nsecond line\n');
    assert.equal((await sh.execute('mv copy.txt renamed.txt')).exitCode, 0);
    assert.equal(sys.kernel.vfs.exists('/home/guest/work/a/copy.txt'), false);
    assert.equal(sys.kernel.vfs.exists('/home/guest/work/a/renamed.txt'), true);
    assert.equal((await sh.execute('rm renamed.txt')).exitCode, 0);
    assert.equal(sys.kernel.vfs.exists('/home/guest/work/a/renamed.txt'), false);
    r = await sh.execute('ls -l');
    assert.match(r.stdout, /MODE\s+SIZE\s+MODIFIED\s+NAME/);
    assert.match(r.stdout, /note\.txt/);
    assert.equal((await sh.execute('ls missing-path')).exitCode, 1);
    r = await sh.execute('rm -r /home/guest/work');
    assert.equal(r.exitCode, 0);
    assert.equal(sys.kernel.vfs.exists('/home/guest/work'), false);
    r = await sh.execute('cd /home/guest && cd demos');
    assert.equal(r.exitCode, 0);
    r = await sh.execute('ls');
    assert.match(r.stdout, /concurrency\.js/);
  } finally { await sys.shutdown(); }
});

test('pipes, logical operators, redirects and $? behave like a shell', async () => {
  const sys = await bootForTest();
  try {
    const sh = makeShell(sys.kernel);
    let r = await sh.execute('echo hello | wc -c');
    assert.equal(r.exitCode, 0);
    assert.equal(r.stdout, '6\n');

    r = await sh.execute('ls no-such-dir || echo recovered');
    assert.equal(r.exitCode, 0);
    assert.match(r.stderr, /cannot access/);
    assert.match(r.stdout, /recovered/);

    r = await sh.execute('ls no-such-dir && echo should-not-run');
    assert.equal(r.exitCode, 1);
    assert.equal(r.stdout.includes('should-not-run'), false);

    r = await sh.execute('false || echo ok; echo $?');
    assert.equal(r.stderr, '');
    assert.equal(r.stdout, 'ok\n0\n');

    r = await sh.execute('false; echo $?');
    assert.equal(r.stdout, '1\n');

    r = await sh.execute('echo one > out.txt && echo two >> out.txt && cat out.txt');
    assert.equal(r.stdout, 'one\ntwo\n');

    r = await sh.execute('cat < out.txt | wc -l');
    assert.equal(r.stdout, '2\n');

    r = await sh.execute('cat out.txt > copy.txt; wc -c copy.txt');
    assert.equal(r.stdout.trim(), '8\tcopy.txt');

    r = await sh.execute('ls missing-dir 2> err.txt; cat err.txt');
    assert.equal(r.stderr, '');
    assert.match(r.stdout, /cannot access missing-dir/);

    r = await sh.execute('echo hi 1> one.txt; cat one.txt');
    assert.match(r.stdout, /hi/);
  } finally { await sys.shutdown(); }
});

test('environment expansion, export, unset, and quoted words', async () => {
  const sys = await bootForTest();
  try {
    const sh = makeShell(sys.kernel);
    const open = '$' + '{';
    let r = await sh.execute('export NAME=NOCTIS; echo hello-$NAME; echo ' + open + 'NAME}-OS');
    assert.equal(r.stdout, 'hello-NOCTIS\nNOCTIS-OS\n');
    r = await sh.execute('echo ' + open + 'MISSING}tail');
    assert.equal(r.stdout, 'tail\n');
    r = await sh.execute('unset NAME; echo $NAME');
    assert.equal(r.stdout, '\n');
    r = await sh.execute('echo "quoted spaces" \'single literal\'');
    assert.equal(r.stdout, 'quoted spaces single literal\n');
    r = await sh.execute('env | grep -c "^HOME="');
    assert.equal(r.stdout.trim(), '1');
  } finally { await sys.shutdown(); }
});

test('syntax errors are exit 2, unknown commands are 127, and errors are readable', async () => {
  const sys = await bootForTest();
  try {
    const sh = makeShell(sys.kernel);
    let r = await sh.execute('echo "unterminated');
    assert.equal(r.exitCode, 2);
    assert.match(r.stderr, /syntax error/i);
    r = await sh.execute('no-such-command 1 2');
    assert.equal(r.exitCode, 127);
    assert.match(r.stderr, /command not found: no-such-command/);
    r = await sh.execute('cd missing-dir');
    assert.equal(r.exitCode, 1);
    assert.match(r.stderr, /cd: /);
    r = await sh.execute('cd demos; cat no-such-file');
    assert.equal(r.exitCode, 1);
    assert.match(r.stderr, /cat: no-such-file/);
  } finally { await sys.shutdown(); }
});

test('text tools: head, tail, wc, grep, find, tree', async () => {
  const sys = await bootForTest();
  try {
    const sh = makeShell(sys.kernel);
    sys.kernel.vfs.writeFile('/home/guest/text.txt', 'alpha\nbeta\ngamma\ndelta\n');
    assert.equal((await sh.execute('head -n 2 text.txt')).stdout, 'alpha\nbeta\n');
    assert.equal((await sh.execute('tail -n 2 text.txt')).stdout, 'gamma\ndelta\n');
    assert.equal((await sh.execute('wc -l text.txt')).stdout.trim(), '4\ttext.txt');
    assert.equal((await sh.execute('grep -n "gamma" text.txt')).stdout, '3:gamma\n');
    assert.equal((await sh.execute('grep -c "a" text.txt')).stdout, '4\n');
    let r = await sh.execute('find /home/guest "*.js"');
    assert.match(r.stdout, /hello\.js/);
    assert.match(r.stdout, /concurrency\.js/);
    r = await sh.execute('tree demos');
    assert.match(r.stdout, /hello\.js/);
    assert.match(r.stdout, /directories, .* files/);
  } finally { await sys.shutdown(); }
});

test('run and direct execution load JS programs from the VFS', async () => {
  const sys = await bootForTest();
  try {
    const sh = makeShell(sys.kernel);
    sys.kernel.vfs.writeFile('/home/guest/probe.js', 'print("probe got " + args.join(","));\n');
    let r = await sh.execute('run probe.js one two');
    assert.equal(r.exitCode, 0);
    assert.equal(r.stdout, 'probe got one,two\n');

    r = await sh.execute('./probe.js x');
    assert.equal(r.exitCode, 0);
    assert.equal(r.stdout, 'probe got x\n');

    r = await sh.execute('js "print(6 * 7)"');
    assert.equal(r.exitCode, 0);
    assert.equal(r.stdout, '42\n');

    sys.kernel.vfs.writeFile('/home/guest/fail.js', 'throw new Error("bad program");');
    r = await sh.execute('run fail.js');
    assert.equal(r.exitCode, 1);
    assert.match(r.stderr, /bad program/);

    r = await sh.execute('run missing.js');
    assert.equal(r.exitCode, 1);
    assert.match(r.stderr, /no such JS program/);
  } finally { await sys.shutdown(); }
});

test('spawn returns a pid immediately; wait collects the exit; ps sees processes', async () => {
  const sys = await bootForTest();
  try {
    const sh = makeShell(sys.kernel);
    let live = '';
    sh.liveWrite = (chunk) => { live += chunk; };
    sys.kernel.vfs.writeFile('/home/guest/slow.js', 'print("child says hi"); await os.sleep(25); print("child done");');
    let r = await sh.execute('spawn slow.js');
    assert.equal(r.exitCode, 0);
    const m = r.stdout.match(/\[(\d+)\].*started in background/);
    assert.ok(m, r.stdout);
    const pid = m[1];
    r = await sh.execute('wait ' + pid);
    assert.equal(r.exitCode, 0);
    assert.match(r.stdout, new RegExp('\\[' + pid + '\\].*exited'));
    assert.match(live, /child says hi/);
    assert.match(live, /child done/);
    r = await sh.execute('ps');
    assert.match(r.stdout, /slow\.js/);
    r = await sh.execute('kill 99999');
    assert.equal(r.exitCode, 1);
  } finally { await sys.shutdown(); }
});

test('threads and coros are observable from shell and exit sets status', async () => {
  const sys = await bootForTest();
  try {
    const sh = makeShell(sys.kernel);
    sys.kernel.vfs.writeFile('/home/guest/concurrent.js', [
      'const h = os.thread.spawn(async () => { await os.sleep(2); }, { name: "probe-thread" });',
      'await h.join();',
      'function* c() { yield 0; yield 0; }',
      'const ch = os.coro.spawn(c);',
      'await ch.join();',
    ].join('\n'));
    let r = await sh.execute('run concurrent.js');
    assert.equal(r.exitCode, 0);
    r = await sh.execute('threads');
    assert.match(r.stdout, /probe-thread/);
    assert.match(r.stdout, /completed/);
    r = await sh.execute('coros');
    assert.match(r.stdout, /done/);
    await sh.execute('junk-command');
    r = await sh.execute('exit 5');
    assert.equal(r.exitCode, 5);
    assert.equal(sh.exiting, true);
    assert.equal(sh.exitCode, 5);
  } finally { await sys.shutdown(); }
});

test('system builtins: uname, hostname, whoami, date, uptime, sysinfo, dmesg, df, history', async () => {
  const sys = await bootForTest();
  try {
    const sh = makeShell(sys.kernel);
    assert.match((await sh.execute('uname -a')).stdout, /^NOCTIS noctis 0\.1\.0/);
    assert.equal((await sh.execute('hostname')).stdout.trim(), 'noctis');
    assert.equal((await sh.execute('whoami')).stdout.trim(), 'guest');
    assert.match((await sh.execute('date')).stdout, /^\d{4}-\d\d-\d\dT/);
    assert.match((await sh.execute('uptime')).stdout, /processes/);
    let r = await sh.execute('sysinfo');
    assert.match(r.stdout, /NOCTIS 0\.1\.0/);
    assert.match(r.stdout, /processes/);
    r = await sh.execute('dmesg -n 3');
    assert.equal(r.stdout.split('\n').filter(Boolean).length, 3);
    assert.match((await sh.execute('df')).stdout, /NOXFS.*files=/);
    r = await sh.execute('history');
    assert.match(r.stdout, /uname -a/);
  } finally { await sys.shutdown(); }
});
