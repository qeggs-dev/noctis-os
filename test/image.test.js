import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { VFS, VfsError } from '../src/kernel/vfs.js';
import {
  IMAGE_MAGIC,
  ImageError,
  createImage,
  serializeImage,
  parseImage,
  verifyImage,
  imageToVfs,
  stableStringify,
} from '../src/kernel/image.js';

const FIXED_TIME = '2026-01-02T03:04:05.000Z';
const FIXED_CLOCK = 1700000000000;

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Independent reference implementation of the stable snapshot JSON text. */
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map((key) => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function reverseKeys(value) {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).reverse()) out[key] = reverseKeys(value[key]);
    return out;
  }
  return value;
}

function makeSample(now = () => FIXED_CLOCK) {
  const v = new VFS({ now });
  v.mkdir('/etc', { mode: 0o755 });
  v.writeFile('/etc/motd', 'Welcome to NOCTIS', { mode: 0o644 });
  v.mkdir('/home/guest/docs', { recursive: true });
  v.writeFile('/home/guest/docs/readme.txt', '星夜 ✦ hello');
  v.mkdir('/var/empty/deep', { recursive: true });
  v.writeFile('/var/bytes.bin', Buffer.from(Array.from({ length: 256 }, (_, i) => i)));
  v.writeFile('/zero', Buffer.alloc(0));
  return v;
}

function makeImage(vfs, extra = {}) {
  return createImage(vfs, { label: 'seed', createdAt: FIXED_TIME, ...extra });
}

function expectImageError(fn, code, pattern) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof ImageError, 'expected an ImageError');
    assert.ok(error instanceof VfsError, 'ImageError should extend VfsError');
    assert.equal(error.name, 'ImageError');
    assert.equal(error.code, code);
    assert.ok(typeof error.message === 'string' && error.message.length > 0);
    assert.ok(error.message.includes(code), 'message should include its code');
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

test('stableStringify is deterministic, compact and independent of key order', () => {
  assert.equal(stableStringify({ b: 1, a: [2, { d: 4, c: 3 }] }), '{"a":[2,{"c":3,"d":4}],"b":1}');
  assert.equal(stableStringify({ z: 1, a: { y: 2, x: 3 } }), stableStringify({ a: { x: 3, y: 2 }, z: 1 }));
  assert.equal(stableStringify([3, 'x', true, null]), '[3,"x",true,null]');
  assert.equal(stableStringify({ a: undefined, b: 1 }), '{"b":1}');
  assert.equal(stableStringify('星夜 ✦'), JSON.stringify('星夜 ✦'));
  assert.equal(stableStringify(-0), '0');
  assert.throws(() => stableStringify(Number.NaN), (error) => error instanceof ImageError && error.code === 'EINVAL');
});

test('createImage emits the NOXFS/1 envelope with sha256 over the stable snapshot JSON', () => {
  const v = makeSample();
  const image = createImage(v, { label: '夜序 seed', createdAt: FIXED_TIME });
  assert.equal(IMAGE_MAGIC, 'NOXFS/1');
  assert.deepEqual(Object.keys(image), ['magic', 'label', 'createdAt', 'snapshot', 'sha256']);
  assert.equal(image.magic, 'NOXFS/1');
  assert.equal(image.label, '夜序 seed');
  assert.equal(image.createdAt, FIXED_TIME);
  assert.deepEqual(image.snapshot, v.snapshot());
  assert.match(image.sha256, /^[0-9a-f]{64}$/);
  assert.equal(image.sha256, sha256(canonical(image.snapshot)));
  assert.equal(sha256(stableStringify(image.snapshot)), image.sha256);
  const other = createImage(v, { label: 'other label', createdAt: '1999-12-31T23:59:59.000Z' });
  assert.equal(other.sha256, image.sha256);
  const defaults = createImage(v);
  assert.equal(defaults.label, 'noctis');
  assert.ok(!Number.isNaN(Date.parse(defaults.createdAt)));
  assert.equal(defaults.magic, 'NOXFS/1');
  assert.equal(defaults.sha256, image.sha256);
  assert.equal(createImage(v, { createdAt: new Date(FIXED_TIME) }).createdAt, FIXED_TIME);
  assert.equal(createImage(v, { createdAt: Date.parse(FIXED_TIME) }).createdAt, FIXED_TIME);
  expectImageError(() => createImage(null), 'EINVAL', /VFS/);
  expectImageError(() => createImage({}), 'EINVAL', /VFS/);
  expectImageError(() => createImage(v, null), 'EINVAL', /options/);
  expectImageError(() => createImage(v, { label: 42 }), 'EINVAL', /label/);
  expectImageError(() => createImage(v, { createdAt: '' }), 'EINVAL', /createdAt/);
  expectImageError(() => createImage(v, { createdAt: Number.NaN }), 'EINVAL', /createdAt/);
});

