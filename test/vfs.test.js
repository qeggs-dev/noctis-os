import test from 'node:test';
import assert from 'node:assert/strict';
import { VFS, VfsError, normalizePath, joinPath } from '../src/kernel/vfs.js';

function expectCode(fn, code) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof VfsError, 'expected a VfsError');
    assert.equal(error.name, 'VfsError');
    assert.equal(error.code, code);
    assert.ok(error.message.includes(code), 'message should include its code');
    return true;
  });
}

function makeClock(start = 1000) {
  let value = start;
  const now = () => value;
  now.tick = (by = 1) => { value += by; return value; };
  now.set = (next) => { value = next; return value; };
  return now;
}

/** Deterministic content/type/mode shape that deliberately ignores timestamps. */
function shape(vfs, root) {
  const out = [];
  const walk = (p) => {
    const st = vfs.stat(p);
    const rel = p === root ? '.' : (root === '/' ? p : p.slice(root.length));
    if (st.type === 'file') {
      out.push(rel + '|f|' + st.mode.toString(8) + '|' + vfs.readBuffer(p).toString('base64'));
      return;
    }
    out.push(rel + '|d|' + st.mode.toString(8));
    for (const name of vfs.readdir(p)) walk(p === '/' ? '/' + name : p + '/' + name);
  };
  walk(root);
  return out;
}

test('normalizePath: collapses separators and dot segments into an absolute POSIX path', () => {
  assert.equal(normalizePath('/'), '/');
  assert.equal(normalizePath('///'), '/');
  assert.equal(normalizePath('.'), '/');
  assert.equal(normalizePath('./'), '/');
  assert.equal(normalizePath('a/b'), '/a/b');
  assert.equal(normalizePath('//home///guest/./demos/../docs/'), '/home/guest/docs');
  assert.equal(normalizePath('/a/..'), '/');
  assert.equal(normalizePath('/a/b/../../c'), '/c');
  assert.equal(normalizePath('/a/.../b'), '/a/.../b');
  assert.equal(normalizePath('/a/with space '), '/a/with space ');
});

test('normalizePath: any .. escape above the root is rejected with EINVAL', () => {
  for (const p of ['..', '../etc/passwd', '/..', '/a/../../b', 'a/../..', '/a/b/../../../c']) {
    expectCode(() => normalizePath(p), 'EINVAL');
  }
});

test('normalizePath: invalid types, empty paths and NUL bytes are EINVAL', () => {
  for (const value of ['', null, undefined, 42, {}, ['/a']]) {
    expectCode(() => normalizePath(value), 'EINVAL');
  }
  expectCode(() => normalizePath('/a' + String.fromCharCode(0) + 'b'), 'EINVAL');
  expectCode(() => joinPath('/a', 7), 'EINVAL');
  expectCode(() => joinPath('/a', 'b' + String.fromCharCode(0)), 'EINVAL');
});

test('joinPath: normalises relative fragments, ignores empties and resets on absolute parts', () => {
  assert.equal(joinPath(), '/');
  assert.equal(joinPath('/home/guest', 'demos', '..', 'docs', 'a.txt'), '/home/guest/docs/a.txt');
  assert.equal(joinPath('home', 'guest'), '/home/guest');
  assert.equal(joinPath('/a', '/b', 'c'), '/b/c');
  assert.equal(joinPath('/a', ''), '/a');
  assert.equal(joinPath('/a', 'b/'), '/a/b');
  assert.equal(joinPath('/a', '..'), '/');
  assert.equal(joinPath('/a', null, 'b'), '/a/b');
  assert.equal(joinPath('/a', 'x', '/abs', '..', 'y'), '/y');
  expectCode(() => joinPath('/a', '../..'), 'EINVAL');
  expectCode(() => joinPath('/a', '/..'), 'EINVAL');
});

test('VfsError exposes name, code, message and offending path', () => {
  const error = new VfsError('ENOENT', 'no such file or directory', '/ghost');
  assert.ok(error instanceof Error);
  assert.equal(error.name, 'VfsError');
  assert.equal(error.code, 'ENOENT');
  assert.equal(error.message, 'ENOENT: no such file or directory');
  assert.equal(error.path, '/ghost');
  assert.ok(Object.keys(error).includes('code'));
});

test('new VFS starts with an empty root directory and full stat metadata', () => {
  const v = new VFS({ now: () => 123 });
  assert.deepEqual(v.stat('/'), { name: '/', type: 'dir', size: 0, modified: 123, mode: 0o755 });
  assert.equal(v.stat('/').isDirectory(), true);
  assert.equal(v.stat('/').isFile(), false);
  assert.equal(v.exists('/'), true);
  assert.equal(v.isDir('/'), true);
  assert.equal(v.isFile('/'), false);
  assert.deepEqual(v.readdir('/'), []);
  assert.deepEqual(v.entries('/'), []);
  assert.deepEqual(v.usage(), { files: 0, dirs: 1, bytes: 0 });
  const snap = v.snapshot();
  assert.equal(snap.version, 1);
  assert.deepEqual(snap.root, { type: 'dir', mode: 0o755, modified: 123, children: {} });
});

