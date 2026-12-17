import { formatTable, formatDuration, paint, ANSI } from './format.js';

function line(ctx, text) { ctx.stdout(String(text) + '\n'); }
function fail(ctx, cmd, message) { ctx.stderr(cmd + ': ' + message + '\n'); return 1; }
function pidArg(ctx, cmd) {
  const raw = ctx.argv[1];
  const pid = Number(raw);
  if (raw === undefined || !Number.isInteger(pid)) { fail(ctx, cmd, 'usage: ' + cmd + ' <pid>'); return null; }
  return pid;
}
function stateCell(ctx, state) {
  if (!ctx.color) return state;
  const color = state === 'running' || state === 'exited' || state === 'done' || state === 'completed' ? ANSI.green
    : state === 'failed' || state === 'killed' ? ANSI.red : ANSI.yellow;
  return paint(true, color, state);
}
function reportFailure(ctx, command, snapshot) {
  if (snapshot && snapshot.state === 'failed' && snapshot.error) {
    const first = String(snapshot.error).split('\n')[0];
    ctx.stderr(command + ': process failed: ' + first + '\n');
  } else if (snapshot && snapshot.state === 'killed') {
    ctx.stderr(command + ': process killed\n');
  }
}

const ps = {
  summary: 'List processes', usage: 'ps', group: 'process',
  run(ctx) {
    const list = ctx.kernel.processes.list();
    if (!list.length) { line(ctx, 'no processes'); return 0; }
    const rows = list.map((p) => [String(p.pid), String(p.ppid), stateCell(ctx, p.state), String(p.threads), p.exitCode === null ? '-' : String(p.exitCode), p.name]);
    ctx.stdout(formatTable(['PID', 'PPID', 'STATE', 'THREADS', 'CODE', 'NAME'], rows, { align: ['right', 'right', 'left', 'right', 'right', 'left'] }) + '\n');
    return 0;
  },
};

const threads = {
  summary: 'List kernel threads', usage: 'threads [pid]', group: 'process',
  run(ctx) {
    const pid = ctx.argv[1] === undefined ? null : Number(ctx.argv[1]);
    if (pid !== null && !Number.isInteger(pid)) return fail(ctx, 'threads', 'invalid pid');
    const list = ctx.kernel.threads.list(pid, { limit: 80 });
    if (!list.length) { line(ctx, 'no threads'); return 0; }
    const rows = list.slice(-50).map((t) => [String(t.tid), String(t.pid), stateCell(ctx, t.state), t.kind, t.name]);
    ctx.stdout(formatTable(['TID', 'PID', 'STATE', 'KIND', 'NAME'], rows, { align: ['right', 'right', 'left', 'left', 'left'] }) + '\n');
    return 0;
  },
};

const coros = {
  summary: 'List user-space coroutines', usage: 'coros [pid]', group: 'process',
  run(ctx) {
    const pid = ctx.argv[1] === undefined ? null : Number(ctx.argv[1]);
    if (pid !== null && !Number.isInteger(pid)) return fail(ctx, 'coros', 'invalid pid');
    const list = ctx.kernel.coros.list(pid, { limit: 80 });
    if (!list.length) { line(ctx, 'no coroutines'); return 0; }
    const rows = list.slice(-50).map((c) => [String(c.cid), String(c.pid), String(c.tid), stateCell(ctx, c.state), String(c.steps), String(c.yields), c.name]);
    ctx.stdout(formatTable(['CID', 'PID', 'TID', 'STATE', 'STEPS', 'YIELDS', 'NAME'], rows, { align: ['right', 'right', 'right', 'left', 'right', 'right', 'left'] }) + '\n');
    return 0;
  },
};

const run = {
  summary: 'Run a JS program in a new process and wait', usage: 'run <file.js> [args...]', group: 'process',
  run(ctx) {
    const script = ctx.argv[1];
    if (!script) return fail(ctx, 'run', 'usage: run <file.js> [args...]');
    let path;
    try { path = ctx.shell.resolvePath(script); }
    catch (error) { return fail(ctx, 'run', error.message); }
    if (!ctx.kernel.vfs.isFile(path)) return fail(ctx, 'run', 'no such JS program: ' + script);
    try {
      const snapshot = ctx.shell.runProgram(path, ctx.argv.slice(2), {
        stdout: (chunk) => ctx.stdout(chunk),
        stderr: (chunk) => ctx.stderr(chunk),
      });
      return snapshot.then((s) => { reportFailure(ctx, 'run', s); return s.exitCode ?? 1; });
    } catch (error) { return fail(ctx, 'run', error.message); }
  },
};