test('sha256 is invariant under JSON key insertion order and envelope formatting', () => {
  const v = makeSample();
  const image = makeImage(v);
  const reordered = reverseKeys(image.snapshot);
  assert.notEqual(JSON.stringify(reordered), JSON.stringify(image.snapshot));
  assert.equal(stableStringify(reordered), stableStringify(image.snapshot));
  assert.equal(sha256(canonical(reordered)), image.sha256);
  const compact = JSON.stringify({ sha256: image.sha256, snapshot: reordered, createdAt: image.createdAt, label: image.label, magic: image.magic });
  const parsed = parseImage(compact);
  assert.deepEqual(parsed.snapshot, image.snapshot);
  assert.deepEqual(parsed, image);
  const text = serializeImage(image);
  const crlf = String.fromCharCode(0xfeff) + text.split(String.fromCharCode(10)).join(String.fromCharCode(13, 10));
  assert.deepEqual(parseImage(crlf), image);
  assert.deepEqual(parseImage(Buffer.from(text, 'utf8')), image);
  assert.equal(verifyImage(crlf).ok, true);
});

test('serializeImage produces a deterministic pretty envelope and parseImage round-trips it', () => {
  const v = makeSample();
  const image = makeImage(v);
  const text = serializeImage(image);
  assert.equal(typeof text, 'string');
  assert.ok(text.endsWith(String.fromCharCode(10)));
  assert.ok(text.includes('  "magic": "NOXFS/1"'));
  assert.deepEqual(JSON.parse(text), image);
  const parsed = parseImage(text);
  assert.deepEqual(parsed, image);
  assert.deepEqual(Object.keys(parsed), ['magic', 'label', 'createdAt', 'snapshot', 'sha256']);
  assert.equal(serializeImage(parsed), text);
  const raw = JSON.parse(text);
  assert.equal(typeof raw.snapshot.root.children['var'].children['bytes.bin'].data, 'string');
  assert.equal(raw.snapshot.root.children['var'].children['bytes.bin'].data, v.readBuffer('/var/bytes.bin').toString('base64'));
  const report = verifyImage(text);
  assert.equal(report.ok, true);
  assert.deepEqual(report.image, image);
  assert.equal(report.magic, image.magic);
  assert.equal(report.label, image.label);
  assert.equal(report.createdAt, image.createdAt);
  assert.equal(report.sha256, image.sha256);
  assert.deepEqual(report.snapshot, image.snapshot);
});

test('tampering with a snapshot byte or checksum is rejected with a readable integrity error', () => {
  const v = makeSample();
  const image = makeImage(v);
  const text = serializeImage(image);
  const raw = JSON.parse(text);
  raw.snapshot.root.children.etc.children.motd.data = Buffer.from('PWNED').toString('base64');
  const tamperedText = serializeImage(raw);
  expectImageError(() => parseImage(tamperedText), 'EINTEGRITY', /sha256|integrity|mismatch/i);
  expectImageError(() => verifyImage(tamperedText), 'EINTEGRITY', /sha256|integrity|mismatch/i);
  expectImageError(() => imageToVfs(tamperedText), 'EINTEGRITY', /sha256|integrity|mismatch/i);
  const badSha = JSON.parse(text);
  badSha.sha256 = (badSha.sha256[0] === 'a' ? 'b' : 'a') + badSha.sha256.slice(1);
  expectImageError(() => parseImage(JSON.stringify(badSha)), 'EINTEGRITY', /sha256|integrity|mismatch/i);
  const removed = JSON.parse(text);
  delete removed.snapshot.root.children.etc.children.motd;
  expectImageError(() => parseImage(JSON.stringify(removed)), 'EINTEGRITY', /sha256|integrity|mismatch/i);
  expectImageError(() => parseImage(text.replace(image.sha256, '0'.repeat(64))), 'EINTEGRITY', /sha256|integrity|mismatch/i);
  assert.equal(parseImage(text).sha256, image.sha256);
  assert.equal(imageToVfs(text).readFile('/etc/motd', 'utf8'), 'Welcome to NOCTIS');
  assert.equal(imageToVfs(text).readFile('/etc/motd', 'utf8') === 'PWNED', false);
});