test('exists/isDir/isFile are false for missing or invalid paths while stat reports errors', () => {
  const v = new VFS();
  for (const p of ['/missing', '../escape', '', '/a/' + String.fromCharCode(0)]) {
    assert.equal(v.exists(p), false);
    assert.equal(v.isDir(p), false);
    assert.equal(v.isFile(p), false);
  }
  expectCode(() => v.stat('/missing'), 'ENOENT');
  try {
    v.stat('/missing');
    assert.fail('stat should throw');
  } catch (error) {
    assert.equal(error.path, '/missing');
  }
  expectCode(() => v.stat('..'), 'EINVAL');
  v.mkdir('/d');
  v.writeFile('/d/f', 'x');
  assert.equal(v.isDir('/d/f'), false);
  assert.equal(v.isFile('/d/f'), true);
  assert.equal(v.isDir('/d/missing'), false);
  expectCode(() => v.stat('/d/f/child'), 'ENOTDIR');
});

test('mkdir: non-recursive requires an existing parent and a free name', () => {
  const v = new VFS({ now: () => 500 });
  assert.equal(v.mkdir('/etc'), '/etc');
  assert.equal(v.isDir('/etc'), true);
  assert.deepEqual(v.stat('/etc'), { name: 'etc', type: 'dir', size: 0, modified: 500, mode: 0o755 });
  expectCode(() => v.mkdir('/a/b'), 'ENOENT');
  assert.equal(v.exists('/a'), false);
  expectCode(() => v.mkdir('/etc'), 'EEXIST');
  assert.equal(v.mkdir('/etc', { recursive: true }), '/etc');
  v.writeFile('/etc/conf', 'x');
  expectCode(() => v.mkdir('/etc/conf'), 'EEXIST');
  expectCode(() => v.mkdir('/etc/conf/sub'), 'ENOTDIR');
  expectCode(() => v.mkdir('/etc/conf', { recursive: true }), 'EEXIST');
  expectCode(() => v.mkdir('/etc/conf/sub', { recursive: true }), 'ENOTDIR');
  assert.equal(v.mkdir('/', { recursive: true }), '/');
  expectCode(() => v.mkdir('/'), 'EEXIST');
});

test('mkdir recursive creates missing ancestors and is idempotent', () => {
  const v = new VFS();
  assert.equal(v.mkdir('/one/two/three', { recursive: true }), '/one/two/three');
  for (const p of ['/one', '/one/two', '/one/two/three']) assert.equal(v.isDir(p), true);
  assert.deepEqual(v.entries('/one/two'), [{ name: 'three', type: 'dir', size: 0, modified: v.stat('/one/two/three').modified, mode: 0o755 }]);
  assert.equal(v.mkdir('/one/two/three', { recursive: true }), '/one/two/three');
  assert.deepEqual(v.usage(), { files: 0, dirs: 4, bytes: 0 });
  v.mkdir('/custom/x/y', { recursive: true, mode: 0o750 });
  assert.equal(v.stat('/custom').mode, 0o750);
  assert.equal(v.stat('/custom/x').mode, 0o750);
  assert.equal(v.stat('/custom/x/y').mode, 0o750);
  v.mkdir('/locked', { mode: 0o700 });
  assert.equal(v.stat('/locked').mode, 0o700);
  expectCode(() => v.mkdir('/bad', { mode: -1 }), 'EINVAL');
});

test('readdir/entries: sorted names, contract fields, non-enumerable stat helpers', () => {
  const v = new VFS({ now: () => 42 });
  v.mkdir('/d');
  v.writeFile('/d/zeta', 'zz');
  v.writeFile('/d/alpha', 'a');
  v.mkdir('/d/beta');
  v.writeFile('/d/mid', '12345');
  v.mkdir('/d/empty');
  assert.deepEqual(v.readdir('/d'), ['alpha', 'beta', 'empty', 'mid', 'zeta']);
  const list = v.entries('/d');
  assert.deepEqual(list.map((entry) => entry.name), ['alpha', 'beta', 'empty', 'mid', 'zeta']);
  assert.deepEqual(list[0], { name: 'alpha', type: 'file', size: 1, modified: 42, mode: 0o644 });
  assert.deepEqual(list[1], { name: 'beta', type: 'dir', size: 0, modified: 42, mode: 0o755 });
  assert.deepEqual(Object.keys(list[0]), ['name', 'type', 'size', 'modified', 'mode']);
  assert.equal(list[0].isFile(), true);
  assert.equal(list[0].isDirectory(), false);
  assert.equal(list[1].isDirectory(), true);
  assert.equal(list[1].isFile(), false);
  assert.deepEqual(JSON.parse(JSON.stringify(list[0])), { name: 'alpha', type: 'file', size: 1, modified: 42, mode: 0o644 });
  expectCode(() => v.readdir('/d/alpha'), 'ENOTDIR');
  expectCode(() => v.entries('/d/alpha'), 'ENOTDIR');
  expectCode(() => v.readdir('/nope'), 'ENOENT');
  expectCode(() => v.entries('/nope'), 'ENOENT');
});

