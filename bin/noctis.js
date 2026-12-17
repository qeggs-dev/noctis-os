#!/usr/bin/env node
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import * as readline from 'node:readline';
import { boot, PACKAGE_ROOT } from '../src/kernel/boot.js';
import { ShellSession } from '../src/shell/shell.js';
import { defaultEnvironment } from '../src/kernel/kernel.js';
import { startDashboard } from '../src/dashboard/server.js';
import { joinPath } from '../src/kernel/vfs.js';
import { VERSION } from '../src/version.js';
import { ANSI, paint } from '../src/shell/format.js';

const HELP_TEXT = [
  'NOCTIS / 夜序 — a JavaScript-native operating system',
  '',
  'Usage:',
  '  node bin/noctis.js [options]                    interactive shell',
  '  node bin/noctis.js --cmd "command" [--cmd ...]  run shell commands and exit',
  '  node bin/noctis.js run <file.js> [args...]      run a JS program as a process',
  '  node bin/noctis.js demo <concurrency|net>       run a built-in showcase',
  '  node bin/noctis.js serve [--port N] [--host A] open the optional control room',
  '',
  'Options:',
  '  --disk <path>     persistent NOXFS disk (default ./.noctis/disk.noxfs)',
  '  --seed <path>     seed image (default dist/noctis.noxfs)',
  '  --fresh           ignore the persistent disk and boot from the seed',
  '  --quiet           suppress the boot banner and boot trace',
  '  --no-color        disable ANSI colour (also honours NO_COLOR)',
  '  --version         print version',
  '  --help            print this help',
  '',
  'Examples:',
  '  node bin/noctis.js --fresh',
  '  node bin/noctis.js --cmd "uname -a" --cmd "ps"',
  '  node bin/noctis.js run /home/guest/demos/concurrency.js',
  '  node bin/noctis.js run /home/guest/demos/net-tour.js',
  '  node bin/noctis.js serve --port 7341',
  ''
].join('\n');

function readValue(argv, i, flag) {
  const value = argv[i + 1];
  if (value === undefined) throw new Error('missing value for ' + flag);
  return value;
}

function parseCli(argv) {
  const o = {
    command: null, args: [], commands: [], disk: null, seed: null,
    fresh: false, quiet: false, color: null, port: null, host: null,
    help: false, version: false,
  };
  let i = 0;
  while (i < argv.length) {
    const token = argv[i];
    if (o.command === 'run' || o.command === 'demo') { o.args = argv.slice(i); break; }
    if (token === '--cmd' || token === '-c') { o.commands.push(readValue(argv, i, token)); i += 2; continue; }
    if (token === '--disk') { o.disk = readValue(argv, i, token); i += 2; continue; }
    if (token === '--seed') { o.seed = readValue(argv, i, token); i += 2; continue; }
    if (token === '--port' || token === '-p') { o.port = Number(readValue(argv, i, token)); i += 2; continue; }
    if (token === '--host') { o.host = readValue(argv, i, token); i += 2; continue; }
    if (token === '--fresh') { o.fresh = true; i += 1; continue; }
    if (token === '--quiet' || token === '--no-banner') { o.quiet = true; i += 1; continue; }
    if (token === '--no-color') { o.color = false; i += 1; continue; }
    if (token === '--help' || token === '-h') { o.help = true; i += 1; continue; }
    if (token === '--version' || token === '-v') { o.version = true; i += 1; continue; }
    if (token.startsWith('-')) throw new Error('unknown option: ' + token);
    if (o.command === null) {
      o.command = token; i += 1;
      if (token === 'run') { o.args = argv.slice(i); break; }
      if (token === 'demo') { o.args = argv.slice(i); break; }
      continue;
    }
    throw new Error('unexpected argument: ' + token);
  }
  return o;
}

function useColor(o) {
  if (o.color !== null) return o.color;
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return false;
  return Boolean(process.stdout.isTTY);
}

function printBanner(system, color) {
  const p = (s) => process.stdout.write(s + '\n');
  p('');
  p('  ' + paint(color, ANSI.bold, 'NOCTIS') + paint(color, ANSI.dim, ' / 夜序') + '  ' + paint(color, ANSI.cyan, 'v' + VERSION));
  p('  ' + paint(color, ANSI.dim, 'a JavaScript-native operating system — the night is a computer.'));
  p('');
  for (const line of system.trace) p('  ' + paint(color, ANSI.green, '✓') + ' ' + line);
  p('');
}