test('parseImage rejects malformed JSON and malformed envelopes with readable EINVAL errors', () => {
  for (const text of ['', 'not json', '{', 'null', '[]', '"text"', '42']) {
    expectImageError(() => parseImage(text), 'EINVAL', /image|JSON/i);
  }
  expectImageError(() => parseImage(123), 'EINVAL', /text/i);
  expectImageError(() => parseImage(null), 'EINVAL', /text/i);
  const image = makeImage(makeSample());
  const raw = JSON.parse(serializeImage(image));
  const clone = () => JSON.parse(JSON.stringify(raw));
  const cases = [
    ['missing magic', (o) => { delete o.magic; }, /magic/i],
    ['unsupported magic', (o) => { o.magic = 'NOXFS/2'; }, /magic/i],
    ['non-string magic', (o) => { o.magic = 1; }, /magic/i],
    ['missing label', (o) => { delete o.label; }, /label/i],
    ['non-string label', (o) => { o.label = 7; }, /label/i],
    ['empty createdAt', (o) => { o.createdAt = ''; }, /createdAt/i],
    ['missing createdAt', (o) => { delete o.createdAt; }, /createdAt/i],
    ['null snapshot', (o) => { o.snapshot = null; }, /snapshot/i],
    ['array snapshot', (o) => { o.snapshot = []; }, /snapshot/i],
    ['missing snapshot', (o) => { delete o.snapshot; }, /snapshot/i],
    ['short sha256', (o) => { o.sha256 = 'abc'; }, /sha256/i],
    ['uppercase sha256', (o) => { o.sha256 = 'A'.repeat(64); }, /sha256/i],
    ['missing sha256', (o) => { delete o.sha256; }, /sha256/i],
  ];
  for (const [name, mutate, pattern] of cases) {
    const object = clone();
    mutate(object);
    expectImageError(() => parseImage(JSON.stringify(object)), 'EINVAL', pattern);
    assert.ok(name.length > 0);
  }
});

test('parseImage rejects structurally invalid snapshots even when the sha256 matches', () => {
  const image = makeImage(makeSample());
  const freshImageFor = (snapshot) => ({
    magic: 'NOXFS/1',
    label: 'fixture',
    createdAt: FIXED_TIME,
    snapshot,
    sha256: sha256(canonical(snapshot)),
  });
  const badData = structuredClone(image.snapshot);
  badData.root.children.etc.children.motd.data = 'not base64!';
  expectImageError(() => parseImage(serializeImage(freshImageFor(badData))), 'EINVAL', /snapshot|base64/i);
  const badRoot = structuredClone(image.snapshot);
  badRoot.root.type = 'file';
  delete badRoot.root.children;
  badRoot.root.data = '';
  expectImageError(() => parseImage(serializeImage(freshImageFor(badRoot))), 'EINVAL', /snapshot|root/i);
  const badVersion = structuredClone(image.snapshot);
  badVersion.version = 2;
  expectImageError(() => parseImage(serializeImage(freshImageFor(badVersion))), 'EINVAL', /snapshot|version/i);
  const badName = structuredClone(image.snapshot);
  badName.root.children['bad/name'] = { type: 'dir' };
  expectImageError(() => parseImage(serializeImage(freshImageFor(badName))), 'EINVAL', /snapshot/i);
  const zeroMode = structuredClone(image.snapshot);
  zeroMode.root.children.etc.mode = -1;
  expectImageError(() => parseImage(serializeImage(freshImageFor(zeroMode))), 'EINVAL', /snapshot/i);
});