test('writeFile/readFile/readBuffer: utf8 text, binary fidelity and defensive copies', () => {
  const v = new VFS();
  v.writeFile('/note.txt', 'héllo 世界');
  assert.equal(v.readFile('/note.txt', 'utf8'), 'héllo 世界');
  assert.equal(v.readFile('/note.txt', 'utf-8'), 'héllo 世界');
  const expected = Buffer.from('héllo 世界');
  assert.equal(v.readFile('/note.txt', 'hex'), expected.toString('hex'));
  assert.ok(Buffer.isBuffer(v.readFile('/note.txt')));
  assert.deepEqual(v.readFile('/note.txt'), expected);
  const copy = v.readBuffer('/note.txt');
  copy[0] = 0;
  assert.deepEqual(v.readBuffer('/note.txt'), expected);
  v.writeFile('/empty', '');
  assert.equal(v.readBuffer('/empty').length, 0);
  assert.equal(v.readFile('/empty', 'utf8'), '');
  expectCode(() => v.readFile('/note.txt', 'definitely-not-an-encoding'), 'EINVAL');
  expectCode(() => v.readBuffer('/missing'), 'ENOENT');
  expectCode(() => v.readFile('/missing', 'utf8'), 'ENOENT');
  v.mkdir('/dir');
  expectCode(() => v.readBuffer('/dir'), 'EISDIR');
  expectCode(() => v.readFile('/dir', 'utf8'), 'EISDIR');
  expectCode(() => v.readFile('/note.txt', 12), 'EINVAL');
});

test('writeFile accepts string, Buffer, Uint8Array and ArrayBuffer without aliasing', () => {
  const v = new VFS();
  const bytes = Uint8Array.from([0, 1, 2, 127, 128, 254, 255, 10, 13]);
  v.writeFile('/u8', bytes);
  assert.deepEqual(v.readBuffer('/u8'), Buffer.from(bytes));
  const source = Buffer.from([9, 8, 7]);
  v.writeFile('/buf', source);
  source[0] = 99;
  assert.deepEqual(v.readBuffer('/buf'), Buffer.from([9, 8, 7]));
  v.writeFile('/ab', Uint8Array.from([4, 5, 6]).buffer);
  assert.deepEqual(v.readBuffer('/ab'), Buffer.from([4, 5, 6]));
  v.writeFile('/view', new DataView(Uint8Array.from([11, 12]).buffer, 0, 2));
  assert.deepEqual(v.readBuffer('/view'), Buffer.from([11, 12]));
  const returned = v.readBuffer('/u8');
  returned.fill(0);
  assert.deepEqual(v.readBuffer('/u8'), Buffer.from(bytes));
  for (const bad of [null, undefined, 42, true, {}, [1, 2]]) {
    expectCode(() => v.writeFile('/bad', bad), 'EINVAL');
  }
  assert.equal(v.exists('/bad'), false);
});

test('writeFile/appendFile: overwrite, append, create-if-missing and modified timestamps', () => {
  const now = makeClock(100);
  const v = new VFS({ now });
  v.writeFile('/f', 'one');
  assert.equal(v.readFile('/f', 'utf8'), 'one');
  assert.equal(v.stat('/f').modified, 100);
  now.set(105);
  v.writeFile('/f', 'two');
  assert.equal(v.readFile('/f', 'utf8'), 'two');
  assert.equal(v.stat('/f').modified, 105);
  now.set(110);
  v.appendFile('/f', '!');
  assert.equal(v.readFile('/f', 'utf8'), 'two!');
  assert.equal(v.stat('/f').modified, 110);
  now.set(115);
  v.appendFile('/created-by-append', 'fresh');
  assert.equal(v.readFile('/created-by-append', 'utf8'), 'fresh');
  assert.equal(v.stat('/created-by-append').modified, 115);
  v.appendFile('/f', Buffer.from([0, 255]));
  assert.deepEqual(v.readFile('/f'), Buffer.concat([Buffer.from('two!'), Buffer.from([0, 255])]));
  v.writeFile('/f', 'reset', { append: false });
  assert.equal(v.readFile('/f', 'utf8'), 'reset');
  now.set(120);
  v.appendFile('/f', '');
  assert.equal(v.stat('/f').modified, 120);
  v.writeFile('/f', 'r', { append: true });
  assert.equal(v.readFile('/f', 'utf8'), 'resetr');
});

