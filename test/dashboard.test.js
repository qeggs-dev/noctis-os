import test from 'node:test';
import assert from 'node:assert/strict';
import { bootForTest } from './helpers.js';
import { startDashboard } from '../src/dashboard/server.js';

async function call(kernel, url, options = {}) {
  return await kernel.network.httpRequest(url, { timeoutMs: 8000, ...options });
}

test('control room: static UI, state JSON, shell exec, file and error routes', async () => {
  const sys = await bootForTest({ init: true });
  let after = 0;
  let dash = null;
  try {
    dash = await startDashboard({ kernel: sys.kernel, port: 0, afterExec: () => { after += 1; } });
    assert.match(dash.url, /^http:\/\/127\.0\.0\.1:\d+$/);

    let r = await call(sys.kernel, dash.url + '/');
    assert.equal(r.status, 200);
    assert.match(String(r.headers['content-type']), /text\/html/);
    assert.match(r.bodyText, /NOCTIS/);
    assert.match(r.bodyText, /dashboard\.css/);
    r = await call(sys.kernel, dash.url + '/assets/dashboard.css');
    assert.equal(r.status, 200);
    assert.match(String(r.headers['content-type']), /text\/css/);
    r = await call(sys.kernel, dash.url + '/assets/dashboard.js');
    assert.equal(r.status, 200);
    assert.match(String(r.headers['content-type']), /javascript/);
    assert.equal((await call(sys.kernel, dash.url + '/not-a-page')).status, 404);

    r = await call(sys.kernel, dash.url + '/api/health');
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.bodyText).ok, true);

    r = await call(sys.kernel, dash.url + '/api/state');
    assert.equal(r.status, 200, r.bodyText.slice(0, 200));
    const state = JSON.parse(r.bodyText);
    for (const key of ['identity', 'clock', 'counts', 'processes', 'threads', 'coroutines', 'network', 'filesystem', 'events', 'system']) {
      assert.ok(key in state, 'missing state key ' + key);
    }
    assert.equal(state.identity.name, 'NOCTIS');
    assert.equal(state.identity.hostname, 'noctis');
    assert.ok(state.counts.processes >= 1);
    assert.ok(state.counts.listeners >= 1);
    assert.ok(state.network.listeners.some((l) => l.label === 'control-room'));
    assert.ok(state.processes.some((p) => p.pid === 1 && p.name === 'init'));
    assert.ok(Array.isArray(state.threads));
    assert.ok(Array.isArray(state.events));

    r = await call(sys.kernel, dash.url + '/api/exec', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ command: 'ps' }) });
    assert.equal(r.status, 200);
    let body = JSON.parse(r.bodyText);
    assert.equal(body.ok, true);
    assert.equal(body.exitCode, 0);
    assert.match(body.stdout, /init/);
    assert.equal(after, 1);

    r = await call(sys.kernel, dash.url + '/api/exec', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ command: 'cd demos; pwd' }) });
    body = JSON.parse(r.bodyText);
    assert.equal(body.cwd, '/home/guest/demos');
    assert.equal(body.stdout, '/home/guest/demos\n');

    r = await call(sys.kernel, dash.url + '/api/exec', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ command: 'no-such-command' }) });
    body = JSON.parse(r.bodyText);
    assert.equal(body.exitCode, 127);
    assert.match(body.stderr, /command not found/);

    r = await call(sys.kernel, dash.url + '/api/exec', { method: 'POST', body: '{bad' });
    assert.equal(r.status, 400);
    r = await call(sys.kernel, dash.url + '/api/exec', { method: 'POST', body: JSON.stringify({ command: '   ' }) });
    assert.equal(r.status, 400);
    r = await call(sys.kernel, dash.url + '/api/exec');
    assert.equal(r.status, 405);

    r = await call(sys.kernel, dash.url + '/api/file?path=/etc/motd');
    assert.equal(r.status, 200);
    body = JSON.parse(r.bodyText);
    assert.equal(body.ok, true);
    assert.match(body.content, /NOCTIS/);
    assert.ok(body.size > 10);
    r = await call(sys.kernel, dash.url + '/api/file?path=/home/guest/README.md');
    assert.equal(JSON.parse(r.bodyText).ok, true);
    r = await call(sys.kernel, dash.url + '/api/file?path=/home/guest');
    assert.equal(r.status, 400);
    r = await call(sys.kernel, dash.url + '/api/file?path=/no/such/file');
    assert.equal(r.status, 404);
    r = await call(sys.kernel, dash.url + '/api/file');
    assert.equal(r.status, 400);
    r = await call(sys.kernel, dash.url + '/api/nope');
    assert.equal(r.status, 404);

    // The front-end polls state: a second poll must stay JSON-serialisable and healthy.
    r = await call(sys.kernel, dash.url + '/api/state');
    assert.equal(r.status, 200);
    assert.equal(JSON.parse(r.bodyText).counts.listeners >= 1, true);

    await dash.close();
    dash = null;
    sys.kernel.refreshProcfs();
    assert.equal(sys.kernel.snapshot().counts.listeners >= 0, true);
  } finally {
    if (dash) await dash.close().catch(() => {});
    await sys.shutdown();
  }
});
