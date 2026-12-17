#!/usr/bin/env node
/**
 * Browser acceptance test for the optional NOCTIS control room.
 *
 * Needs a local Chromium browser (Edge/Chrome); set NOCTIS_BROWSER to override.
 * It boots a fresh in-memory kernel, starts the dashboard on an ephemeral
 * loopback port, drives the page through CDP, and refreshes docs/screenshots.
 */
import path from 'node:path';
import { promises as fsp } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { boot } from '../src/kernel/boot.js';
import { MemoryStorage } from '../src/kernel/storage.js';
import { startDashboard } from '../src/dashboard/server.js';
import { launchBrowser } from './cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = path.join(ROOT, 'docs', 'screenshots');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function inputExpression(command) {
  return "(function(){var t=document.getElementById('shell-input');var s=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;s.call(t," + JSON.stringify(command) + ");t.dispatchEvent(new Event('input',{bubbles:true}));document.getElementById('shell-form').requestSubmit();return true;})()";
}

function assert(condition, message) { if (!condition) throw new Error('UI verification failed: ' + message); }

export async function verifyUi({ external = true, screenshots = true } = {}) {
  const result = { ok: false, checks: [], measurements: {}, screenshotDir: screenshots ? 'docs/screenshots' : null };
  await fsp.mkdir(SHOTS, { recursive: true });
  const sys = await boot({ storage: new MemoryStorage(), fresh: true, cwd: ROOT, init: true });
  let dash = null;
  let browser = null;
  try {
    dash = await startDashboard({ kernel: sys.kernel, port: 0 });
    browser = await launchBrowser({ width: 1440, height: 1100, url: dash.url });
    const cdp = browser.cdp;

    await cdp.waitFor("document.body.dataset.link === 'online'", { timeoutMs: 12000 });
    assert((await cdp.evaluate('document.title')).includes('NOCTIS'), 'document title');
    const initial = JSON.parse(await cdp.evaluate("JSON.stringify({videoWidth:innerWidth,input:!!document.getElementById('shell-input'),tabs:document.querySelectorAll('[role=tab]').length,text:document.body.innerText})"));
    assert(initial.input, 'shell input exists');
    assert(initial.text.includes('进程') && initial.text.includes('线程') && initial.text.includes('协程') && initial.text.includes('网络'), 'core telemetry panels visible');
    result.checks.push('page loads online and renders process/thread/coroutine/network telemetry');

    async function runCommand(command, needle, timeoutMs = 15000) {
      await cdp.evaluate(inputExpression(command));
      await cdp.waitFor("document.getElementById('shell-transcript').innerText.includes(" + JSON.stringify(needle) + ")", { timeoutMs, intervalMs: 120 });
      result.checks.push('shell: ' + command);
    }

    await runCommand('uname -a', 'NOCTIS noctis 0.1.0');
    await runCommand('run /home/guest/demos/concurrency.js', 'all three concurrency levels exercised.', 15000);
    if (external) await runCommand('net fetch https://example.com', 'Example Domain', 22000);

    await sleep(2600); // let the 2s telemetry poll pick up the recorded threads/coroutines
    const after = JSON.parse(await cdp.evaluate("JSON.stringify({text:document.body.innerText,threadsTab:document.getElementById('tab-threads-count').textContent.trim(),corosTab:document.getElementById('tab-coroutines-count').textContent.trim(),link:document.body.dataset.link})"));
    assert(after.link === 'online', 'link remains online after commands');
    assert(after.text.includes('worker-1'), 'worker threads appear in telemetry');
    assert(after.text.includes('concurrency.js'), 'process list includes the concurrency demo');

    const selected = await cdp.evaluate("(function(){var t=document.getElementById('tab-coroutines');t.click();return t.getAttribute('aria-selected');})()");
    await sleep(200);
    const coroState = JSON.parse(await cdp.evaluate("JSON.stringify({selected:document.getElementById('tab-coroutines').getAttribute('aria-selected'),text:document.body.innerText,visible:!!document.getElementById('panel-coroutines')&&!document.getElementById('panel-coroutines').hidden})"));
    assert(coroState.selected === 'true', 'coroutine tab becomes selected');
    assert(coroState.text.includes('ticker'), 'completed coroutines are visible after switching tab');
    result.checks.push('thread/coroutine tab switch reveals completed coroutine records');

    // Back to thread tab for the canonical screenshot.
    await cdp.evaluate("document.getElementById('tab-threads').click()");
    await sleep(200);
    result.measurements.desktop = await cdp.evaluate("JSON.stringify({innerWidth,innerHeight,scrollWidth:document.documentElement.scrollWidth,scrollHeight:document.documentElement.scrollHeight,overflow:document.documentElement.scrollWidth>innerWidth+1})");
    assert(!JSON.parse(result.measurements.desktop).overflow, 'no horizontal overflow at desktop width');
    if (screenshots) {
      await cdp.screenshot({ path: path.join(SHOTS, 'control-room.png'), fullPage: false });
      await cdp.screenshot({ path: path.join(SHOTS, 'control-room-full.png'), fullPage: true });
    }
    result.checks.push('desktop 1440-class screenshot captured');

    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    await sleep(500);
    const mobile = JSON.parse(await cdp.evaluate("JSON.stringify({innerWidth,innerHeight,scrollWidth:document.documentElement.scrollWidth,scrollHeight:document.documentElement.scrollHeight,overflow:document.documentElement.scrollWidth>innerWidth+1,inputWidth:Math.round(document.getElementById('shell-input').getBoundingClientRect().width),input:!!document.getElementById('shell-input')})"));
    result.measurements.mobile = mobile;
    assert(mobile.innerWidth === 390 && mobile.innerHeight === 844, 'emulated mobile viewport is 390x844');
    assert(!mobile.overflow && mobile.inputWidth > 100, 'no mobile horizontal overflow and shell input remains usable');
    if (screenshots) await cdp.screenshot({ path: path.join(SHOTS, 'control-room-mobile.png'), fullPage: false });
    await cdp.send('Emulation.clearDeviceMetricsOverride');
    result.checks.push('390x844 viewport: no horizontal overflow, shell input usable, screenshot captured');

    if (browser.errors.length) throw new Error('browser reported errors: ' + browser.errors.join(' | '));
    result.checks.push('zero console errors or runtime exceptions');
    result.ok = true;
    return result;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (dash) await dash.close().catch(() => {});
    await sys.shutdown().catch(() => {});
    await sleep(80);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const res = await verifyUi({ external: !process.argv.includes('--no-external'), screenshots: !process.argv.includes('--no-screenshots') });
    console.log(JSON.stringify(res, null, 2));
  } catch (error) {
    console.error('UI verification error: ' + (error.stack || error.message || error));
    process.exitCode = 1;
  }
}