test('writeFile: mode defaults/preservation, missing parent ENOENT, type conflicts and bad modes', () => {
  const v = new VFS();
  v.writeFile('/private.txt', 'secret', { mode: 0o600 });
  assert.equal(v.stat('/private.txt').mode, 0o600);
  v.writeFile('/private.txt', 'changed');
  assert.equal(v.stat('/private.txt').mode, 0o600);
  v.writeFile('/private.txt', 'changed', { mode: 0o640 });
  assert.equal(v.stat('/private.txt').mode, 0o640);
  assert.throws(() => v.writeFile('/no/parent.txt', 'x'), (error) => error.code === 'ENOENT' && error.path === '/no/parent.txt');
  assert.throws(() => v.writeFile('/private.txt/child', 'x'), (error) => error.code === 'ENOTDIR' && error.path === '/private.txt/child');
  v.mkdir('/dir');
  expectCode(() => v.writeFile('/dir', 'x'), 'EISDIR');
  expectCode(() => v.writeFile('/', 'x'), 'EISDIR');
  for (const mode of [-1, 1.5, 0o10000, '644', null]) {
    expectCode(() => v.writeFile('/bad-mode', 'x', { mode }), 'EINVAL');
  }
  expectCode(() => v.writeFile('/x', 'x', 'not-an-object'), 'EINVAL');
  expectCode(() => v.writeFile('/x', 'x', { encoding: 'not-real' }), 'EINVAL');
  assert.equal(v.exists('/x'), false);
});

test('touch: bumps modified, creates empty files, updates dirs, validates parents', () => {
  const now = makeClock(1000);
  const v = new VFS({ now });
  v.writeFile('/existing', 'abc', { mode: 0o640 });
  v.mkdir('/dir');
  now.set(1010);
  const touched = v.touch('/existing');
  assert.equal(touched.modified, 1010);
  assert.equal(v.readFile('/existing', 'utf8'), 'abc');
  assert.equal(v.stat('/existing').mode, 0o640);
  v.touch('/dir');
  assert.equal(v.stat('/dir').modified, 1010);
  const created = v.touch('/new-file');
  assert.deepEqual(created, { name: 'new-file', type: 'file', size: 0, modified: 1010, mode: 0o644 });
  assert.equal(v.readFile('/new-file', 'utf8'), '');
  now.set(1020);
  v.touch('/');
  assert.equal(v.stat('/').modified, 1020);
  expectCode(() => v.touch('/missing/child'), 'ENOENT');
  expectCode(() => v.touch('/existing/child'), 'ENOTDIR');
});

test('rm: files, empty dirs, recursive subtrees, force and boundary codes', () => {
  const now = makeClock(1);
  const v = new VFS({ now });
  v.mkdir('/d');
  v.writeFile('/d/a', 'a');
  v.writeFile('/f', 'f');
  expectCode(() => v.rm('/missing'), 'ENOENT');
  assert.equal(v.rm('/missing', { force: true }), false);
  assert.equal(v.rm('/f'), true);
  assert.equal(v.exists('/f'), false);
  now.set(2);
  expectCode(() => v.rm('/d'), 'ENOTEMPTY');
  assert.equal(v.exists('/d/a'), true);
  expectCode(() => v.rm('/d', { force: true }), 'ENOTEMPTY');
  assert.equal(v.rm('/d', { recursive: true }), true);
  assert.equal(v.exists('/d'), false);
  assert.equal(v.exists('/d/a'), false);
  assert.equal(v.rm('/d', { recursive: true, force: true }), false);
  v.mkdir('/only');
  assert.equal(v.rm('/only'), true);
  v.mkdir('/tree/leaf', { recursive: true });
  v.writeFile('/tree/leaf/file', 'x');
  assert.equal(v.rm('/tree', { recursive: true }), true);
  assert.equal(v.exists('/tree'), false);
  for (const opts of [{}, { recursive: true }, { force: true }, { recursive: true, force: true }]) {
    expectCode(() => v.rm('/', opts), 'EINVAL');
  }
  v.writeFile('/plain', 'x');
  expectCode(() => v.rm('/plain/child', { force: true }), 'ENOTDIR');
  assert.equal(v.exists('/plain'), true);
  assert.equal(v.rm('/plain'), true);
  assert.deepEqual(v.usage(), { files: 0, dirs: 1, bytes: 0 });
});

test('copy file: duplicates bytes/mode independently and validates source/destination', () => {
  const now = makeClock(100);
  const v = new VFS({ now });
  const payload = Buffer.from([0, 255, 1, 128, 64]);
  v.writeFile('/src.bin', payload, { mode: 0o600 });
  now.set(200);
  assert.equal(v.copy('/src.bin', '/dst.bin'), '/dst.bin');
  assert.deepEqual(v.readBuffer('/dst.bin'), payload);
  assert.equal(v.stat('/dst.bin').mode, 0o600);
  assert.equal(v.stat('/dst.bin').modified, 200);
  assert.equal(v.copy('/src.bin', '/fresh-copy', { overwrite: false }), '/fresh-copy');
  assert.deepEqual(v.readBuffer('/fresh-copy'), payload);
  v.writeFile('/dst.bin', 'changed');
  assert.deepEqual(v.readBuffer('/src.bin'), payload);
  v.writeFile('/src.bin', 'source changed');
  assert.equal(v.readFile('/dst.bin', 'utf8'), 'changed');
  now.set(300);
  v.writeFile('/target', 'old');
  assert.equal(v.copy('/src.bin', '/target'), '/target');
  assert.equal(v.readFile('/target', 'utf8'), 'source changed');
  assert.equal(v.stat('/target').modified, 300);
  expectCode(() => v.copy('/src.bin', '/target', { overwrite: false }), 'EEXIST');
  assert.equal(v.readFile('/target', 'utf8'), 'source changed');
  expectCode(() => v.copy('/nope', '/x'), 'ENOENT');
  expectCode(() => v.copy('/src.bin', '/src.bin'), 'EINVAL');
  expectCode(() => v.copy('/src.bin', '/no-parent/x'), 'ENOENT');
  v.mkdir('/dir');
  expectCode(() => v.copy('/src.bin', '/dir'), 'EISDIR');
  expectCode(() => v.copy('/dir', '/dircopy'), 'EISDIR');
  v.writeFile('/keep', 'orig');
  expectCode(() => v.copy('/src.bin', '/keep', { overwrite: false }), 'EEXIST');
  assert.equal(v.readFile('/keep', 'utf8'), 'orig');
  expectCode(() => v.copy('/src.bin', '/keep/child'), 'ENOTDIR');
});