async function printMotd(system, shell, color) {
  try { process.stdout.write(system.kernel.vfs.readFile('/etc/motd', 'utf8')); }
  catch { /* optional */ }
  process.stdout.write(paint(color, ANSI.dim, '  session: ' + shell.user + '@' + system.kernel.hostname + ' · PID 1 init is live · type "help" for commands') + '\n\n');
}

function writeResult(result, stdout = process.stdout, stderr = process.stderr) {
  if (result.stdout) stdout.write(result.stdout);
  if (result.stderr) stderr.write(result.stderr);
}

async function makeBoot(o) {
  return await boot({
    cwd: process.cwd(),
    diskPath: o.disk ? path.resolve(process.cwd(), o.disk) : undefined,
    seedPath: o.seed ? path.resolve(process.cwd(), o.seed) : undefined,
    fresh: o.fresh,
  });
}

async function finish(system, exitCode) {
  try { await system.shutdown(); } catch (error) { process.stderr.write('NOCTIS: shutdown flush failed: ' + (error.message || String(error)) + '\n'); process.exitCode = 1; }
  if (exitCode !== undefined) process.exitCode = exitCode;
}

async function runCommands(o) {
  const color = useColor(o);
  let system;
  try { system = await makeBoot(o); }
  catch (error) { process.stderr.write('NOCTIS boot failed: ' + (error.message || String(error)) + '\n'); process.exitCode = 1; return; }
  if (!o.quiet) printBanner(system, color);
  const shell = new ShellSession(system.kernel, { color, tty: false });
  let last = 0;
  for (const command of o.commands) {
    const result = await shell.execute(command);
    writeResult(result);
    last = result.exitCode;
    if (shell.exiting) break;
  }
  await finish(system, shell.exitCode ?? last);
}

async function interactive(o) {
  const color = useColor(o);
  let system;
  try { system = await makeBoot(o); }
  catch (error) { process.stderr.write('NOCTIS boot failed: ' + (error.message || String(error)) + '\n'); process.exitCode = 1; return; }
  if (!o.quiet) printBanner(system, color);
  const shell = new ShellSession(system.kernel, { color, tty: Boolean(process.stdout.isTTY), cwd: '/home/guest' });
  shell.liveWrite = (chunk, stream) => (stream === 'stderr' ? process.stderr : process.stdout).write(chunk);
  if (!o.quiet) await printMotd(system, shell, color);

  const terminal = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal, prompt: shell.prompt });
  if (terminal) rl.on('SIGINT', () => { process.stdout.write('\n'); rl.close(); });
  const iterator = rl[Symbol.asyncIterator]();
  let closed = false;
  while (!closed) {
    if (terminal) { rl.setPrompt(shell.prompt); rl.prompt(); }
    let next;
    try { next = await iterator.next(); } catch { break; }
    if (next.done) break;
    const result = await shell.execute(next.value);
    writeResult(result);
    if (shell.exiting) { closed = true; rl.close(); break; }
  }
  try { rl.close(); } catch { /* already closed */ }
  process.stdout.write('\n' + paint(color, ANSI.dim, 'NOCTIS · flushing NOXFS disk and closing sockets…') + '\n');
  await finish(system, shell.exitCode ?? 0);
}

async function runFile(o) {
  const scriptArg = o.args[0];
  if (!scriptArg) { process.stderr.write('usage: node bin/noctis.js [options] run <file.js> [args...]\n'); process.exitCode = 2; return; }
  const scriptArgs = o.args.slice(1);
  const color = useColor(o);
  let system;
  try { system = await makeBoot(o); }
  catch (error) { process.stderr.write('NOCTIS boot failed: ' + (error.message || String(error)) + '\n'); process.exitCode = 1; return; }
  if (!o.quiet) printBanner(system, color);
  const kernel = system.kernel;
  const env = defaultEnvironment(kernel.hostname, kernel.username);

  let vfsPath;
  try { vfsPath = joinPath('/home/guest', scriptArg); }
  catch (error) { process.stderr.write('NOCTIS run: ' + (error.message || String(error)) + '\n'); await finish(system, 2); return; }

  let spawnOptions;
  if (kernel.vfs.isFile(vfsPath)) {
    spawnOptions = { script: vfsPath, args: scriptArgs, cwd: '/home/guest', env, ppid: 1 };
  } else {
    // Convenience for developers: a host JS file can be run from the shell too; it still runs in the VM sandbox.
    const hostPath = path.resolve(process.cwd(), scriptArg);
    let source;
    try { source = await fsp.readFile(hostPath, 'utf8'); }
    catch {
      process.stderr.write('NOCTIS run: ' + scriptArg + ' is not a VFS program or a readable host file\n');
      await finish(system, 2); return;
    }
    spawnOptions = { source, filename: path.basename(hostPath), name: path.basename(hostPath), args: scriptArgs, cwd: '/home/guest', env, ppid: 1 };
  }
  spawnOptions.io = { stdout: (s) => process.stdout.write(s), stderr: (s) => process.stderr.write(s) };

  let proc;
  try { proc = kernel.processes.spawn(spawnOptions); }
  catch (error) { process.stderr.write('NOCTIS run: ' + (error.message || String(error)) + '\n'); await finish(system, 1); return; }
  const snapshot = await kernel.processes.wait(proc.pid);
  if (snapshot.state === 'failed' && snapshot.error) {
    let message = String(snapshot.error).split(PACKAGE_ROOT).join('<noctis>');
    process.stderr.write(message + (message.endsWith('\n') ? '' : '\n'));
  }
  await finish(system, snapshot.exitCode ?? (snapshot.state === 'exited' ? 0 : 1));
}