test('imageToVfs round-trips the snapshot byte-for-byte, preserving binary data and metadata', () => {
  const v = makeSample();
  const image = makeImage(v);
  const text = serializeImage(image);
  const rebuilt = imageToVfs(text);
  assert.ok(rebuilt instanceof VFS);
  assert.deepEqual(rebuilt.snapshot(), v.snapshot());
  assert.deepEqual(rebuilt.usage(), v.usage());
  assert.deepEqual(rebuilt.entries('/'), v.entries('/'));
  assert.equal(rebuilt.readFile('/etc/motd', 'utf8'), 'Welcome to NOCTIS');
  assert.equal(rebuilt.readFile('/home/guest/docs/readme.txt', 'utf8'), '星夜 ✦ hello');
  const bytes = rebuilt.readBuffer('/var/bytes.bin');
  assert.equal(bytes.length, 256);
  for (let i = 0; i < 256; i += 1) assert.equal(bytes[i], i);
  assert.deepEqual(bytes, v.readBuffer('/var/bytes.bin'));
  assert.equal(rebuilt.readBuffer('/zero').length, 0);
  assert.equal(rebuilt.isDir('/var/empty/deep'), true);
  assert.deepEqual(rebuilt.readdir('/var/empty/deep'), []);
  assert.equal(rebuilt.stat('/etc/motd').mode, 0o644);
  assert.equal(rebuilt.stat('/etc').mode, 0o755);
  assert.deepEqual(imageToVfs(serializeImage(createImage(rebuilt, { label: 'again', createdAt: FIXED_TIME }))).snapshot(), v.snapshot());
  rebuilt.writeFile('/after.txt', 'changed');
  assert.deepEqual(imageToVfs(text).snapshot(), v.snapshot());
  assert.equal(v.exists('/after.txt'), false);
});

test('images of an empty VFS and of empty directories round-trip without losing structure', () => {
  const empty = new VFS({ now: () => 5 });
  const emptyImage = createImage(empty, { label: 'empty', createdAt: FIXED_TIME });
  const emptyRebuilt = imageToVfs(serializeImage(emptyImage));
  assert.deepEqual(emptyRebuilt.snapshot(), empty.snapshot());
  assert.deepEqual(emptyRebuilt.usage(), { files: 0, dirs: 1, bytes: 0 });
  assert.deepEqual(emptyRebuilt.entries('/'), []);
  const v = new VFS({ now: () => 6 });
  v.mkdir('/only-empty');
  v.mkdir('/nested/empty/leaf', { recursive: true });
  const rebuilt = imageToVfs(serializeImage(createImage(v, { label: 'dirs', createdAt: FIXED_TIME })));
  assert.deepEqual(rebuilt.snapshot(), v.snapshot());
  assert.equal(rebuilt.isDir('/only-empty'), true);
  assert.deepEqual(rebuilt.readdir('/only-empty'), []);
  assert.equal(rebuilt.isDir('/nested/empty/leaf'), true);
  assert.deepEqual(rebuilt.readdir('/nested/empty/leaf'), []);
  assert.deepEqual(rebuilt.usage(), { files: 0, dirs: 5, bytes: 0 });
  const again = imageToVfs(serializeImage(createImage(rebuilt, { label: 'dirs2', createdAt: FIXED_TIME })));
  assert.deepEqual(again.snapshot(), v.snapshot());
});

test('sha256 changes whenever file content, mode, structure or a timestamp changes', () => {
  const base = makeSample();
  const baseline = makeImage(base).sha256;
  const later = () => FIXED_CLOCK + 500;
  const clone = () => VFS.fromSnapshot(base.snapshot(), { now: later });
  assert.equal(makeImage(clone()).sha256, baseline);
  const mutations = [
    (v) => v.writeFile('/etc/motd', 'changed content'),
    (v) => v.writeFile('/etc/motd', 'Welcome to NOCTIS', { mode: 0o600 }),
    (v) => v.mkdir('/new-empty'),
    (v) => v.touch('/etc/motd'),
    (v) => v.rename('/etc/motd', '/etc/motd2'),
    (v) => v.rm('/zero'),
    (v) => v.appendFile('/zero', Buffer.from([1])),
  ];
  for (const mutate of mutations) {
    const copy = clone();
    mutate(copy);
    assert.notEqual(makeImage(copy).sha256, baseline);
  }
});
