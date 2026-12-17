import { boot } from '../src/kernel/boot.js';
import { MemoryStorage } from '../src/kernel/storage.js';
import { ShellSession } from '../src/shell/shell.js';

export async function bootForTest({ init = false, now, storage = new MemoryStorage() } = {}) {
  return await boot({ storage, fresh: true, cwd: process.cwd(), init, now });
}

export function makeShell(kernel, options = {}) {
  return new ShellSession(kernel, { color: false, tty: false, cwd: '/home/guest', ...options });
}

export async function waitUntil(predicate, { timeout = 2000, interval = 5 } = {}) {
  const start = Date.now();
  while (!(await predicate())) {
    if (Date.now() - start > timeout) throw new Error('waitUntil timed out after ' + timeout + 'ms');
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}

export async function shutdownAll(...systems) {
  for (const system of systems) {
    try { await system.shutdown(); } catch { /* test cleanup */ }
  }
}
