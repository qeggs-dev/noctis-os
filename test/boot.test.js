import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { promises as fsp } from 'node:fs';
import { boot, PACKAGE_ROOT, resolveBootPaths } from '../src/kernel/boot.js';
import { MemoryStorage } from '../src/kernel/storage.js';
import { verifyImage, parseImage } from '../src/kernel/image.js';

async function tempDir() {
  return await fsp.mkdtemp(path.join(os.tmpdir(), 'noctis-boot-'));
}

test('fresh boot verifies the seed, flushes to disk, and a second boot restores the VFS', async () => {
  const dir = await tempDir();
  const diskPath = path.join(dir, 'state', 'disk.noxfs');
  try {
    const a = await boot({ cwd: dir, diskPath, init: true });
    assert.equal(a.source, 'seed');
    assert.match(a.trace.join('\n'), /seed: verified NOXFS image/);
    assert.equal(a.kernel.initPid, 1);
    assert.equal(a.kernel.processes.get(1)?.name, 'init');
    assert.equal(a.kernel.vfs.exists('/home/guest/README.md'), true);

    a.kernel.vfs.writeFile('/home/guest/persisted.txt', 'kept across reboot\n');
    // init is resident: verify a short wait leaves it alive instead.
    assert.equal(a.kernel.processes.get(1).state, 'running');
    await a.flush();
    const diskText = await fsp.readFile(diskPath, 'utf8');
    const verified = verifyImage(diskText);
    assert.equal(verified.ok, true);
    assert.equal(verified.image.magic, 'NOXFS/1');
    assert.equal(a.kernel.vfs.readFile('/home/guest/persisted.txt', 'utf8'), 'kept across reboot\n');
    await a.shutdown();
    const diskAfter = await fsp.readFile(diskPath, 'utf8');
    assert.equal(verifyImage(diskAfter).ok, true);

    const b = await boot({ cwd: dir, diskPath, init: false });
    assert.equal(b.source, 'disk');
    assert.equal(b.kernel.vfs.readFile('/home/guest/persisted.txt', 'utf8'), 'kept across reboot\n');
    assert.match(b.trace.join('\n'), /disk: verified NOXFS image/);
    await b.shutdown();
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});

test('a corrupt disk is rejected loudly and fresh=true boots from seed instead', async () => {
  const dir = await tempDir();
  const diskPath = path.join(dir, 'disk.noxfs');
  try {
    await fsp.writeFile(diskPath, 'this is not a NOXFS image', 'utf8');
    await assert.rejects(() => boot({ cwd: dir, diskPath }), /persistent NOXFS disk is corrupt/);

    const fresh = await boot({ cwd: dir, diskPath, fresh: true, init: false });
    assert.equal(fresh.source, 'seed');
    assert.equal(fresh.kernel.vfs.exists('/home/guest/README.md'), true);
    await fresh.shutdown();
    assert.equal(verifyImage(await fsp.readFile(diskPath, 'utf8')).ok, true);
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});

test('tampering with the snapshot checksum is detected', async () => {
  const dir = await tempDir();
  const diskPath = path.join(dir, 'disk.noxfs');
  try {
    const a = await boot({ cwd: dir, diskPath, init: false });
    await a.shutdown();
    const text = await fsp.readFile(diskPath, 'utf8');
    const img = parseImage(text);
    const tampered = { ...img, snapshot: JSON.parse(JSON.stringify(img.snapshot)) };
    // flip a byte in a file node: stored sha256 must no longer match
    const target = tampered.snapshot.root.children.home.children.guest.children['README.md'];
    const raw = Buffer.from(target.data, 'base64');
    raw[0] = raw[0] ^ 1;
    target.data = raw.toString('base64');
    const bad = JSON.stringify(tampered);
    await fsp.writeFile(diskPath, bad, 'utf8');
    await assert.rejects(() => boot({ cwd: dir, diskPath }), /persistent NOXFS disk is corrupt.*sha256 mismatch/is);
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});

test('a missing seed image yields an actionable error', async () => {
  const dir = await tempDir();
  try {
    await assert.rejects(() => boot({ storage: new MemoryStorage(), fresh: true, seedPath: path.join(dir, 'nope.noxfs') }), /npm run build/);
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
});

test('injected now() advances kernel uptime without waiting for wall time', async () => {
  let clock = 1_700_000_000_000;
  const sys = await boot({ storage: new MemoryStorage(), fresh: true, init: false, now: () => clock });
  try {
    const first = sys.kernel.snapshot();
    clock += 12345;
    const second = sys.kernel.snapshot();
    assert.equal(first.clock.uptimeMs, 0);
    assert.equal(second.clock.uptimeMs, 12345);
    assert.equal(second.clock.now, new Date(clock).toISOString());
  } finally { await sys.shutdown(); }
});

test('resolveBootPaths and PACKAGE_ROOT are consistent', () => {
  const p = resolveBootPaths({ cwd: 'some-cwd' });
  assert.match(p.seedPath, /noctis[\\/]dist[\\/]noctis\.noxfs$/);
  assert.equal(PACKAGE_ROOT.endsWith('noctis'), true);
  assert.equal(p.diskPath, path.join('some-cwd', '.noctis', 'disk.noxfs'));
});
