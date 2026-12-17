#!/usr/bin/env node
/**
 * Build dist/noctis.noxfs from system/.
 *
 * Usage: node tools/build-image.mjs [--out path] [--label label]
 * The builder is deterministic: pass SOURCE_DATE_EPOCH (seconds) or rely on the
 * fixed default epoch so repeated builds create identical bytes.
 */
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { VFS } from '../src/kernel/vfs.js';
import { createImage, serializeImage, verifyImage } from '../src/kernel/image.js';

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_EPOCH_MS = Date.parse('2026-12-18T00:00:00.000Z');

async function copyTreeToVfs(vfs, hostDir, vfsDir) {
  await fsp.mkdir(hostDir, { recursive: true });
  const entries = await fsp.readdir(hostDir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const from = path.join(hostDir, entry.name);
    const to = vfsDir === '/' ? '/' + entry.name : vfsDir + '/' + entry.name;
    if (entry.isDirectory()) {
      if (!vfs.exists(to)) vfs.mkdir(to);
      await copyTreeToVfs(vfs, from, to);
    } else if (entry.isFile()) {
      vfs.writeFile(to, await fsp.readFile(from));
    }
  }
}

export async function buildSeedVfs({ root = PACKAGE_ROOT, now = () => DEFAULT_EPOCH_MS } = {}) {
  const vfs = new VFS({ now });
  for (const dir of ['/', '/etc', '/home', '/home/guest', '/home/guest/demos', '/home/guest/notes', '/home/guest/bin', '/system', '/system/bin', '/proc', '/tmp', '/var', '/var/log', '/www']) {
    try { vfs.mkdir(dir, { recursive: true }); } catch { /* exists */ }
  }
  await copyTreeToVfs(vfs, path.join(root, 'system'), '/');
  return vfs;
}

export async function buildImage({ root = PACKAGE_ROOT, out = path.join(root, 'dist', 'noctis.noxfs'), label = 'NOCTIS 0.1.0 seed', now = () => DEFAULT_EPOCH_MS } = {}) {
  const vfs = await buildSeedVfs({ root, now });
  const image = createImage(vfs, { label, createdAt: new Date(now()).toISOString() });
  const text = serializeImage(image);
  const parsed = verifyImage(text);
  if (!parsed.ok) throw new Error('built image failed verification');
  await fsp.mkdir(path.dirname(out), { recursive: true });
  await fsp.writeFile(out, text, 'utf8');
  const usage = vfs.usage();
  return { out, text, bytes: Buffer.byteLength(text, 'utf8'), sha256: image.sha256, usage, image };
}

export function parseBuildArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') opts.out = path.resolve(argv[++i]);
    else if (argv[i] === '--label') opts.label = argv[++i];
    else if (argv[i] === '--help') opts.help = true;
  }
  return opts;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const args = parseBuildArgs(process.argv.slice(2));
  if (args.help) {
    console.log('usage: node tools/build-image.mjs [--out path] [--label label]');
    process.exit(0);
  }
  const epoch = process.env.SOURCE_DATE_EPOCH ? Number(process.env.SOURCE_DATE_EPOCH) * 1000 : DEFAULT_EPOCH_MS;
  const result = await buildImage({ root: PACKAGE_ROOT, out: args.out || path.join(PACKAGE_ROOT, 'dist', 'noctis.noxfs'), label: args.label || 'NOCTIS 0.1.0 seed', now: () => epoch });
  console.log('NOXFS seed image written: ' + path.relative(PACKAGE_ROOT, result.out));
  console.log('  ' + result.bytes + ' bytes · ' + result.usage.files + ' files · ' + result.usage.dirs + ' dirs · ' + result.usage.bytes + ' payload bytes');
  console.log('  snapshot sha256 ' + result.sha256);
}