test('copy directory recursively: nested files, empty dirs and independence', () => {
  const v = new VFS();
  v.mkdir('/tree/sub/deep', { recursive: true });
  v.mkdir('/tree/empty-dir');
  v.writeFile('/tree/root.txt', 'root');
  v.writeFile('/tree/sub/a.txt', 'alpha', { mode: 0o600 });
  v.writeFile('/tree/sub/deep/bytes.bin', Buffer.from([1, 2, 3, 255]));
  const before = shape(v, '/tree');
  assert.equal(v.copy('/tree', '/mirror', { recursive: true }), '/mirror');
  assert.deepEqual(shape(v, '/mirror'), before);
  assert.equal(v.isDir('/mirror/empty-dir'), true);
  assert.deepEqual(v.readdir('/mirror/empty-dir'), []);
  assert.equal(v.stat('/mirror/sub/a.txt').mode, 0o600);
  assert.deepEqual(v.readBuffer('/mirror/sub/deep/bytes.bin'), Buffer.from([1, 2, 3, 255]));
  assert.deepEqual(v.usage(), { files: 6, dirs: 9, bytes: 26 });
  v.writeFile('/mirror/sub/a.txt', 'mutated');
  assert.equal(v.readFile('/tree/sub/a.txt', 'utf8'), 'alpha');
  v.writeFile('/tree/root.txt', 'root-2');
  assert.equal(v.readFile('/mirror/root.txt', 'utf8'), 'root');
  v.mkdir('/empty-src');
  assert.equal(v.copy('/empty-src', '/empty-dst', { recursive: true }), '/empty-dst');
  assert.equal(v.isDir('/empty-dst'), true);
  assert.deepEqual(v.entries('/empty-dst'), []);
  assert.equal(v.copy('/tree', '/mirror2', { recursive: true, overwrite: false }), '/mirror2');
  assert.deepEqual(shape(v, '/mirror2'), shape(v, '/tree'));
});

test('copy directory: rejects self/descendant/ancestor destinations and missing parents', () => {
  const v = new VFS();
  v.mkdir('/tree/sub', { recursive: true });
  v.writeFile('/tree/sub/file.txt', 'x');
  v.writeFile('/file', 'plain');
  const before = JSON.stringify(v.snapshot());
  expectCode(() => v.copy('/tree', '/tree', { recursive: true }), 'EINVAL');
  expectCode(() => v.copy('/tree', '/tree/sub/copy', { recursive: true }), 'EINVAL');
  expectCode(() => v.copy('/tree/sub', '/tree', { recursive: true }), 'EINVAL');
  expectCode(() => v.copy('/tree', '/', { recursive: true }), 'EINVAL');
  expectCode(() => v.copy('/tree', '/no/such/dest', { recursive: true }), 'ENOENT');
  expectCode(() => v.copy('/tree', '/file', { recursive: true }), 'ENOTDIR');
  assert.equal(JSON.stringify(v.snapshot()), before);
  assert.equal(v.exists('/tree/sub/copy'), false);
});

