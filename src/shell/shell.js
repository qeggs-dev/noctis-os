import { parseCommandLine, ShellSyntaxError } from './parser.js';
import { joinPath } from '../kernel/vfs.js';
import { defaultEnvironment } from '../kernel/kernel.js';
import { createBuiltins } from './builtins.js';

function nowMs() { return Number(process.hrtime.bigint() / 1000000n); }

function expandToken(token, env, shell) {
  let out = String(token);
  if (out === '~') return env.HOME || '/home/guest';
  if (out.startsWith('~/')) out = (env.HOME || '/home/guest') + out.slice(1);
  out = out.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*)|(\?))/g, (match, braced, bare, question) => {
    const name = braced || bare;
    if (question) return String(shell.lastExitCode | 0);
    return Object.prototype.hasOwnProperty.call(env, name) ? env[name] : '';
  });
  return out;
}

function firstLine(error) {
  return String(error && error.message ? error.message : error).split('\n')[0];
}

export class ShellSession {
  constructor(kernel, { cwd = '/home/guest', env = null, color = false, tty = false, name = 'guest' } = {}) {
    this.kernel = kernel;
    this.cwd = cwd;
    this.env = { ...defaultEnvironment(kernel.hostname, kernel.username), ...(env || {}) };
    this.env.PWD = cwd;
    this.user = this.env.USER || name;
    this.color = Boolean(color);
    this.tty = Boolean(tty);
    this.history = [];
    this.lastExitCode = 0;
    this.exiting = false;
    this.exitCode = null;
    this.previousCwd = null;
    this.liveWrite = null;
    this.builtins = createBuiltins();
  }

  get prompt() {
    return this.user + '@' + this.kernel.hostname + ':' + this.cwd + '$ ';
  }

  resolvePath(input) {
    return joinPath(this.cwd, String(input));
  }

  expandToken(token) {
    return expandToken(token, this.env, this);
  }

  findExecutable(name) {
    const vfs = this.kernel.vfs;
    if (name.includes('/')) {
      const p = this.resolvePath(name);
      return vfs.isFile(p) ? p : null;
    }
    const dirs = [this.cwd];
    for (const part of String(this.env.PATH || '').split(':')) {
      if (!part) continue;
      if (!dirs.includes(part)) dirs.push(part);
    }
    for (const dir of ['/system/bin', '/home/guest/bin']) if (!dirs.includes(dir)) dirs.push(dir);
    const names = name.endsWith('.js') ? [name] : [name, name + '.js'];
    for (const dir of dirs) {
      for (const candidate of names) {
        const p = joinPath(dir, candidate);
        if (vfs.isFile(p)) return p;
      }
    }
    return null;
  }

  async runProgram(scriptPath, args = [], io = {}, { ppid = 1 } = {}) {
    const proc = this.kernel.processes.spawn({
      script: scriptPath, args, cwd: this.cwd, env: this.env, ppid, io,
    });
    return await this.kernel.processes.wait(proc.pid);
  }

  async execute(line) {
    const started = nowMs();
    const source = String(line ?? '');
    const text = source.trim();
    if (text.length > 0 && this.history[this.history.length - 1] !== text) this.history.push(text);
    this.exiting = false;

    const empty = { stdout: '', stderr: '', exitCode: this.lastExitCode, cwd: this.cwd, durationMs: 0, duration: 0 };
    if (text.length === 0) return empty;

    let parsed;
    try { parsed = parseCommandLine(source); }
    catch (error) {
      const message = error instanceof ShellSyntaxError ? error.message : firstLine(error);
      const stderr = 'nsh: syntax error: ' + message + '\n';
      this.lastExitCode = 2;
      return { stdout: '', stderr, exitCode: 2, cwd: this.cwd, durationMs: nowMs() - started };
    }
    if (parsed.lists.length === 0) return empty;

    let stdout = '';
    let stderr = '';
    let exitCode = this.lastExitCode;
    for (const list of parsed.lists) {
      if (list.connector === '&&' && exitCode !== 0) continue;
      if (list.connector === '||' && exitCode === 0) continue;
      const result = await this._runPipeline(list.pipeline);
      stdout += result.stdout || '';
      stderr += result.stderr || '';
      exitCode = result.exitCode;
      this.lastExitCode = exitCode;
      if (this.exiting) break;
    }
    this.lastExitCode = exitCode;
    try { this.kernel.refreshProcfs(); } catch { /* procfs is a convenience */ }
    return { stdout, stderr, exitCode, cwd: this.cwd, durationMs: nowMs() - started };
  }