async function runDemo(o) {
  const name = o.args[0] || 'list';
  const demos = { concurrency: '/home/guest/demos/concurrency.js', net: '/home/guest/demos/net-tour.js' };
  if (name === 'list' || name === '--help' || name === '-h') {
    process.stdout.write('demos: ' + Object.keys(demos).join(', ') + '\n');
    return;
  }
  if (!demos[name]) { process.stderr.write('NOCTIS demo: unknown demo "' + name + '"; choose: ' + Object.keys(demos).join(', ') + '\n'); process.exitCode = 2; return; }
  const saved = o.args; o.args = [demos[name], ...saved.slice(1)];
  try { await runFile(o); } finally { o.args = saved; }
}

async function serve(o) {
  const color = useColor(o);
  let system;
  try { system = await makeBoot(o); }
  catch (error) { process.stderr.write('NOCTIS boot failed: ' + (error.message || String(error)) + '\n'); process.exitCode = 1; return; }
  if (!o.quiet) printBanner(system, color);
  let dash;
  try { dash = await startDashboard({ kernel: system.kernel, host: o.host || '127.0.0.1', port: o.port ?? 7341, afterExec: () => system.flush() }); }
  catch (error) { process.stderr.write('NOCTIS serve: ' + (error.message || String(error)) + '\n'); await finish(system, 1); return; }
  process.stdout.write('\n  ' + paint(color, ANSI.bold, 'NOCTIS control room') + '  ' + (color ? ANSI.cyan : '') + dash.url + (color ? ANSI.reset : '') + '\n');
  process.stdout.write('  ' + paint(color, ANSI.dim, 'GET /api/state · POST /api/exec · GET /api/file?path=/etc/motd · Ctrl+C to stop') + '\n');
  if (dash.host !== '127.0.0.1' && dash.host !== 'localhost' && dash.host !== '::1') {
    process.stdout.write('  ' + paint(color, ANSI.yellow, 'WARNING: bound beyond loopback. The control room has no authentication; use a trusted network only.') + '\n');
  }
  process.stdout.write('\n');
  await new Promise((resolve) => {
    const stop = () => { process.off('SIGINT', stop); process.off('SIGTERM', stop); resolve(); };
    process.on('SIGINT', stop); process.on('SIGTERM', stop);
  });
  process.stdout.write('\nNOCTIS: stopping control room…\n');
  try { await dash.close(); } catch { /* ignore */ }
  await finish(system, 0);
}

async function main() {
  let o;
  try { o = parseCli(process.argv.slice(2)); }
  catch (error) { process.stderr.write('noctis: ' + error.message + '\n\n' + HELP_TEXT); process.exitCode = 2; return; }
  if (o.help) { process.stdout.write(HELP_TEXT); return; }
  if (o.version) { process.stdout.write('NOCTIS ' + VERSION + ' (JavaScript-native)\n'); return; }
  if (o.port !== null && (!Number.isInteger(o.port) || o.port < 0 || o.port > 65535)) { process.stderr.write('noctis: invalid --port\n'); process.exitCode = 2; return; }

  const command = o.command || (o.commands.length ? 'batch' : 'shell');
  if (command === 'batch' || o.commands.length && (command === 'shell' || command === 'boot')) return await runCommands(o);
  if (command === 'shell' || command === 'boot') return await interactive(o);
  if (command === 'run') return await runFile(o);
  if (command === 'demo') return await runDemo(o);
  if (command === 'serve') return await serve(o);
  process.stderr.write('noctis: unknown command: ' + command + '\n\n' + HELP_TEXT);
  process.exitCode = 2;
}

main().catch((error) => {
  process.stderr.write('NOCTIS fatal: ' + (error && error.stack ? error.stack : String(error)) + '\n');
  process.exitCode = 1;
});