test('copy directory merge: overwrites files, keeps unrelated entries, and is atomic on conflicts', () => {
  const v = new VFS();
  v.mkdir('/src/nested', { recursive: true });
  v.writeFile('/src/a.txt', 'new-a', { mode: 0o640 });
  v.writeFile('/src/b.txt', 'new-b');
  v.writeFile('/src/nested/c.txt', 'new-c');
  v.mkdir('/src/empty-in-src');
  v.mkdir('/dst/nested', { recursive: true });
  v.writeFile('/dst/a.txt', 'old-a');
  v.writeFile('/dst/keep.txt', 'keep');
  v.writeFile('/dst/nested/c.txt', 'old-c');
  v.writeFile('/dst/nested/keep2.txt', 'keep2');
  assert.equal(v.copy('/src', '/dst', { recursive: true }), '/dst');
  assert.equal(v.readFile('/dst/a.txt', 'utf8'), 'new-a');
  assert.equal(v.stat('/dst/a.txt').mode, 0o640);
  assert.equal(v.readFile('/dst/b.txt', 'utf8'), 'new-b');
  assert.equal(v.readFile('/dst/keep.txt', 'utf8'), 'keep');
  assert.equal(v.readFile('/dst/nested/c.txt', 'utf8'), 'new-c');
  assert.equal(v.readFile('/dst/nested/keep2.txt', 'utf8'), 'keep2');
  assert.equal(v.isDir('/dst/empty-in-src'), true);
  const frozen = JSON.stringify(v.snapshot());
  expectCode(() => v.copy('/src', '/dst', { recursive: true, overwrite: false }), 'EEXIST');
  assert.equal(JSON.stringify(v.snapshot()), frozen);
  v.rm('/dst/a.txt');
  v.mkdir('/dst/a.txt');
  v.writeFile('/dst/a.txt/inner', 'inner');
  const frozen1 = JSON.stringify(v.snapshot());
  expectCode(() => v.copy('/src', '/dst', { recursive: true }), 'EISDIR');
  assert.equal(JSON.stringify(v.snapshot()), frozen1);
  assert.equal(v.readFile('/dst/a.txt/inner', 'utf8'), 'inner');
  v.rm('/dst/a.txt', { recursive: true });
  v.rm('/dst/nested', { recursive: true });
  v.writeFile('/dst/nested', 'i am a file');
  const frozen2 = JSON.stringify(v.snapshot());
  expectCode(() => v.copy('/src', '/dst', { recursive: true }), 'ENOTDIR');
  assert.equal(JSON.stringify(v.snapshot()), frozen2);
  assert.equal(v.readFile('/dst/nested', 'utf8'), 'i am a file');
  assert.equal(v.readFile('/dst/b.txt', 'utf8'), 'new-b');
});

test('rename: moves files and directories, preserves the node timestamp and updates parents', () => {
  const now = makeClock(50);
  const v = new VFS({ now });
  v.mkdir('/dir');
  v.writeFile('/dir/x.txt', 'x');
  v.writeFile('/a.txt', 'alpha');
  const stamp = v.stat('/a.txt').modified;
  now.set(60);
  assert.equal(v.rename('/a.txt', '/b.txt'), '/b.txt');
  assert.equal(v.exists('/a.txt'), false);
  assert.equal(v.readFile('/b.txt', 'utf8'), 'alpha');
  assert.equal(v.stat('/b.txt').modified, stamp);
  assert.equal(v.stat('/').modified, 60);
  assert.equal(v.rename('/dir', '/moved'), '/moved');
  assert.equal(v.isDir('/moved'), true);
  assert.equal(v.readFile('/moved/x.txt', 'utf8'), 'x');
  assert.equal(v.exists('/dir'), false);
  assert.equal(v.rename('/b.txt', '/b.txt'), '/b.txt');
  assert.equal(v.readFile('/b.txt', 'utf8'), 'alpha');
  expectCode(() => v.rename('/ghost', '/x'), 'ENOENT');
  expectCode(() => v.rename('/b.txt', '/missing-parent/x'), 'ENOENT');
  assert.equal(v.exists('/b.txt'), true);
  v.writeFile('/file2', 'f2');
  expectCode(() => v.rename('/b.txt', '/file2/x'), 'ENOTDIR');
  assert.equal(v.exists('/b.txt'), true);
});

test('rename: replaces files and empty dirs, refuses non-empty dirs and type mismatches', () => {
  const v = new VFS();
  v.writeFile('/one', 'one');
  v.writeFile('/two', 'two');
  assert.equal(v.rename('/one', '/two'), '/two');
  assert.equal(v.exists('/one'), false);
  assert.equal(v.readFile('/two', 'utf8'), 'one');
  v.mkdir('/dir');
  v.writeFile('/dir/child', 'c');
  v.writeFile('/file', 'f');
  expectCode(() => v.rename('/file', '/dir'), 'EISDIR');
  expectCode(() => v.rename('/dir', '/file'), 'ENOTDIR');
  v.mkdir('/full');
  v.writeFile('/full/item', 'i');
  v.mkdir('/source-dir');
  v.writeFile('/source-dir/s', 's');
  expectCode(() => v.rename('/source-dir', '/full'), 'ENOTEMPTY');
  assert.equal(v.readdir('/source-dir').length, 1);
  assert.equal(v.readdir('/full').length, 1);
  v.mkdir('/empty-target');
  assert.equal(v.rename('/source-dir', '/empty-target'), '/empty-target');
  assert.equal(v.exists('/source-dir'), false);
  assert.equal(v.readFile('/empty-target/s', 'utf8'), 's');
  expectCode(() => v.rename('/', '/x'), 'EINVAL');
  expectCode(() => v.rename('/file', '/'), 'EINVAL');
  expectCode(() => v.rename('/dir', '/dir/sub'), 'EINVAL');
  expectCode(() => v.rename('/dir', '/dir/child/sub'), 'EINVAL');
  assert.equal(v.exists('/dir/child'), true);
  assert.equal(v.exists('/dir/sub'), false);
});