const spawn = {
  summary: 'Start a JS program in the background', usage: 'spawn <file.js> [args...]', group: 'process',
  run(ctx) {
    const script = ctx.argv[1];
    if (!script) return fail(ctx, 'spawn', 'usage: spawn <file.js> [args...]');
    let path;
    try { path = ctx.shell.resolvePath(script); }
    catch (error) { return fail(ctx, 'spawn', error.message); }
    if (!ctx.kernel.vfs.isFile(path)) return fail(ctx, 'spawn', 'no such JS program: ' + script);
    if (!ctx.shell.backgroundBuffers) ctx.shell.backgroundBuffers = new Map();
    const buffers = { stdout: '', stderr: '' };
    try {
      const proc = ctx.kernel.processes.spawn({
        script: path, args: ctx.argv.slice(2), cwd: ctx.shell.cwd, env: ctx.env, ppid: 1,
        io: {
          stdout: (chunk) => { buffers.stdout = (buffers.stdout + chunk).slice(-65536); if (ctx.shell.liveWrite) ctx.shell.liveWrite(chunk, 'stdout'); },
          stderr: (chunk) => { buffers.stderr = (buffers.stderr + chunk).slice(-65536); if (ctx.shell.liveWrite) ctx.shell.liveWrite(chunk, 'stderr'); },
        },
      });
      ctx.shell.backgroundBuffers.set(proc.pid, buffers);
      line(ctx, '[' + proc.pid + '] ' + proc.name + ' started in background');
      return 0;
    } catch (error) { return fail(ctx, 'spawn', error.message); }
  },
};

const wait = {
  summary: 'Wait for a process to finish', usage: 'wait <pid>', group: 'process',
  async run(ctx) {
    const pid = pidArg(ctx, 'wait'); if (pid === null) return 1;
    if (!ctx.kernel.processes.get(pid)) return fail(ctx, 'wait', 'no such process: ' + pid);
    try {
      const snap = await ctx.kernel.processes.wait(pid);
      line(ctx, '[' + pid + '] ' + snap.name + ': ' + snap.state + ' code=' + snap.exitCode);
      reportFailure(ctx, 'wait', snap);
      return snap.state === 'exited' ? 0 : 1;
    } catch (error) { return fail(ctx, 'wait', error.message); }
  },
};

const kill = {
  summary: 'Send SIGTERM to a process', usage: 'kill <pid>', group: 'process',
  run(ctx) {
    const pid = pidArg(ctx, 'kill'); if (pid === null) return 1;
    try {
      const ok = ctx.kernel.processes.kill(pid);
      if (!ok) return fail(ctx, 'kill', 'no live process with pid ' + pid);
      line(ctx, 'SIGTERM -> ' + pid);
      return 0;
    } catch (error) { return fail(ctx, 'kill', error.message); }
  },
};

const jsEval = {
  summary: 'Run inline JavaScript inside a fresh process', usage: 'js <code...>', group: 'process',
  async run(ctx) {
    let code = ctx.argv.slice(1).join(' ');
    if (!code && ctx.stdin) code = ctx.stdin;
    if (!code) return fail(ctx, 'js', 'usage: js <code>');
    try {
      const proc = ctx.kernel.processes.spawn({
        source: code, filename: '<eval>', name: 'eval', cwd: ctx.shell.cwd, env: ctx.env, ppid: 1,
        io: { stdout: (chunk) => ctx.stdout(chunk), stderr: (chunk) => ctx.stderr(chunk) },
      });
      const snap = await ctx.kernel.processes.wait(proc.pid);
      reportFailure(ctx, 'js', snap);
      return snap.exitCode ?? 1;
    } catch (error) { return fail(ctx, 'js', error.message); }
  },
};

export const procBuiltins = { ps, threads, coros, run, spawn, wait, kill, js: jsEval };