  async _runPipeline(stages) {
    let pipeIn = '';
    let finalOut = '';
    let aggregateErr = '';
    let exitCode = 0;

    for (let index = 0; index < stages.length; index += 1) {
      const stage = stages[index];
      let stdoutTarget = null;
      let stderrTarget = null;
      let stdin = pipeIn;

      try {
        for (const redirect of stage.redirects || []) {
          const target = this.resolvePath(this.expandToken(redirect.target));
          if (redirect.op === '<') {
            if (redirect.fd !== 0) throw new Error('unsupported input redirect fd ' + redirect.fd);
            stdin = this.kernel.vfs.readFile(target, 'utf8');
          } else if (redirect.op === '>' || redirect.op === '>>') {
            if (redirect.fd === 1) stdoutTarget = { path: target, append: redirect.op === '>>' };
            else if (redirect.fd === 2) stderrTarget = { path: target, append: redirect.op === '>>' };
            else throw new Error('unsupported output redirect fd ' + redirect.fd);
          } else {
            throw new Error('unsupported redirect ' + redirect.op);
          }
        }
      } catch (error) {
        const message = 'nsh: redirect: ' + firstLine(error) + '\n';
        return { stdout: index === 0 ? '' : finalOut, stderr: aggregateErr + message, exitCode: 1 };
      }

      const result = await this._runStage(stage, stdin);
      let stdout = result.stdout;
      const stderr = result.stderr;
      exitCode = result.exitCode;

      if (stdoutTarget) {
        try {
          if (stdoutTarget.append) this.kernel.vfs.appendFile(stdoutTarget.path, stdout);
          else this.kernel.vfs.writeFile(stdoutTarget.path, stdout);
          stdout = '';
        } catch (error) {
          aggregateErr += 'nsh: cannot write ' + stdoutTarget.path + ': ' + firstLine(error) + '\n';
          exitCode = 1;
          stdout = '';
        }
      }
      if (stderrTarget) {
        try {
          if (stderrTarget.append) this.kernel.vfs.appendFile(stderrTarget.path, stderr);
          else this.kernel.vfs.writeFile(stderrTarget.path, stderr);
        } catch (error) {
          aggregateErr += 'nsh: cannot write ' + stderrTarget.path + ': ' + firstLine(error) + '\n';
          exitCode = 1;
        }
      } else {
        aggregateErr += stderr;
      }

      pipeIn = stdout;
      finalOut = stdout;
    }

    return { stdout: finalOut, stderr: aggregateErr, exitCode };
  }

  async _runStage(stage, stdin) {
    let argv;
    try { argv = stage.argv.map((token) => this.expandToken(token)); }
    catch (error) { return { stdout: '', stderr: 'nsh: expansion: ' + firstLine(error) + '\n', exitCode: 1 }; }
    if (argv.length === 0) return { stdout: '', stderr: '', exitCode: 0 };

    const name = argv[0];
    let out = '';
    let err = '';
    const stdout = (text) => { out += String(text); };
    const stderr = (text) => { err += String(text); };
    const ctx = { argv, stdin, stdout, stderr, kernel: this.kernel, shell: this, env: this.env, cwd: this.cwd, tty: this.tty, color: this.color, builtins: this.builtins };

    const builtin = this.builtins[name];
    if (builtin) {
      try {
        const code = await builtin.run(ctx);
        return { stdout: out, stderr: err, exitCode: Number.isInteger(code) ? code : 0 };
      } catch (error) {
        if (error && error.name === 'ShellExit') {
          return { stdout: out, stderr: err, exitCode: Number.isInteger(error.code) ? error.code : 0 };
        }
        return { stdout: out, stderr: err + 'nsh: ' + name + ': ' + firstLine(error) + '\n', exitCode: 1 };
      }
    }

    const executable = this.findExecutable(name);
    if (!executable) {
      return { stdout: out, stderr: err + 'nsh: command not found: ' + name + '\n', exitCode: 127 };
    }
    try {
      const snapshot = await this.runProgram(executable, argv.slice(1), { stdout, stderr });
      return { stdout: out, stderr: err, exitCode: snapshot.exitCode ?? (snapshot.state === 'exited' ? 0 : 1) };
    } catch (error) {
      return { stdout: out, stderr: err + 'nsh: ' + name + ': ' + firstLine(error) + '\n', exitCode: 1 };
    }
  }
}