test('snapshot: JSON-serialisable, base64 binary data, empty dirs and metadata preserved', () => {
  const now = makeClock(700);
  const v = new VFS({ now });
  v.mkdir('/etc', { mode: 0o750 });
  v.writeFile('/etc/motd', 'welcome');
  v.mkdir('/var');
  v.mkdir('/empty/nested', { recursive: true });
  const allBytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  v.writeFile('/var/blob.bin', allBytes);
  v.writeFile('/unicode.txt', '星夜 ✦');
  v.writeFile('/zero.bin', Buffer.alloc(0));
  v.writeFile('/secret', 's', { mode: 0o600 });
  const snap = v.snapshot();
  assert.equal(snap.version, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(snap)), snap);
  assert.equal(snap.root.type, 'dir');
  assert.equal(snap.root.children.etc.mode, 0o750);
  assert.equal(snap.root.children.etc.children.motd.data, Buffer.from('welcome').toString('base64'));
  assert.equal(snap.root.children.var.children['blob.bin'].data, allBytes.toString('base64'));
  assert.deepEqual(snap.root.children.empty.children.nested.children, {});
  assert.equal(snap.root.children.empty.children.nested.type, 'dir');
  assert.equal(snap.root.children['zero.bin'].data, '');
  assert.ok(JSON.stringify(snap).includes(allBytes.toString('base64')));
  snap.root.children.etc.children.motd.data = Buffer.from('changed').toString('base64');
  assert.equal(v.readFile('/etc/motd', 'utf8'), 'welcome');
});

test('fromSnapshot: JSON round-trip is lossless and the clone is independent', () => {
  const v = new VFS({ now: () => 10 });
  v.mkdir('/etc', { mode: 0o750 });
  v.writeFile('/etc/motd', 'welcome');
  v.mkdir('/empty/deep', { recursive: true });
  v.mkdir('/opt');
  const blob = Buffer.from(Array.from({ length: 256 }, (_, i) => 255 - i));
  v.writeFile('/opt/data.bin', blob, { mode: 0o600 });
  v.writeFile('/opt/unicode.txt', '星夜 ✦');
  v.writeFile('/zero', '');
  const snap = v.snapshot();
  const before = JSON.stringify(snap);
  const text = JSON.stringify(snap);
  const fromText = VFS.fromSnapshot(text);
  assert.ok(fromText instanceof VFS);
  assert.deepEqual(fromText.snapshot(), snap);
  assert.equal(JSON.stringify(snap), before);
  assert.deepEqual(fromText.entries('/'), v.entries('/'));
  assert.deepEqual(fromText.usage(), v.usage());
  assert.deepEqual(fromText.readBuffer('/opt/data.bin'), blob);
  assert.equal(fromText.readFile('/opt/unicode.txt', 'utf8'), '星夜 ✦');
  assert.equal(fromText.stat('/etc').mode, 0o750);
  assert.equal(fromText.stat('/opt/data.bin').mode, 0o600);
  assert.equal(fromText.isDir('/empty/deep'), true);
  assert.deepEqual(fromText.readdir('/empty/deep'), []);
  assert.equal(fromText.stat('/etc/motd').modified, v.stat('/etc/motd').modified);
  fromText.writeFile('/new.txt', 'clone only');
  assert.equal(fromText.exists('/new.txt'), true);
  assert.equal(v.exists('/new.txt'), false);
  assert.deepEqual(v.snapshot(), snap);
  const fromObject = VFS.fromSnapshot(snap);
  assert.deepEqual(fromObject.snapshot(), snap);
  assert.equal(JSON.stringify(snap), before);
  const future = VFS.fromSnapshot(snap, { now: () => 4242 });
  future.writeFile('/future.txt', 'x');
  assert.equal(future.stat('/future.txt').modified, 4242);
  const minimal = VFS.fromSnapshot({ root: { type: 'dir', children: { a: { type: 'file', data: '' } } } });
  assert.equal(minimal.stat('/a').mode, 0o644);
  assert.equal(minimal.stat('/a').modified, 0);
  assert.equal(minimal.readFile('/a', 'utf8'), '');
});

