/**
 * Tiny dependency-free Chrome DevTools Protocol client used by the UI
 * verification script. Requires Node 22+ (built-in WebSocket) and a Chromium
 * browser (Edge/Chrome). Nothing here is loaded by the runtime kernel.
 */
import { spawn } from 'node:child_process';
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';

export function findBrowser() {
  const candidates = [];
  if (process.env.NOCTIS_BROWSER) candidates.push(process.env.NOCTIS_BROWSER);
  if (process.platform === 'win32') {
    const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      candidates.push(
        path.join(root, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      );
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium');
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge');
  }
  return candidates;
}

async function exists(file) { try { await fsp.access(file); return true; } catch { return false; } }

async function freePort() {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address.port;
      server.close(() => resolve(port));
    });
  });
}

class CdpConnection {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 0;
    this.pending = new Map();
    this.handlers = new Map();
    this.events = [];
    this.closed = false;
    ws.addEventListener('message', (event) => {
      let message;
      try { message = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')); }
      catch { return; }
      if (message.id !== undefined) {
        const p = this.pending.get(message.id);
        if (!p) return;
        this.pending.delete(message.id);
        if (message.error) p.reject(new Error(message.error.message || JSON.stringify(message.error)));
        else p.resolve(message.result);
      } else if (message.method) {
        this.events.push(message);
        for (const fn of this.handlers.get(message.method) || []) {
          try { fn(message.params); } catch { /* listener errors are local */ }
        }
      }
    });
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const p of this.pending.values()) p.reject(new Error('CDP connection closed'));
      this.pending.clear();
    });
  }
  on(method, fn) {
    if (!this.handlers.has(method)) this.handlers.set(method, []);
    this.handlers.get(method).push(fn);
  }
  send(method, params = {}) {
    if (this.closed) return Promise.reject(new Error('CDP connection is closed'));
    const id = ++this.nextId;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }
  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) {
      const desc = result.exceptionDetails.exception?.description || result.exceptionDetails.text || 'evaluation failed';
      throw new Error('page evaluate failed: ' + desc);
    }
    return result.result?.value;
  }
  async waitFor(expression, { timeoutMs = 10000, intervalMs = 100 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try { if (await this.evaluate('Boolean(' + expression + ')')) return true; } catch { /* page may be navigating */ }
      await delay(intervalMs);
    }
    throw new Error('waitFor timed out: ' + expression);
  }
  async screenshot({ path: outputPath, fullPage = false } = {}) {
    const params = { format: 'png', fromSurface: true };
    if (fullPage) {
      const metrics = await this.send('Page.getLayoutMetrics');
      const size = metrics.cssContentSize || metrics.contentSize;
      params.captureBeyondViewport = true;
      params.clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 };
    }
    const shot = await this.send('Page.captureScreenshot', params);
    const buffer = Buffer.from(shot.data, 'base64');
    if (outputPath) { await fsp.mkdir(path.dirname(outputPath), { recursive: true }); await fsp.writeFile(outputPath, buffer); }
    return buffer;
  }
}

/**
 * Launch a headless Chromium browser and attach to a fresh page.
 * Returns { cdp, browser, page, errors, close }.
 */
export async function launchBrowser({ width = 1440, height = 1100, url = 'about:blank', browserPath = null, extraArgs = [] } = {}) {
  let chosen = browserPath || null;
  if (!chosen) {
    for (const candidate of await findBrowser()) { if (await exists(candidate)) { chosen = candidate; break; } }
  }
  if (!chosen) throw new Error('No Chromium browser found. Set NOCTIS_BROWSER to an Edge/Chrome executable.');
  const port = await freePort();
  const userDataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'noctis-cdp-'));
  const args = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only',
    '--mute-audio', '--disable-extensions', '--disable-default-apps', '--force-device-scale-factor=1',
    '--remote-debugging-port=' + port, '--user-data-dir=' + userDataDir,
    '--window-size=' + width + ',' + height, ...extraArgs, 'about:blank',
  ];
  const child = spawn(chosen, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); if (stderr.length > 20000) stderr = stderr.slice(-20000); });
  let exited = false;
  child.once('exit', () => { exited = true; });
  const errors = [];
  let ws = null;
  let cdp = null;
  try {
    let target = null;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(1000) });
        const list = await response.json();
        target = list.find((item) => item.type === 'page' && item.url === 'about:blank' && item.webSocketDebuggerUrl)
          || list.find((item) => item.type === 'page' && item.webSocketDebuggerUrl);
        if (target) break;
      } catch { /* browser is still starting */ }
      await delay(150);
    }
    if (!target) throw new Error('browser DevTools endpoint did not become ready');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('could not open page CDP websocket')), { once: true });
    });
    cdp = new CdpConnection(ws);
    cdp.on('Runtime.exceptionThrown', (params) => {
      const details = params.exceptionDetails || {};
      errors.push('exception: ' + (details.exception?.description || details.text || 'unknown page exception'));
    });
    cdp.on('Runtime.consoleAPICalled', (params) => {
      if (params.type === 'error') errors.push('console.error: ' + (params.args || []).map((a) => a.value ?? a.description ?? '').join(' '));
    });
    cdp.on('Log.entryAdded', (params) => {
      const entry = params.entry || {};
      if (entry.level === 'error') errors.push('log: ' + (entry.text || ''));
    });
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Log.enable');
    await cdp.send('Page.navigate', { url });
    await cdp.waitFor("document.readyState === 'complete'", { timeoutMs: 15000 });
    if (url !== 'about:blank') {
      await cdp.evaluate('new Promise((resolve) => setTimeout(resolve, 300))');
    }
    let closed = false;
    async function close() {
      if (closed) return;
      closed = true;
      try { await Promise.race([cdp.send('Browser.close'), delay(1000)]); } catch { /* ignore */ }
      try { ws.close(); } catch { /* ignore */ }
      await delay(250);
      if (!exited) {
        child.kill();
        await Promise.race([new Promise((resolve) => child.once('exit', resolve)), delay(2000)]);
      }
      try { await fsp.rm(userDataDir, { recursive: true, force: true }); } catch { /* temp cleanup */ }
    }
    return { cdp, child, browser: chosen, port, userDataDir, errors, close, stderr: () => stderr };
  } catch (error) {
    try { if (ws) ws.close(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
    try { await fsp.rm(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw error;
  }
}
