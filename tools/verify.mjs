#!/usr/bin/env node
/**
 * One-command verification for NOCTIS.
 * Usage: node tools/verify.mjs [--offline] [--no-browser]
 */
import { spawnSync } from 'node:child_process';
import { promises as fsp, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSeedVfs, DEFAULT_EPOCH_MS } from './build-image.mjs';
import { createImage, verifyImage } from '../src/kernel/image.js';
import { NetworkSubsystem } from '../src/kernel/net.js';
import { scanPublic } from './check-public.mjs';
import { findBrowser } from './cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const node = process.execPath;
const args = new Set(process.argv.slice(2));
const offline = args.has('--offline');
const noBrowser = args.has('--no-browser');
const results = [];

function clip(text, max = 240) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}
function record(name, status, detail) { results.push({ name, status, detail }); }
function pass(name, detail) { record(name, 'PASS', detail); }
function fail(name, detail) { record(name, 'FAIL', detail); }
function skip(name, detail) { record(name, 'SKIP', detail); }
function runNode(nodeArgs, extra = {}) {
  return spawnSync(node, nodeArgs, { cwd: ROOT, encoding: 'utf8', timeout: 240000, maxBuffer: 30 * 1024 * 1024, ...extra });
}

// 1. Seed image integrity and reproducibility
try {
  const seedText = await fsp.readFile(path.join(ROOT, 'dist', 'noctis.noxfs'), 'utf8');
  const verified = verifyImage(seedText);
  const vfs = await buildSeedVfs();
  const rebuilt = createImage(vfs, { label: 'NOCTIS 0.1.0 seed', createdAt: new Date(DEFAULT_EPOCH_MS).toISOString() });
  if (!verified.ok) throw new Error('verifyImage returned not ok');
  if (rebuilt.sha256 !== verified.sha256) throw new Error('seed image is stale: run npm run build (sha differs from system/ tree)');
  const usage = vfs.usage();
  pass('seed image', 'NOXFS/1 verified; sha256 matches deterministic rebuild; ' + usage.files + ' files, ' + usage.dirs + ' dirs, ' + usage.bytes + ' bytes payload');
} catch (error) { fail('seed image', clip(error.message || error)); }

// 2. Full unit and integration test suite
try {
  const started = Date.now();
  const run = runNode(['--test', '--test-isolation=none']);
  const out = (run.stdout || '') + '\n' + (run.stderr || '');
  const m = out.match(/tests (\d+)[\s\S]*?pass (\d+)[\s\S]*?fail (\d+)/);
  if (run.status !== 0) fail('test suite', 'exit ' + run.status + ' · ' + clip(out.slice(-700), 700));
  else if (!m) fail('test suite', 'could not parse test summary');
  else if (Number(m[3]) !== 0) fail('test suite', m[1] + ' tests, ' + m[2] + ' passed, ' + m[3] + ' failed');
  else pass('test suite', m[1] + ' tests passed, 0 failed (' + ((Date.now() - started) / 1000).toFixed(1) + 's)');
} catch (error) { fail('test suite', clip(error.message || error)); }

// 3. CLI smoke, persistence across two real boot processes
let tempDir = null;
try {
  tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'noctis-verify-'));
  const disk = path.join(tempDir, 'disk.noxfs');
  const first = runNode(['bin/noctis.js', '--no-color', '--quiet', '--fresh', '--disk', disk, '--cmd', 'echo verify > /home/guest/verify.txt', '--cmd', 'sysinfo']);
  if (first.status !== 0 || !first.stdout.includes('NOCTIS 0.1.0')) throw new Error('first CLI boot failed: ' + clip(first.stderr || first.stdout, 300));
  const second = runNode(['bin/noctis.js', '--no-color', '--quiet', '--disk', disk, '--cmd', 'cat /home/guest/verify.txt']);
  if (second.status !== 0 || second.stdout.trim() !== 'verify') throw new Error('second boot did not restore persisted VFS: ' + clip(second.stdout + second.stderr, 300));
  pass('CLI + persistence', 'boot → command → flush → second boot restored /home/guest/verify.txt');
} catch (error) { fail('CLI + persistence', clip(error.message || error)); }

