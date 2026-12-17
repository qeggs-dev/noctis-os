import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { VFS } from './vfs.js';
import { imageToVfs, verifyImage, createImage, serializeImage } from './image.js';
import { Kernel, defaultEnvironment } from './kernel.js';
import { FileStorage } from './storage.js';
import { VERSION } from '../version.js';

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function resolveBootPaths({ cwd = process.cwd(), root = PACKAGE_ROOT, seedPath, diskPath } = {}) {
  return {
    root,
    seedPath: seedPath || path.join(root, 'dist', 'noctis.noxfs'),
    diskPath: diskPath || path.join(cwd, '.noctis', 'disk.noxfs'),
  };
}

function safeRead(vfs, filePath, fallback = '') {
  try { return vfs.readFile(filePath, 'utf8'); } catch { return fallback; }
}

function oneLine(error) {
  return String(error && error.message ? error.message : error).split('\n')[0];
}

/**
 * Boot a NOCTIS kernel.
 *
 * Precedence is explicit: an existing persistent disk wins; otherwise the
 * seed image is mounted. fresh=true ignores the persistent disk.
 * Corrupt data is never silently discarded.
 */
export async function boot(options = {}) {
  const cwd = options.cwd || process.cwd();
  const paths = resolveBootPaths({ cwd, root: options.root, seedPath: options.seedPath, diskPath: options.diskPath });
  const storage = options.storage || new FileStorage(paths.diskPath);
  const now = options.now || Date.now;
  const trace = [];
  const addTrace = (text) => trace.push(text);
  addTrace('NOCTIS bootloader ' + VERSION + '  /  firmware: Node.js ' + process.version);

  let vfs = null;
  let source = 'seed';
  let imageLabel = 'seed';
  let diskText = null;
  if (!options.fresh) {
    try { diskText = await storage.read(); } catch (error) { throw new Error('could not read persistent disk: ' + oneLine(error)); }
  }
  if (diskText !== null && diskText !== undefined) {
    try {
      const check = verifyImage(diskText);
      if (check && check.ok === false) throw new Error(check.reason || check.error || 'integrity check failed');
      vfs = imageToVfs(diskText);
      source = 'disk';
      imageLabel = (check && check.image && check.image.label) || 'persistent disk';
      addTrace('disk: verified NOXFS image, label=' + imageLabel);
    } catch (error) {
      throw new Error('persistent NOXFS disk is corrupt (' + oneLine(error) + '). Re-run with --fresh to boot from the read-only seed.');
    }
  } else {
    let seedText = null;
    try { seedText = await fsp.readFile(paths.seedPath, 'utf8'); }
    catch (error) {
      if (error && error.code !== 'ENOENT') throw error;
      throw new Error('seed image not found: ' + path.relative(paths.root, paths.seedPath) + '. Run "npm run build" to create it.');
    }
    try {
      const check = verifyImage(seedText);
      if (check && check.ok === false) throw new Error(check.reason || check.error || 'integrity check failed');
      vfs = imageToVfs(seedText);
      imageLabel = (check && check.image && check.image.label) || 'seed';
      addTrace('seed: verified NOXFS image, label=' + imageLabel);
    } catch (error) {
      throw new Error('seed NOXFS image is invalid: ' + oneLine(error));
    }
  }

  let usage = { files: 0, dirs: 0, bytes: 0 };
  try { usage = vfs.usage(); } catch { /* optional summary */ }
  addTrace('vfs: mounted / (' + (usage.files ?? 0) + ' files, ' + (usage.dirs ?? 0) + ' dirs, ' + (usage.bytes ?? 0) + ' bytes)');

  const hostname = options.hostname || String(safeRead(vfs, '/etc/hostname', 'noctis')).trim() || 'noctis';
  const username = options.username || 'guest';

  const kernel = new Kernel({
    vfs, now, hostname, username,
    network: options.network,
  });
  for (const line of trace) kernel.events.info('boot', line);

  await kernel.start({ init: options.init !== false });
  addTrace('kernel: ' + kernel.identity.name + ' ' + kernel.identity.version + ' (' + kernel.identity.kernel + ')');
  if (kernel.initPid !== null) addTrace('init: PID ' + kernel.initPid + ' /etc/init.js');
  addTrace('net: NetworkSubsystem ready');
  kernel.events.info('boot', 'boot complete');

  let bootCount = 0;
  let lastWritten = null;
  async function flush() {
    const image = createImage(vfs, { label: 'NOCTIS persistent disk', createdAt: now() });
    const text = serializeImage(image);
    await storage.write(text);
    lastWritten = text.length;
    bootCount += 1;
    kernel.events.info('disk', 'flushed ' + text.length + ' bytes to persistent disk');
    return text.length;
  }

  async function shutdown() {
    await kernel.shutdown();
    await flush();
  }

  return {
    kernel, storage, trace, paths, source, imageLabel, usage,
    flush, shutdown,
    get lastWritten() { return lastWritten; },
    get bootCount() { return bootCount; },
  };
}
