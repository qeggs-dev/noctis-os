import { promises as fsp } from 'node:fs';
import path from 'node:path';

/** Atomic UTF-8 file backing for the persistent NOXFS disk image. */
export class FileStorage {
  constructor(filePath) {
    this.filePath = filePath;
    this.label = filePath;
  }

  async read() {
    try { return await fsp.readFile(this.filePath, 'utf8'); }
    catch (error) {
      if (error && error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async write(text) {
    await fsp.mkdir(path.dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + '.tmp-' + process.pid + '-' + Date.now();
    await fsp.writeFile(tmp, text, 'utf8');
    try {
      await fsp.rename(tmp, this.filePath);
    } catch (error) {
      // Windows can briefly refuse an overwrite; make one explicit replacement.
      if (error && (error.code === 'EPERM' || error.code === 'EEXIST' || error.code === 'EACCES')) {
        try { await fsp.rm(this.filePath, { force: true }); } catch { /* ignore */ }
        await fsp.rename(tmp, this.filePath);
      } else {
        await fsp.rm(tmp, { force: true });
        throw error;
      }
    }
  }
}

/** In-memory storage used by tests and ephemeral boots. */
export class MemoryStorage {
  constructor(initial = null) { this.text = initial; this.label = 'memory'; }
  async read() { return this.text; }
  async write(text) { this.text = text; }
}
