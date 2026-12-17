import { joinPath } from '../kernel/vfs.js';
import { OS_NAME, VERSION } from '../version.js';
import { formatTable, formatBytes, formatDuration, formatUptime, paint, ANSI } from './format.js';

function line(ctx, text) { ctx.stdout(String(text) + '\n'); }
function fail(ctx, command, message) { ctx.stderr(command + ': ' + message + '\n'); return 1; }
function shortDate(ms) {
  try { return new Date(ms).toISOString().slice(0, 16).replace('T', ' '); } catch { return '-'; }
}
function modeString(stat) {
  const prefix = stat.type === 'dir' ? 'd' : '-';
  const chars = ['r', 'w', 'x', 'r', 'w', 'x', 'r', 'w', 'x'];
  let out = prefix;
  for (let i = 0; i < 9; i += 1) out += (stat.mode & (1 << (8 - i))) ? chars[i] : '-';
  return out;
}
function baseName(p) {
  const s = String(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return s.slice(s.lastIndexOf('/') + 1) || '/';
}
function isDir(stat) { return stat && (stat.type === 'dir' || stat.isDirectory === true); }
function splitLineFlags(args) {
  const flags = new Set(); const rest = [];
  for (const a of args) {
    if (a.startsWith('-') && a.length > 1 && !a.startsWith('--')) for (const ch of a.slice(1)) flags.add(ch);
    else rest.push(a);
  }
  return { flags, rest };
}

function colorName(ctx, stat, name) {
  const label = name + (stat.type === 'dir' ? '/' : '');
  if (!ctx.color) return label;
  if (stat.type === 'dir') return paint(true, ANSI.cyan, label);
  if (name.endsWith('.js')) return paint(true, ANSI.yellow, label);
  if ((stat.mode & 0o111) !== 0) return paint(true, ANSI.green, label);
  return label;
}

const help = {
  summary: 'Show command help, or one command in detail',
  usage: 'help [command]',
  group: 'system',
  run(ctx) {
    if (ctx.argv[1]) {
      const name = ctx.argv[1];
      const entry = ctx.builtins[name];
      if (!entry) return fail(ctx, 'help', 'no such command: ' + name);
      line(ctx, paint(ctx.color, ANSI.bold, name) + ' — ' + entry.summary);
      line(ctx, 'usage: ' + entry.usage);
      return 0;
    }
    line(ctx, paint(ctx.color, ANSI.bold, 'NOCTIS shell / nsh') + ' — built-in commands');
    const groups = {};
    for (const [name, entry] of Object.entries(ctx.builtins)) {
      if (entry.hidden) continue;
      const group = entry.group || 'other';
      if (!groups[group]) groups[group] = [];
      groups[group].push(name);
    }
    const order = ['files', 'process', 'network', 'system', 'shell'];
    for (const group of order) {
      if (!groups[group]) continue;
      line(ctx, '');
      line(ctx, paint(ctx.color, ANSI.bold, group.toUpperCase()));
      const names = groups[group].sort();
      for (const name of names) {
        const entry = ctx.builtins[name];
        line(ctx, '  ' + paint(ctx.color, ANSI.cyan, name.padEnd(10)) + ' ' + entry.summary);
      }
      delete groups[group];
    }
    for (const group of Object.keys(groups)) {
      line(ctx, ''); line(ctx, group.toUpperCase());
      for (const name of groups[group].sort()) line(ctx, '  ' + name.padEnd(10) + ' ' + ctx.builtins[name].summary);
    }
    line(ctx, '');
    line(ctx, 'Runs a JS file from the VFS directly, for example: ./demos/hello.js');
    line(ctx, 'Type "help <command>" for usage. Variables expand with $NAME or ' + '$' + '{NAME}.');
    return 0;
  },
};

const trueCmd = { summary: 'Return success', usage: 'true', group: 'shell', run() { return 0; } };
const falseCmd = { summary: 'Return failure', usage: 'false', group: 'shell', run() { return 1; } };

const echo = {
  summary: 'Print arguments', usage: 'echo [-n] [text...]', group: 'shell',
  run(ctx) {
    let args = ctx.argv.slice(1); let newline = true;
    if (args[0] === '-n') { newline = false; args = args.slice(1); }
    ctx.stdout(args.join(' ') + (newline ? '\n' : ''));
    return 0;
  },
};

const clear = {
  summary: 'Clear the terminal screen', usage: 'clear', group: 'shell',
  run(ctx) { if (ctx.tty) ctx.stdout('\x1b[2J\x1b[H'); return 0; },
};

const pwd = { summary: 'Print working directory', usage: 'pwd', group: 'files', run(ctx) { line(ctx, ctx.shell.cwd); return 0; } };

const cd = {
  summary: 'Change the current directory', usage: 'cd [path | -]', group: 'files',
  run(ctx) {
    let target = ctx.argv[1] || ctx.env.HOME || '/home/guest';
    if (target === '-') target = ctx.env.OLDPWD || ctx.shell.previousCwd || '/home/guest';
    try {
      const abs = ctx.shell.resolvePath(target);
      const stat = ctx.kernel.vfs.stat(abs);
      if (!isDir(stat)) return fail(ctx, 'cd', 'not a directory: ' + abs);
      ctx.shell.previousCwd = ctx.shell.cwd;
      ctx.env.OLDPWD = ctx.shell.cwd;
      ctx.shell.cwd = abs;
      ctx.env.PWD = abs;
      return 0;
    } catch (error) { return fail(ctx, 'cd', error.message); }
  },
};

const ls = {
  summary: 'List directory contents', usage: 'ls [-l] [-a] [path...]', group: 'files',
  run(ctx) {
    const { flags, rest } = splitLineFlags(ctx.argv.slice(1));
    const long = flags.has('l'); const all = flags.has('a');
    const paths = rest.length ? rest : ['.'];
    let out = '';
    let code = 0;
    for (let i = 0; i < paths.length; i += 1) {
      let st; let abs;
      try { abs = ctx.shell.resolvePath(paths[i]); st = ctx.kernel.vfs.stat(abs); }
      catch (error) { ctx.stderr('ls: cannot access ' + paths[i] + ': ' + error.message + '\n'); code = 1; continue; }
      if (paths.length > 1) out += (i ? '\n' : '') + paths[i] + ':\n';
      if (!isDir(st)) { out += colorName(ctx, st, paths[i]) + '\n'; continue; }
      let entries = ctx.kernel.vfs.entries(abs);
      if (!all) entries = entries.filter((e) => !e.name.startsWith('.'));
      if (entries.length === 0) { out += '(empty)\n'; continue; }
      if (long) {
        const rows = entries.map((e) => [modeString(e), String(e.size), shortDate(e.modified), colorName(ctx, e, e.name)]);
        out += formatTable(['MODE', 'SIZE', 'MODIFIED', 'NAME'], rows, { align: ['left', 'right', 'left', 'left'] }) + '\n';
      } else {
        out += entries.map((e) => colorName(ctx, e, e.name)).join('  ') + '\n';
      }
    }
    ctx.stdout(out);
    return code;
  },
};

const cat = {
  summary: 'Print file contents', usage: 'cat [file...]', group: 'files',
  run(ctx) {
    const files = ctx.argv.slice(1);
    if (files.length === 0) { ctx.stdout(ctx.stdin); return 0; }
    let code = 0;
    for (const f of files) {
      try { ctx.stdout(ctx.kernel.vfs.readFile(ctx.shell.resolvePath(f), 'utf8')); }
      catch (error) { ctx.stderr('cat: ' + f + ': ' + error.message + '\n'); code = 1; }
    }
    return code;
  },
};

const mkdir = {
  summary: 'Create directories', usage: 'mkdir [-p] path...', group: 'files',
  run(ctx) {
    const recursive = ctx.argv.includes('-p');
    const dirs = ctx.argv.slice(1).filter((a) => a !== '-p');
    if (!dirs.length) return fail(ctx, 'mkdir', 'missing operand');
    let code = 0;
    for (const d of dirs) {
      try { ctx.kernel.vfs.mkdir(ctx.shell.resolvePath(d), { recursive }); }
      catch (error) { ctx.stderr('mkdir: ' + d + ': ' + error.message + '\n'); code = 1; }
    }
    return code;
  },
};

const touch = {
  summary: 'Create empty files or update timestamps', usage: 'touch file...', group: 'files',
  run(ctx) {
    const files = ctx.argv.slice(1);
    if (!files.length) return fail(ctx, 'touch', 'missing operand');
    let code = 0;
    for (const f of files) {
      try { ctx.kernel.vfs.touch(ctx.shell.resolvePath(f)); }
      catch (error) { ctx.stderr('touch: ' + f + ': ' + error.message + '\n'); code = 1; }
    }
    return code;
  },
};

const rm = {
  summary: 'Remove files or directories', usage: 'rm [-r] [-f] path...', group: 'files',
  run(ctx) {
    const { flags, rest } = splitLineFlags(ctx.argv.slice(1));
    if (!rest.length) return fail(ctx, 'rm', 'missing operand');
    const recursive = flags.has('r') || flags.has('R');
    const force = flags.has('f');
    let code = 0;
    for (const p of rest) {
      try { ctx.kernel.vfs.rm(ctx.shell.resolvePath(p), { recursive, force }); }
      catch (error) { if (!force) { ctx.stderr('rm: ' + p + ': ' + error.message + '\n'); code = 1; } }
    }
    return code;
  },
};

function destinationPath(ctx, src, dst) {
  const resolved = ctx.shell.resolvePath(dst);
  try {
    if (ctx.kernel.vfs.isDir(resolved)) return joinPath(resolved, baseName(src));
  } catch { /* ignore */ }
  return resolved;
}

const cp = {
  summary: 'Copy files or directories', usage: 'cp [-r] source destination', group: 'files',
  run(ctx) {
    const recursive = ctx.argv.includes('-r') || ctx.argv.includes('-R');
    const args = ctx.argv.slice(1).filter((a) => a !== '-r' && a !== '-R');
    if (args.length !== 2) return fail(ctx, 'cp', 'usage: cp [-r] source destination');
    try {
      const src = ctx.shell.resolvePath(args[0]);
      const dst = destinationPath(ctx, args[0], args[1]);
      ctx.kernel.vfs.copy(src, dst, { recursive, overwrite: true });
      return 0;
    } catch (error) { return fail(ctx, 'cp', error.message); }
  },
};

const mv = {
  summary: 'Move or rename files and directories', usage: 'mv source destination', group: 'files',
  run(ctx) {
    const args = ctx.argv.slice(1);
    if (args.length !== 2) return fail(ctx, 'mv', 'usage: mv source destination');
    try {
      const src = ctx.shell.resolvePath(args[0]);
      const dst = destinationPath(ctx, args[0], args[1]);
      ctx.kernel.vfs.rename(src, dst);
      return 0;
    } catch (error) { return fail(ctx, 'mv', error.message); }
  },
};

const tree = {
  summary: 'Print a directory tree', usage: 'tree [path]', group: 'files',
  run(ctx) {
    const rootArg = ctx.argv[1] || '.';
    const root = ctx.shell.resolvePath(rootArg);
    try { if (!ctx.kernel.vfs.isDir(root)) return fail(ctx, 'tree', 'not a directory: ' + root); }
    catch (error) { return fail(ctx, 'tree', error.message); }
    const lines = [rootArg]; let dirs = 0; let files = 0; let count = 0; let truncated = false;
    const visit = (dir, prefix) => {
      if (truncated) return;
      let entries;
      try { entries = ctx.kernel.vfs.entries(dir); } catch { return; }
      for (let i = 0; i < entries.length; i += 1) {
        if (count >= 2000) { truncated = true; lines.push(prefix + '... (truncated)'); return; }
        count += 1;
        const entry = entries[i];
        const last = i === entries.length - 1;
        const branch = last ? '└── ' : '├── ';
        const label = entry.name + (entry.type === 'dir' ? '/' : '');
        if (entry.type === 'dir') dirs += 1; else files += 1;
        lines.push(prefix + branch + label);
        if (entry.type === 'dir') visit(joinPath(dir, entry.name), prefix + (last ? '    ' : '│   '));
      }
    };
    visit(root, '');
    ctx.stdout(lines.join('\n') + '\n' + dirs + ' directories, ' + files + ' files\n');
    return 0;
  },
};

function readMaybeFile(ctx, file) {
  if (file === undefined) return ctx.stdin;
  return ctx.kernel.vfs.readFile(ctx.shell.resolvePath(file), 'utf8');
}
function splitLines(text) {
  const normalized = String(text).replace(/\r\n/g, '\n');
  const parts = normalized.split('\n');
  if (parts.length && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

const head = {
  summary: 'Show the first lines of input', usage: 'head [-n N] [file]', group: 'files',
  run(ctx) {
    let count = 10; let args = ctx.argv.slice(1);
    if (args[0] === '-n') { count = parseInt(args[1], 10); args = args.slice(2); }
    if (!Number.isFinite(count) || count < 0) return fail(ctx, 'head', 'invalid line count');
    try {
      const text = readMaybeFile(ctx, args[0]);
      const lines = splitLines(text).slice(0, count);
      ctx.stdout(lines.join('\n') + (lines.length ? '\n' : ''));
      return 0;
    } catch (error) { return fail(ctx, 'head', error.message); }
  },
};

const tail = {
  summary: 'Show the last lines of input', usage: 'tail [-n N] [file]', group: 'files',
  run(ctx) {
    let count = 10; let args = ctx.argv.slice(1);
    if (args[0] === '-n') { count = parseInt(args[1], 10); args = args.slice(2); }
    if (!Number.isFinite(count) || count < 0) return fail(ctx, 'tail', 'invalid line count');
    try {
      const lines = splitLines(readMaybeFile(ctx, args[0])).slice(-count);
      ctx.stdout(lines.join('\n') + (lines.length ? '\n' : ''));
      return 0;
    } catch (error) { return fail(ctx, 'tail', error.message); }
  },
};

const wc = {
  summary: 'Count lines, words and bytes', usage: 'wc [-l] [-w] [-c] [file...]', group: 'files',
  run(ctx) {
    const { flags, rest } = splitLineFlags(ctx.argv.slice(1));
    let showLines = flags.has('l'); let showWords = flags.has('w'); let showBytes = flags.has('c');
    if (!showLines && !showWords && !showBytes) { showLines = true; showWords = true; showBytes = true; }
    const inputs = rest.length ? rest : [null];
    let code = 0;
    for (const f of inputs) {
      let text;
      try { text = f === null ? ctx.stdin : ctx.kernel.vfs.readFile(ctx.shell.resolvePath(f), 'utf8'); }
      catch (error) { ctx.stderr('wc: ' + f + ': ' + error.message + '\n'); code = 1; continue; }
      const fields = [];
      if (showLines) fields.push(String(splitLines(text).length));
      if (showWords) fields.push(String((text.match(/\S+/g) || []).length));
      if (showBytes) fields.push(String(Buffer.byteLength(text, 'utf8')));
      ctx.stdout(fields.join('\t') + (f ? '\t' + f : '') + '\n');
    }
    return code;
  },
};

const grep = {
  summary: 'Search lines for a regular expression', usage: 'grep [-n] [-i] pattern [file...]', group: 'files',
  run(ctx) {
    const { flags, rest } = splitLineFlags(ctx.argv.slice(1));
    if (!rest.length) return fail(ctx, 'grep', 'usage: grep [-n] [-i] pattern [file...]');
    const pattern = rest[0]; const files = rest.slice(1);
    let regex;
    try { regex = new RegExp(pattern, flags.has('i') ? 'i' : ''); }
    catch (error) { return fail(ctx, 'grep', 'invalid pattern: ' + error.message); }
    const inputs = files.length ? files : [null];
    const countOnly = flags.has('c');
    let code = 1;
    for (const f of inputs) {
      let text;
      try { text = f === null ? ctx.stdin : ctx.kernel.vfs.readFile(ctx.shell.resolvePath(f), 'utf8'); }
      catch (error) { ctx.stderr('grep: ' + f + ': ' + error.message + '\n'); code = 2; continue; }
      const lines = splitLines(text);
      let matched = 0;
      for (let i = 0; i < lines.length; i += 1) {
        if (regex.test(lines[i])) {
          matched += 1;
          if (countOnly) continue;
          const prefix = (files.length > 1 ? f + ':' : '') + (flags.has('n') ? (i + 1) + ':' : '');
          ctx.stdout(prefix + lines[i] + '\n');
        }
      }
      if (matched > 0) code = 0;
      if (countOnly) ctx.stdout((files.length > 1 ? f + ':' : '') + matched + '\n');
    }
    return code;
  },
};

const find = {
  summary: 'Find files below a directory', usage: 'find [path] [wildcard]', group: 'files',
  run(ctx) {
    const startArg = ctx.argv[1] || '.';
    const wildcard = ctx.argv[2] || '*';
    let start;
    try { start = ctx.shell.resolvePath(startArg); if (!ctx.kernel.vfs.isDir(start)) return fail(ctx, 'find', 'not a directory: ' + start); }
    catch (error) { return fail(ctx, 'find', error.message); }
    const pattern = new RegExp('^' + wildcard.replace(/[.+^}$()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
    let count = 0;
    const visit = (dir) => {
      for (const entry of ctx.kernel.vfs.entries(dir)) {
        const abs = joinPath(dir, entry.name);
        if (pattern.test(entry.name)) { ctx.stdout(abs + '\n'); count += 1; }
        if (entry.type === 'dir' && count < 2000) visit(abs);
      }
    };
    visit(start);
    return 0;
  },
};

const envCmd = {
  summary: 'Print the environment', usage: 'env', group: 'system',
  run(ctx) { for (const k of Object.keys(ctx.env).sort()) ctx.stdout(k + '=' + ctx.env[k] + '\n'); return 0; },
};
const exportCmd = {
  summary: 'Set or print environment variables', usage: 'export [NAME=value...]', group: 'system',
  run(ctx) {
    const args = ctx.argv.slice(1);
    if (!args.length) { for (const k of Object.keys(ctx.env).sort()) ctx.stdout('export ' + k + '=' + JSON.stringify(ctx.env[k]) + '\n'); return 0; }
    for (const item of args) {
      const eq = item.indexOf('=');
      if (eq <= 0) { ctx.stderr('export: expected NAME=value: ' + item + '\n'); return 1; }
      ctx.env[item.slice(0, eq)] = item.slice(eq + 1);
    }
    return 0;
  },
};
const unset = {
  summary: 'Remove environment variables', usage: 'unset NAME...', group: 'system',
  run(ctx) { for (const k of ctx.argv.slice(1)) delete ctx.env[k]; return 0; },
};

const uname = {
  summary: 'Print kernel identity', usage: 'uname [-a]', group: 'system',
  run(ctx) {
    const k = ctx.kernel;
    if (ctx.argv.includes('-a')) line(ctx, 'NOCTIS ' + k.hostname + ' ' + VERSION + ' ' + k.identity.kernel + ' #1 JavaScript-native ' + process.arch);
    else line(ctx, 'NOCTIS');
    return 0;
  },
};
const hostnameCmd = { summary: 'Print the host name', usage: 'hostname', group: 'system', run(ctx) { line(ctx, ctx.kernel.hostname); return 0; } };
const whoami = { summary: 'Print the current user', usage: 'whoami', group: 'system', run(ctx) { line(ctx, ctx.shell.user); return 0; } };
const dateCmd = { summary: 'Print the current date (UTC ISO)', usage: 'date', group: 'system', run(ctx) { line(ctx, new Date(ctx.kernel.now()).toISOString()); return 0; } };
const uptime = {
  summary: 'Show uptime and concurrency totals', usage: 'uptime', group: 'system',
  run(ctx) {
    const s = ctx.kernel.snapshot();
    line(ctx, 'up ' + formatUptime(s.clock.uptimeMs) + '  |  ' + s.counts.activeProcesses + ' active processes  |  ' + s.counts.activeThreads + ' active threads  |  ' + s.counts.activeCoroutines + ' active coroutines');
    return 0;
  },
};

const sysinfo = {
  summary: 'Show the NOCTIS system summary', usage: 'sysinfo', group: 'system',
  run(ctx) {
    const k = ctx.kernel; const s = k.snapshot();
    const lines = [
      paint(ctx.color, ANSI.bold, OS_NAME + ' ' + VERSION) + '  ' + paint(ctx.color, ANSI.dim, k.identity.tagline),
      'host      ' + k.hostname + '  /  user ' + ctx.shell.user,
      'kernel    ' + k.identity.kernel + '  /  JavaScript runtime ' + process.version,
      'uptime    ' + formatUptime(s.clock.uptimeMs),
      'processes ' + s.counts.processes + ' total  /  ' + s.counts.activeProcesses + ' active',
      'threads   ' + s.counts.threads + ' total  /  ' + s.counts.activeThreads + ' active',
      'coros     ' + s.counts.coroutines + ' total  /  ' + s.counts.activeCoroutines + ' active',
      'files     ' + s.filesystem.files + ' files, ' + s.filesystem.dirs + ' dirs, ' + formatBytes(s.filesystem.bytes),
      'network   ' + s.counts.listeners + ' listeners  /  ' + ((s.network.stats && s.network.stats.requests) || 0) + ' HTTP requests',
      'memory    rss ' + formatBytes(process.memoryUsage().rss),
    ];
    ctx.stdout(lines.join('\n') + '\n');
    return 0;
  },
};

const df = {
  summary: 'Show VFS usage', usage: 'df', group: 'system',
  run(ctx) {
    const u = ctx.kernel.vfs.usage();
    line(ctx, 'NOXFS  mounted /  files=' + u.files + '  dirs=' + u.dirs + '  used=' + formatBytes(u.bytes));
    return 0;
  },
};
const mount = { summary: 'List mounted filesystems', usage: 'mount', group: 'system', run(ctx) { line(ctx, 'NOXFS on / type noxfs (rw,checksummed,persistent)'); return 0; } };

const dmesg = {
  summary: 'Print recent kernel events', usage: 'dmesg [-n count]', group: 'system',
  run(ctx) {
    let count = 30; const args = ctx.argv.slice(1);
    if (args[0] === '-n' && args[1]) count = Math.max(1, parseInt(args[1], 10) || 30);
    const items = ctx.kernel.events.list({ limit: count });
    for (const e of items) ctx.stdout('[' + String(e.seq).padStart(4, '0') + '] ' + e.source + ' ' + e.message + '\n');
    return 0;
  },
};

const hist = {
  summary: 'Show or clear command history', usage: 'history [--clear]', group: 'shell',
  run(ctx) {
    if (ctx.argv.includes('--clear')) { ctx.shell.history.length = 0; return 0; }
    for (let i = 0; i < ctx.shell.history.length; i += 1) line(ctx, String(i + 1).padStart(4, ' ') + '  ' + ctx.shell.history[i]);
    return 0;
  },
};

const which = {
  summary: 'Locate a command or JS executable', usage: 'which name', group: 'shell',
  run(ctx) {
    if (!ctx.argv[1]) return fail(ctx, 'which', 'missing name');
    if (ctx.builtins[ctx.argv[1]]) { line(ctx, ctx.argv[1] + ': shell built-in'); return 0; }
    const p = ctx.shell.findExecutable(ctx.argv[1]);
    if (!p) return fail(ctx, 'which', 'not found: ' + ctx.argv[1]);
    line(ctx, p); return 0;
  },
};

const sleepCmd = {
  summary: 'Pause the shell for a number of seconds', usage: 'sleep seconds', group: 'shell',
  async run(ctx) {
    const n = Number(ctx.argv[1]);
    if (!Number.isFinite(n) || n < 0) return fail(ctx, 'sleep', 'invalid duration');
    await new Promise((resolve) => setTimeout(resolve, n * 1000));
    return 0;
  },
};

const exitCmd = {
  summary: 'Exit the shell', usage: 'exit [code]', group: 'shell',
  run(ctx) {
    const raw = ctx.argv[1]; let code = ctx.shell.lastExitCode;
    if (raw !== undefined) { code = Number(raw); if (!Number.isInteger(code) || code < 0 || code > 255) { ctx.stderr('exit: numeric argument required\n'); code = 2; } }
    ctx.shell.exitCode = code; ctx.shell.exiting = true; return code;
  },
};

export const coreBuiltins = {
  help, echo, clear, pwd, cd, ls, cat, mkdir, touch, rm, cp, mv, tree, head, tail, wc, grep, find, true: trueCmd, false: falseCmd,
  env: envCmd, export: exportCmd, unset, uname, hostname: hostnameCmd, whoami, date: dateCmd, uptime, sysinfo,
  df, mount, dmesg, history: hist, which, sleep: sleepCmd, exit: exitCmd, man: help,
};