// 4. Run the concurrency showcase via the CLI
try {
  const disk = path.join(tempDir || os.tmpdir(), 'demo-disk.noxfs');
  const run = runNode(['bin/noctis.js', '--no-color', '--quiet', '--fresh', '--disk', disk, 'run', '/home/guest/demos/concurrency.js']);
  const out = run.stdout || '';
  if (run.status !== 0 || !out.includes('all three concurrency levels exercised.')) throw new Error('demo failed: ' + clip(out.slice(-500) + run.stderr, 500));
  if (!out.includes('sharedTotal=4') || !out.includes('A1 → B1 → C1')) throw new Error('demo output did not show all three concurrency classes');
  pass('concurrency demo', 'CLI run exited 0: coroutine round-robin, 4 threads sharedTotal=4, child processes alpha/beta code 0');
} catch (error) { fail('concurrency demo', clip(error.message || error)); }

// 5. External network (real DNS + HTTPS)
if (offline) skip('external network', 'skipped by --offline');
else {
  const net = new NetworkSubsystem();
  try {
    const res = await net.httpRequest('https://example.com', { timeoutMs: 20000 });
    if (!res || res.status !== 200 || !/Example Domain/i.test(res.bodyText)) throw new Error('unexpected response: status ' + (res && res.status));
    pass('external network', 'DNS + HTTPS GET https://example.com → HTTP 200, ' + res.bytes + ' bytes in ' + res.elapsedMs + ' ms');
  } catch (error) { fail('external network', clip(error.message || error, 400)); }
  finally { try { await net.closeAll(); } catch { /* ignore */ } }
}

// 6. Public-safety scan
try {
  const scan = await scanPublic(ROOT);
  if (!scan.ok) {
    for (const f of scan.findings.slice(0, 8)) console.error('  ' + f.file + ':' + f.line + ' [' + f.rule + '] ' + f.excerpt);
    fail('public scan', scan.findings.length + ' finding(s); run node tools/check-public.mjs');
  } else pass('public scan', scan.filesScanned + ' text files checked; no host-local paths, private IPs or identifiers');
} catch (error) { fail('public scan', clip(error.message || error)); }

// 7. Optional browser UI verification
if (noBrowser) skip('browser UI', 'skipped by --no-browser');
else {
  const candidate = (await findBrowser()).find((p) => existsSync(p));
  if (!candidate) skip('browser UI', 'no Edge/Chrome found; set NOCTIS_BROWSER to run it');
  else {
    try {
      const before = Date.now();
      const run = runNode(['tools/ui-verify.mjs', ...(offline ? ['--no-external'] : [])]);
      if (run.status !== 0) throw new Error(clip(run.stderr || run.stdout, 700));
      const parsed = JSON.parse(run.stdout.slice(run.stdout.indexOf('{')));
      if (!parsed.ok) throw new Error('ui verification JSON ok=false');
      pass('browser UI', parsed.checks.length + ' checks passed: live telemetry, shell, concurrency demo' + (offline ? '' : ', external fetch') + ', tab switch, 390px mobile, zero console errors; screenshots refreshed (' + ((Date.now() - before) / 1000).toFixed(1) + 's)');
    } catch (error) { fail('browser UI', clip(error.message || error, 500)); }
  }
}

if (tempDir) { try { await fsp.rm(tempDir, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ } }

const width = Math.max(...results.map((r) => r.name.length), 4);
console.log('');
console.log('NOCTIS verify');
for (const r of results) console.log('  [' + r.status + '] ' + r.name.padEnd(width) + '  ' + r.detail);
const passed = results.filter((r) => r.status === 'PASS').length;
const failed = results.filter((r) => r.status === 'FAIL').length;
const skipped = results.filter((r) => r.status === 'SKIP').length;
console.log('');
console.log('Summary: ' + passed + ' passed, ' + failed + ' failed, ' + skipped + ' skipped');
if (failed > 0) process.exitCode = 1;