test('fromSnapshot rejects malformed snapshots with descriptive EINVAL errors', () => {
  const valid = { version: 1, root: { type: 'dir', mode: 0o755, modified: 1, children: { f: { type: 'file', mode: 0o644, modified: 1, data: '' } } } };
  const clone = () => JSON.parse(JSON.stringify(valid));
  const check = (mutate) => {
    const snap = clone();
    mutate(snap);
    expectCode(() => VFS.fromSnapshot(snap), 'EINVAL');
  };
  for (const bad of [null, undefined, 42, [], 'not json', '{']) {
    expectCode(() => VFS.fromSnapshot(bad), 'EINVAL');
  }
  check((s) => { s.version = 2; });
  check((s) => { delete s.root; });
  check((s) => { s.root.type = 'file'; });
  check((s) => { s.root.children.f.type = 'link'; });
  check((s) => { s.root.children.f.mode = -1; });
  check((s) => { s.root.children.f.mode = 0o10000; });
  check((s) => { s.root.children.f.mode = '644'; });
  check((s) => { s.root.children.f.modified = 'yesterday'; });
  check((s) => { s.root.children.f.modified = Infinity; });
  check((s) => { delete s.root.children.f.data; });
  check((s) => { s.root.children.f.data = 'not base64!'; });
  check((s) => { s.root.children.f.data = 'abc'; });
  check((s) => { s.root.children.f.data = 'AAAA='; });
  check((s) => { s.root.children.f.data = 123; });
  check((s) => { s.root.children.f = null; });
  check((s) => { s.root.children.f = []; });
  check((s) => { s.root.children = []; });
  check((s) => { s.root.children = { 'bad/name': { type: 'dir' } }; });
  check((s) => { s.root.children = { '..': { type: 'dir' } }; });
  check((s) => { s.root.children = { '': { type: 'dir' } }; });
  const cyclic = { version: 1, root: { type: 'dir', mode: 0o755, modified: 1, children: {} } };
  cyclic.root.children.loop = cyclic.root;
  expectCode(() => VFS.fromSnapshot(cyclic), 'EINVAL');
  try {
    VFS.fromSnapshot({ version: 99, root: valid.root });
    assert.fail('should throw');
  } catch (error) {
    assert.equal(error.code, 'EINVAL');
    assert.match(error.message, /snapshot|version/i);
  }
});

test('fromSnapshot and snapshot cope with prototype-sensitive entry names', () => {
  const snapText = '{"version":1,"root":{"type":"dir","mode":493,"modified":1,"children":{"__proto__":{"type":"file","mode":420,"modified":1,"data":"c2FmZQ=="},"constructor":{"type":"dir","mode":493,"modified":1,"children":{}}}}}';
  const snap = JSON.parse(snapText);
  const v = VFS.fromSnapshot(snap);
  assert.equal(v.readFile('/__proto__', 'utf8'), 'safe');
  assert.equal(v.isDir('/constructor'), true);
  assert.equal(({}).safe, undefined);
  assert.equal(Object.prototype.safe, undefined);
  const back = v.snapshot();
  assert.ok(Object.prototype.hasOwnProperty.call(back.root.children, '__proto__'));
  assert.equal(back.root.children.__proto__.data, 'c2FmZQ==');
  const round = JSON.parse(JSON.stringify(back));
  assert.equal(round.root.children.__proto__.data, 'c2FmZQ==');
  const v2 = VFS.fromSnapshot(round);
  assert.equal(v2.readFile('/__proto__', 'utf8'), 'safe');
  assert.equal(({}).safe, undefined);
});

test('usage counts files, directories (including root) and exact file bytes', () => {
  const v = new VFS();
  assert.deepEqual(v.usage(), { files: 0, dirs: 1, bytes: 0 });
  v.mkdir('/a/b', { recursive: true });
  assert.deepEqual(v.usage(), { files: 0, dirs: 3, bytes: 0 });
  v.writeFile('/a/one.txt', '12345');
  v.writeFile('/a/b/two.bin', Buffer.from([1, 2, 3]));
  v.writeFile('/zero', '');
  assert.deepEqual(v.usage(), { files: 3, dirs: 3, bytes: 8 });
  v.appendFile('/a/one.txt', '678');
  assert.deepEqual(v.usage(), { files: 3, dirs: 3, bytes: 11 });
  v.copy('/a', '/a-copy', { recursive: true });
  assert.deepEqual(v.usage(), { files: 5, dirs: 5, bytes: 22 });
  v.rm('/a-copy', { recursive: true });
  assert.deepEqual(v.usage(), { files: 3, dirs: 3, bytes: 11 });
  v.rm('/zero');
  v.rm('/a/b/two.bin');
  assert.deepEqual(v.usage(), { files: 1, dirs: 3, bytes: 8 });
});

test('path escapes are rejected consistently by every VFS operation', () => {
  const v = new VFS();
  v.mkdir('/a');
  v.writeFile('/a/f', 'x');
  const before = JSON.stringify(v.snapshot());
  const calls = [
    () => v.stat('/a/../../x'),
    () => v.readFile('/../a'),
    () => v.readBuffer('/a/../../a/f'),
    () => v.writeFile('../x', 'x'),
    () => v.appendFile('/..', 'x'),
    () => v.mkdir('/a/../../d'),
    () => v.readdir('/..'),
    () => v.entries('/a/../..'),
    () => v.rm('/../a'),
    () => v.copy('/a/f', '/../../x'),
    () => v.rename('/a/f', '/../x'),
    () => v.touch('/../x'),
  ];
  for (const call of calls) expectCode(call, 'EINVAL');
  assert.equal(v.exists('../a'), false);
  assert.equal(v.isDir('../a'), false);
  assert.equal(v.isFile('../a'), false);
  assert.equal(JSON.stringify(v.snapshot()), before);
});
