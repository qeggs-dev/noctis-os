(function () {
  'use strict';

  /* NOCTIS / 夜序 — observatory console client.
     Vanilla JS, same-origin only. Polls /api/state every 2s; the shell posts to /api/exec. */

  var POLL_MS = 2000;
  var EXEC_TIMEOUT_MS = 60000;
  var HISTORY_LIMIT = 60;
  var HISTORY_KEY = 'noctis.shell.history.v1';
  var ORBIT_CAP = 48;
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  var $ = function (id) { return document.getElementById(id); };

  /* ------------------------------------------------------------------
     Formatting helpers
     ------------------------------------------------------------------ */
  function pad2(n) { return String(n).padStart(2, '0'); }

  function toNum(value, fallback) {
    var n = Number(value);
    if (value === null || value === undefined || value === '' || !Number.isFinite(n)) return fallback;
    return n;
  }

  function countValue(value, fallback) { return toNum(value, fallback); }

  function safeText(value, fallback) {
    if (value === null || value === undefined) return fallback === undefined ? '—' : fallback;
    var s = String(value);
    return s === '' ? (fallback === undefined ? '—' : fallback) : s;
  }

  function asArray(value) { return Array.isArray(value) ? value : []; }

  function asObject(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  }

  function fmtInt(value) {
    var n = Math.round(toNum(value, 0));
    var sign = n < 0 ? '-' : '';
    return sign + String(Math.abs(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }

  function fmtBytes(value) {
    var n = Math.max(0, toNum(value, 0));
    if (n < 1024) return fmtInt(n) + ' B';
    var units = ['KiB', 'MiB', 'GiB', 'TiB'];
    var i = -1;
    do { n /= 1024; i += 1; } while (n >= 1024 && i < units.length - 1);
    var digits = n >= 100 ? 0 : (n >= 10 ? 1 : 2);
    return Number(n.toFixed(digits)) + ' ' + units[i];
  }

  function fmtMs(value) {
    var n = Math.max(0, toNum(value, 0));
    if (n < 1000) return (Math.round(n * 10) / 10) + ' ms';
    if (n < 60000) return (n / 1000).toFixed(2) + ' s';
    return Math.floor(n / 60000) + ' min ' + Math.round((n % 60000) / 1000) + ' s';
  }

  function fmtDuration(ms) {
    var total = Math.floor(Math.max(0, toNum(ms, 0)) / 1000);
    var days = Math.floor(total / 86400);
    total -= days * 86400;
    var h = Math.floor(total / 3600);
    total -= h * 3600;
    var m = Math.floor(total / 60);
    var s = total - m * 60;
    var core = pad2(h) + ':' + pad2(m) + ':' + pad2(s);
    return days > 0 ? days + 'd ' + core : core;
  }

  function fmtRelativeUptime(ms) {
    var n = Math.max(0, toNum(ms, 0));
    if (n < 1000) return 'T+' + Math.round(n) + 'ms';
    if (n < 60000) return 'T+' + (n / 1000).toFixed(1) + 's';
    return 'T+' + fmtDuration(n);
  }

  function fmtClock(d) {
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function fmtDate(d) {
    return d.getFullYear() + '.' + pad2(d.getMonth() + 1) + '.' + pad2(d.getDate());
  }

  function fmtDateTime(d) {
    return fmtDate(d) + ' ' + fmtClock(d);
  }

  function fmtOffset(d) {
    var off = -d.getTimezoneOffset();
    var abs = Math.abs(off);
    return 'UTC' + (off >= 0 ? '+' : '-') + pad2(Math.floor(abs / 60)) + ':' + pad2(abs % 60);
  }

  /* Timestamps may arrive as epoch ms, ISO strings, or small uptime-relative numbers. */
  function fmtMoment(value) {
    if (value === null || value === undefined || value === '') return '—';
    if (typeof value === 'number' && Number.isFinite(value)) {
      if (value >= 1e11) return fmtClock(new Date(value));
      return fmtRelativeUptime(value);
    }
    if (typeof value === 'string') {
      var trimmed = value.trim();
      if (trimmed !== '' && /^-?\d+(?:\.\d+)?$/.test(trimmed)) return fmtMoment(Number(trimmed));
      var parsed = new Date(value);
      if (!Number.isNaN(parsed.getTime())) return fmtClock(parsed);
      return value;
    }
    var fallback = new Date(value);
    return Number.isNaN(fallback.getTime()) ? String(value) : fmtClock(fallback);
  }

  function normState(value) {
    return String(value === null || value === undefined ? '' : value).trim().toLowerCase();
  }

  function stateTone(state) {
    var k = normState(state);
    if (!k) return 'idle';
    if (/(fail|error|kill|cancel|abort|crash|timeout|dead)/.test(k)) return 'error';
    if (/(exit|complete|done|finish|ok|success|stop)/.test(k)) return 'done';
    if (/(block|wait|sleep|pending|created|new|queued|suspend|yield)/.test(k)) return 'wait';
    if (/(run|active|live|execut|working|busy|ready)/.test(k)) return 'live';
    return 'idle';
  }

  function isActiveState(state) {
    var tone = stateTone(state);
    return tone === 'live' || tone === 'wait';
  }

  function countActive(list) {
    var n = 0;
    for (var i = 0; i < list.length; i += 1) {
      if (isActiveState(asObject(list[i]).state)) n += 1;
    }
    return n;
  }

  function levelTone(level) {
    var k = normState(level);
    if (/(err|fail|fatal|crit)/.test(k)) return 'error';
    if (/warn/.test(k)) return 'warn';
    if (/(ok|success|pass)/.test(k)) return 'success';
    if (/(debug|trace)/.test(k)) return 'debug';
    return 'info';
  }

  /* ------------------------------------------------------------------
     Small DOM helpers — dynamic text always goes through textContent.
     ------------------------------------------------------------------ */
  function setText(target, value) {
    var node = typeof target === 'string' ? $(target) : target;
    if (!node) return;
    var next = value === null || value === undefined ? '' : String(value);
    if (node.textContent !== next) node.textContent = next;
  }

  function toggleClass(id, name, force) {
    var node = $(id);
    if (node) node.classList.toggle(name, !!force);
  }

  function tdNode(text, className, title) {
    var td = document.createElement('td');
    if (className) td.className = className;
    td.textContent = text === null || text === undefined || text === '' ? '—' : String(text);
    if (title) td.title = String(title);
    return td;
  }

  function fillEmptyState(container, title, hint) {
    container.classList.add('empty-state');
    var star = document.createElement('span');
    star.className = 'empty-state__star';
    star.setAttribute('aria-hidden', 'true');
    star.textContent = '✦';
    var head = document.createElement('p');
    head.className = 'empty-state__title';
    head.textContent = title;
    var note = document.createElement('p');
    note.className = 'empty-state__hint';
    note.textContent = hint;
    container.append(star, head, note);
    return container;
  }

  function emptyStateRow(colspan, title, hint) {
    var tr = document.createElement('tr');
    tr.className = 'empty-row';
    var td = document.createElement('td');
    td.colSpan = colspan;
    td.append(fillEmptyState(document.createElement('div'), title, hint));
    tr.append(td);
    return tr;
  }

  function stateCell(state, exitCode) {
    var td = document.createElement('td');
    var badge = document.createElement('span');
    var label = document.createElement('span');
    var text = state === null || state === undefined || state === '' ? 'unknown' : String(state);
    badge.className = 'state';
    badge.dataset.tone = stateTone(text);
    label.className = 'state__label';
    label.textContent = text;
    badge.append(label);
    if (exitCode !== undefined && exitCode !== null && exitCode !== '') {
      var exit = document.createElement('span');
      exit.className = 'state__exit';
      exit.textContent = '· ' + exitCode;
      exit.title = '退出码 ' + exitCode;
      badge.append(exit);
    }
    td.append(badge);
    return td;
  }

  /* ------------------------------------------------------------------
     Renderers
     ------------------------------------------------------------------ */
  var sig = {
    processes: null, threads: null, coroutines: null, listeners: null,
    requests: null, recent: null, events: null, orbit: null
  };

  function renderProcesses(procs) {
    var signature = JSON.stringify(procs);
    if (signature === sig.processes) return;
    sig.processes = signature;
    var body = $('processes-body');
    if (!body) return;
    var frag = document.createDocumentFragment();
    if (!procs.length) {
      frag.append(emptyStateRow(6, '尚未观测到进程', '当内核派生第一个 VM 上下文时，进程会出现在这条轨道上。'));
    } else {
      procs.forEach(function (raw) {
        var p = asObject(raw);
        var tr = document.createElement('tr');
        tr.append(tdNode(p.pid === undefined || p.pid === null ? '—' : String(p.pid), 'cell-id cell-pid'));
        tr.append(tdNode(p.ppid === undefined || p.ppid === null ? '—' : String(p.ppid), 'cell-muted hide-sm'));
        var name = safeText(p.name, 'unnamed');
        tr.append(tdNode(name, 'cell-name', name));
        tr.append(stateCell(p.state, p.exitCode));
        tr.append(tdNode(p.threads === undefined || p.threads === null ? '—' : fmtInt(p.threads), 'is-num cell-threads'));
        tr.append(tdNode(fmtMoment(p.startedAt), 'cell-time hide-sm'));
        frag.append(tr);
      });
    }
    body.replaceChildren(frag);
  }

  function renderThreads(threads) {
    var signature = JSON.stringify(threads);
    if (signature === sig.threads) return;
    sig.threads = signature;
    var body = $('threads-body');
    if (!body) return;
    var frag = document.createDocumentFragment();
    if (!threads.length) {
      frag.append(emptyStateRow(5, '暂无内核线程', '线程是同一进程内的执行流；内核创建第一个线程后，TID 会出现在这里。'));
    } else {
      threads.forEach(function (raw) {
        var t = asObject(raw);
        var tr = document.createElement('tr');
        tr.append(tdNode(t.tid === undefined || t.tid === null ? '—' : String(t.tid), 'cell-id'));
        tr.append(tdNode(t.pid === undefined || t.pid === null ? '—' : String(t.pid), 'cell-muted hide-sm'));
        var name = safeText(t.name, 'unnamed');
        tr.append(tdNode(name, 'cell-name', name));
        tr.append(stateCell(t.state));
        tr.append(tdNode(fmtMoment(t.startedAt), 'cell-time hide-sm'));
        frag.append(tr);
      });
    }
    body.replaceChildren(frag);
  }

  function renderCoroutines(coros) {
    var signature = JSON.stringify(coros);
    if (signature === sig.coroutines) return;
    sig.coroutines = signature;
    var body = $('coroutines-body');
    if (!body) return;
    var frag = document.createDocumentFragment();
    if (!coros.length) {
      frag.append(emptyStateRow(7, '暂无用户协程', '协程在同一个线程内显式 yield 让出；spawn 一个生成器后，CID 会出现在这里。'));
    } else {
      coros.forEach(function (raw) {
        var c = asObject(raw);
        var tr = document.createElement('tr');
        tr.append(tdNode(c.cid === undefined || c.cid === null ? '—' : String(c.cid), 'cell-id'));
        tr.append(tdNode(c.pid === undefined || c.pid === null ? '—' : String(c.pid), 'cell-muted hide-sm'));
        tr.append(tdNode(c.tid === undefined || c.tid === null ? '—' : String(c.tid), 'cell-muted hide-sm'));
        var name = safeText(c.name, 'unnamed');
        tr.append(tdNode(name, 'cell-name', name));
        tr.append(stateCell(c.state));
        tr.append(tdNode(c.steps === undefined || c.steps === null ? '—' : fmtInt(c.steps), 'is-num cell-steps'));
        tr.append(tdNode(fmtMoment(c.createdAt), 'cell-time hide-sm'));
        frag.append(tr);
      });
    }
    body.replaceChildren(frag);
  }

  function renderOrbit(procs, threads, coros) {
    var key = [
      procs.length, threads.length, coros.length,
      countActive(procs), countActive(threads), countActive(coros)
    ].join('|');
    if (key === sig.orbit) return;
    sig.orbit = key;
    var host = $('orbit-nodes');
    if (!host) return;
    var rings = [
      { list: procs, rx: 50, ry: 29, kind: 'process', offset: -Math.PI / 2 },
      { list: threads, rx: 96, ry: 56, kind: 'thread', offset: -Math.PI / 2 + 0.5 },
      { list: coros, rx: 140, ry: 83, kind: 'coroutine', offset: -Math.PI / 2 - 0.45 }
    ];
    var frag = document.createDocumentFragment();
    rings.forEach(function (ring) {
      var total = ring.list.length;
      if (total === 0) return;
      var shown = Math.min(total, ORBIT_CAP);
      for (var i = 0; i < shown; i += 1) {
        var item = asObject(ring.list[Math.floor(i * total / shown)]);
        var angle = ring.offset + (i / shown) * Math.PI * 2;
        var live = isActiveState(item.state);
        var dot = document.createElementNS(SVG_NS, 'circle');
        dot.setAttribute('cx', (190 + ring.rx * Math.cos(angle)).toFixed(2));
        dot.setAttribute('cy', (130 + ring.ry * Math.sin(angle)).toFixed(2));
        dot.setAttribute('r', live ? '3.1' : '2.1');
        dot.setAttribute('class', 'orbit-node orbit-node--' + ring.kind + (live ? ' is-live' : ' is-dim'));
        frag.append(dot);
      }
    });
    host.replaceChildren(frag);
  }

  function listenerAddress(l) {
    var host = l.host === undefined || l.host === null || l.host === '' ? '0.0.0.0' : String(l.host);
    if (host.indexOf(':') !== -1 && host.charAt(0) !== '[') host = '[' + host + ']';
    var port = l.port === undefined || l.port === null ? '?' : String(l.port);
    return (l.kind ? String(l.kind) : 'tcp') + '://' + host + ':' + port;
  }

  function renderListeners(listeners) {
    var signature = JSON.stringify(listeners);
    if (signature === sig.listeners) return;
    sig.listeners = signature;
    var host = $('listeners-list');
    if (!host) return;
    var frag = document.createDocumentFragment();
    if (!listeners.length) {
      frag.append(fillEmptyState(
        document.createElement('div'),
        '监听座空着',
        '内核还没有打开监听端口。在终端里启动一个 HTTP 或 TCP 服务，这里就会亮起一座。'
      ));
    } else {
      listeners.forEach(function (raw) {
        var l = asObject(raw);
        var card = document.createElement('article');
        card.className = 'listener';
        var top = document.createElement('div');
        top.className = 'listener__top';
        var kind = normState(l.kind) || 'tcp';
        var proto = document.createElement('span');
        proto.className = 'proto-chip';
        proto.dataset.kind = kind;
        proto.textContent = kind.toUpperCase();
        var label = document.createElement('span');
        label.className = 'listener__label';
        label.textContent = safeText(l.label, 'listener');
        var req = document.createElement('span');
        req.className = 'listener__req';
        req.textContent = fmtInt(toNum(l.requests, 0)) + ' 次请求';
        top.append(proto, label, req);
        var addr = document.createElement('p');
        addr.className = 'listener__addr';
        addr.textContent = listenerAddress(l);
        var meta = document.createElement('div');
        meta.className = 'listener__meta';
        var since = document.createElement('span');
        since.textContent = '始于 ' + fmtMoment(l.startedAt);
        meta.append(since);
        if (l.id !== undefined && l.id !== null) {
          var idSpan = document.createElement('span');
          idSpan.textContent = 'LISTEN #' + l.id;
          meta.append(idSpan);
        }
        card.append(top, addr, meta);
        frag.append(card);
      });
    }
    host.replaceChildren(frag);
  }

  function requestStatus(r) {
    var status = Number(r.status);
    var errorText = r.error === undefined || r.error === null ? '' : String(r.error);
    if (Number.isFinite(status) && status > 0) {
      var kind = 'ok';
      if (status >= 500) kind = 'server';
      else if (status >= 400) kind = 'client';
      else if (status >= 300) kind = 'redirect';
      return { text: String(status), kind: kind, title: errorText || ('HTTP ' + status) };
    }
    var st = normState(r.state);
    if (errorText || /(err|fail|abort|timeout)/.test(st)) {
      return { text: 'ERR', kind: 'error', title: errorText || '请求失败' };
    }
    return { text: '在途', kind: 'pending', title: '请求仍在途中' };
  }

  function renderRequests(requests) {
    var signature = JSON.stringify(requests);
    if (signature === sig.requests) return;
    sig.requests = signature;
    var body = $('requests-body');
    if (!body) return;
    var frag = document.createDocumentFragment();
    if (!requests.length) {
      frag.append(emptyStateRow(6, '尚无请求航迹', '当内核或工作负载发起 HTTP 请求时，它会按时间出现在这里。'));
    } else {
      requests.forEach(function (raw) {
        var r = asObject(raw);
        var tr = document.createElement('tr');
        tr.append(tdNode(fmtMoment(r.at), 'cell-time hide-sm'));
        tr.append(tdNode(safeText(r.method, '—'), 'cell-method'));
        var tdUrl = document.createElement('td');
        var url = document.createElement('span');
        url.className = 'url-text';
        url.textContent = safeText(r.url, '—');
        if (r.url !== undefined && r.url !== null) url.title = String(r.url);
        tdUrl.append(url);
        var errText = r.error === undefined || r.error === null || r.error === '' ? '' : String(r.error);
        if (errText) {
          var err = document.createElement('span');
          err.className = 'url-error';
          err.textContent = '! ' + errText;
          err.title = errText;
          tdUrl.append(err);
        }
        tr.append(tdUrl);
        var info = requestStatus(r);
        var tdStatus = document.createElement('td');
        var chip = document.createElement('span');
        chip.className = 'http-status';
        chip.dataset.kind = info.kind;
        chip.textContent = info.text;
        chip.title = info.title;
        tdStatus.append(chip);
        tr.append(tdStatus);
        tr.append(tdNode(r.elapsedMs === undefined || r.elapsedMs === null ? '—' : fmtMs(r.elapsedMs), 'is-num cell-latency'));
        tr.append(tdNode(r.bytes === undefined || r.bytes === null ? '—' : fmtBytes(r.bytes), 'is-num cell-bytes hide-sm'));
        frag.append(tr);
      });
    }
    body.replaceChildren(frag);
  }

  function renderRecent(recent) {
    var signature = JSON.stringify(recent);
    if (signature === sig.recent) return;
    sig.recent = signature;
    var host = $('network-recent');
    if (!host) return;
    var frag = document.createDocumentFragment();
    if (!recent.length) {
      var empty = document.createElement('li');
      empty.className = 'wire-empty';
      empty.textContent = '尚无网络事件。';
      frag.append(empty);
    } else {
      recent.forEach(function (entry) {
        var li = document.createElement('li');
        li.className = 'wire-item';
        li.textContent = typeof entry === 'string' ? entry : JSON.stringify(entry);
        frag.append(li);
      });
    }
    host.replaceChildren(frag);
  }

  function renderEvents(events) {
    var signature = JSON.stringify(events);
    if (signature === sig.events) return;
    sig.events = signature;
    var host = $('events-list');
    if (!host) return;
    var frag = document.createDocumentFragment();
    if (!events.length) {
      frag.append(fillEmptyState(document.createElement('li'), '静夜无声', '尚无内核事件。事件抵达后按 seq 倒序排列在这里。'));
      host.replaceChildren(frag);
      return;
    }
    var rows = events.map(function (entry, index) { return { e: asObject(entry), i: index }; });
    rows.sort(function (a, b) {
      var sa = toNum(a.e.seq, -Infinity);
      var sb = toNum(b.e.seq, -Infinity);
      if (sa !== sb) return sb > sa ? 1 : -1;
      var ta = toNum(a.e.ts, 0);
      var tb = toNum(b.e.ts, 0);
      if (ta !== tb) return tb - ta;
      return b.i - a.i;
    });
    rows.forEach(function (row) {
      var e = row.e;
      var li = document.createElement('li');
      li.className = 'event';
      li.dataset.tone = levelTone(e.level);
      var time = document.createElement('span');
      time.className = 'event__time';
      time.textContent = fmtMoment(e.ts);
      var seq = document.createElement('span');
      seq.className = 'event__seq';
      var seqNum = toNum(e.seq, null);
      seq.textContent = seqNum === null ? '#—' : '#' + String(seqNum).padStart(4, '0');
      var level = document.createElement('span');
      level.className = 'event__level';
      level.textContent = safeText(e.level, 'info').toUpperCase();
      var source = document.createElement('span');
      source.className = 'event__source';
      source.textContent = safeText(e.source, 'kernel');
      var msg = document.createElement('p');
      msg.className = 'event__msg';
      msg.textContent = safeText(e.message, '—');
      li.append(time, seq, level, source, msg);
      frag.append(li);
    });
    host.replaceChildren(frag);
  }

  /* ------------------------------------------------------------------
     State application
     ------------------------------------------------------------------ */
  var stateLoaded = false;
  var lastState = null;
  var lastGoodAt = 0;
  var clockOffset = 0;
  var uptimeBase = 0;
  var uptimeAnchor = 0;
  var pollInFlight = false;

  function applyState(raw) {
    var st = asObject(raw);
    var identity = asObject(st.identity);
    var counts = asObject(st.counts);
    var clock = asObject(st.clock);
    var procs = asArray(st.processes);
    var threads = asArray(st.threads);
    var coros = asArray(st.coroutines);
    var network = asObject(st.network);
    var stats = asObject(network.stats);
    var listeners = asArray(network.listeners);
    var requests = asArray(network.requests);
    var recent = asArray(network.recent);
    var filesystem = asObject(st.filesystem);
    var events = asArray(st.events);
    var system = asObject(st.system);
    var memory = asObject(system.memory);

    stateLoaded = true;

    /* identity */
    var name = identity.name ? String(identity.name) : 'NOCTIS';
    setText('brand-name', name);
    if (identity.tagline !== undefined && identity.tagline !== null && String(identity.tagline).trim() !== '') {
      setText('identity-tagline', String(identity.tagline));
    }
    var host = identity.hostname ? String(identity.hostname) : 'noctis';
    var user = identity.user ? String(identity.user) : 'guest';
    var version = identity.version ? String(identity.version).replace(/^v/i, '') : '';
    setText('station-user', user);
    setText('station-host', host);
    setText('station-version', version ? 'v' + version : 'v—');
    setText('footer-version', version ? 'v' + version : 'v—');
    document.title = name + ' · 夜序 — 夜间天文台控制台';
    updateShellIdentity({ user: user, hostname: host });

    /* clock anchoring: use the server instant, tick locally between polls */
    var clockNow = Date.parse(clock.now);
    if (Number.isFinite(clockNow)) clockOffset = clockNow - Date.now();
    var uptimeRaw = clock.uptimeMs;
    var uptimeMs = uptimeRaw === null || uptimeRaw === undefined || uptimeRaw === '' ? NaN : Number(uptimeRaw);
    if (!Number.isFinite(uptimeMs)) {
      var bootMs = Date.parse(clock.bootAt);
      uptimeMs = Number.isFinite(bootMs) ? Math.max(0, (Number.isFinite(clockNow) ? clockNow : Date.now()) - bootMs) : 0;
    }
    uptimeBase = Math.max(0, uptimeMs);
    uptimeAnchor = performance.now();
    var bootDate = new Date(clock.bootAt);
    if (Number.isNaN(bootDate.getTime())) {
      bootDate = new Date((Number.isFinite(clockNow) ? clockNow : Date.now()) - uptimeBase);
    }
    setText('boot-at', fmtDateTime(bootDate));
    setText('last-sync', '刚刚');

    /* system */
    var node = system.node ? String(system.node) : '';
    setText('watch-node', node || '—');
    setText('footer-node', node || '—');
    var platform = [system.platform, system.arch].filter(Boolean).join(' · ');
    setText('footer-platform', platform || '—');
    var memParts = [];
    if (memory.rss !== undefined && memory.rss !== null) memParts.push(fmtBytes(memory.rss));
    if (memory.heapUsed !== undefined && memory.heapUsed !== null) memParts.push('heap ' + fmtBytes(memory.heapUsed));
    setText('footer-memory', memParts.length ? memParts.join(' / ') : '—');

    /* counts & metrics */
    var nProc = countValue(counts.processes, procs.length);
    var nThread = countValue(counts.threads, threads.length);
    var nCoro = countValue(counts.coroutines, coros.length);
    var nListen = countValue(counts.listeners, listeners.length);
    var nConn = countValue(counts.connections, 0);
    var pActive = countActive(procs);
    var tActive = countActive(threads);
    var cActive = countActive(coros);
    setText('stat-processes', fmtInt(nProc));
    setText('stat-processes-sub', '活跃 ' + fmtInt(pActive) + ' · 已终止 ' + fmtInt(Math.max(0, nProc - pActive)));
    setText('stat-threads', fmtInt(nThread));
    setText('stat-threads-sub', '活跃 ' + fmtInt(tActive) + ' · 已终止 ' + fmtInt(Math.max(0, nThread - tActive)));
    setText('stat-coroutines', fmtInt(nCoro));
    setText('stat-coroutines-sub', '活跃 ' + fmtInt(cActive) + ' · 已终止 ' + fmtInt(Math.max(0, nCoro - cActive)));
    setText('stat-network', fmtInt(nListen));
    setText('stat-network-sub', '连接 ' + fmtInt(nConn) + ' · 请求 ' + fmtInt(countValue(stats.requests, 0)));
    setText('overview-tracked', fmtInt(nProc + nThread + nCoro));
    setText('orbit-legend-processes', fmtInt(nProc));
    setText('orbit-legend-threads', fmtInt(nThread));
    setText('orbit-legend-coroutines', fmtInt(nCoro));
    setText('processes-count', fmtInt(nProc) + ' 条');
    setText('tab-threads-count', fmtInt(nThread));
    setText('tab-coroutines-count', fmtInt(nCoro));
    setText('listeners-count', fmtInt(listeners.length));
    setText('requests-count', fmtInt(requests.length));
    setText('recent-count', fmtInt(recent.length));
    setText('events-count', fmtInt(events.length));

    var tracked = nProc + nThread + nCoro;
    var reqTotal = countValue(stats.requests, 0);
    var errTotal = countValue(stats.errors, 0);
    var lede;
    if (tracked <= 0) {
      lede = '轨道静默 — 尚无进程、线程或协程在册。在观测终端执行一条命令，点亮第一条轨道。';
    } else {
      lede = fmtInt(nProc) + ' 个进程、' + fmtInt(nThread) + ' 条内核线程、' + fmtInt(nCoro) + ' 个用户协程在册；网络层累计处理 ' + fmtInt(reqTotal) + ' 次请求' + (errTotal > 0 ? '，其中 ' + fmtInt(errTotal) + ' 次出错' : '') + '。';
    }
    setText('overview-lede', lede);
    var capped = procs.length > ORBIT_CAP || threads.length > ORBIT_CAP || coros.length > ORBIT_CAP;
    setText('orbit-desc', '轨道星图：进程 ' + nProc + ' 个、线程 ' + nThread + ' 条、协程 ' + nCoro + ' 个；亮点为活跃轨迹，暗点为已终止轨迹' + (capped ? '；每环最多绘制 ' + ORBIT_CAP + ' 个采样点' : '') + '。');

    /* network stats */
    setText('net-requests', fmtInt(reqTotal));
    setText('net-active', fmtInt(countValue(stats.activeRequests, 0)));
    setText('net-errors', fmtInt(errTotal));
    setText('net-dns', fmtInt(countValue(stats.dnsLookups, 0)));
    setText('net-connections', fmtInt(countValue(stats.connectionsOpened, 0)));
    var sent = countValue(stats.bytesSent, 0);
    var received = countValue(stats.bytesReceived, 0);
    setText('net-sent', fmtBytes(sent));
    setText('net-received', fmtBytes(received));
    setText('net-listeners', fmtInt(nListen));
    setText('network-count', fmtInt(reqTotal) + ' 次');
    toggleClass('net-cell-active', 'is-alert', countValue(stats.activeRequests, 0) > 0);
    toggleClass('net-cell-errors', 'is-danger', errTotal > 0);
    var sentNode = $('net-sent');
    if (sentNode) sentNode.title = fmtInt(sent) + ' 字节';
    var receivedNode = $('net-received');
    if (receivedNode) receivedNode.title = fmtInt(received) + ' 字节';

    /* filesystem */
    var fsFiles = countValue(filesystem.files, 0);
    var fsDirs = countValue(filesystem.dirs, 0);
    var fsBytes = countValue(filesystem.bytes, 0);
    var fsNodes = fsFiles + fsDirs;
    setText('fs-bytes', fmtBytes(fsBytes));
    setText('fs-files', fmtInt(fsFiles));
    setText('fs-dirs', fmtInt(fsDirs));
    setText('fs-nodes', fmtInt(fsNodes));
    var bar = $('fs-bar');
    if (bar) {
      bar.setAttribute('aria-label', fsNodes > 0
        ? '节点构成：文件 ' + fmtInt(fsFiles) + ' 个，目录 ' + fmtInt(fsDirs) + ' 个'
        : '节点构成：空文件树');
    }
    var barFiles = $('fs-bar-files');
    var barDirs = $('fs-bar-dirs');
    if (barFiles) { barFiles.hidden = fsFiles <= 0; barFiles.style.flexGrow = String(Math.max(0, fsFiles)); }
    if (barDirs) { barDirs.hidden = fsDirs <= 0; barDirs.style.flexGrow = String(Math.max(0, fsDirs)); }
    var fsNote;
    if (fsNodes <= 0) {
      fsNote = '空文件树 — 尚无文件或目录。';
    } else {
      var fPct = Math.round((fsFiles / fsNodes) * 100);
      var avg = fsFiles > 0 ? '平均每文件 ' + fmtBytes(fsBytes / fsFiles) : '尚无文件';
      fsNote = '节点构成：文件 ' + fPct + '% / 目录 ' + (100 - fPct) + '%；' + avg + '。';
    }
    setText('fs-ratio', fsNote);

    /* tables & lists (each gated by its own signature) */
    renderProcesses(procs);
    renderThreads(threads);
    renderCoroutines(coros);
    renderListeners(listeners);
    renderRequests(requests);
    renderRecent(recent);
    renderEvents(events);
    renderOrbit(procs, threads, coros);
    syncShellHeight();
  }

  /* ------------------------------------------------------------------
     Clock
     ------------------------------------------------------------------ */
  function tickClock() {
    var now = new Date(Date.now() + clockOffset);
    setText('clock-time', fmtClock(now));
    setText('clock-date', fmtDate(now));
    setText('clock-weekday', WEEKDAYS[now.getDay()]);
    setText('clock-zone', fmtOffset(now));
    var timeNode = $('clock-time');
    if (timeNode) {
      try { timeNode.dateTime = now.toISOString(); } catch (err) { /* non-fatal */ }
    }
    if (stateLoaded) {
      var up = uptimeBase + Math.max(0, performance.now() - uptimeAnchor);
      setText('uptime', 'T+ ' + fmtDuration(up));
      var age = Math.max(0, Date.now() - lastGoodAt);
      setText('last-sync', age < 1500 ? '刚刚' : Math.round(age / 1000) + ' 秒前');
    }
  }

  /* ------------------------------------------------------------------
     Telemetry polling & link state
     ------------------------------------------------------------------ */
  function fetchFailureReason(err) {
    if (!err) return '未知错误';
    if (err.name === 'AbortError') return '请求超时';
    if (typeof err.message === 'string' && err.message.indexOf('HTTP ') === 0) return err.message;
    if (err.message === '遥测数据格式异常') return err.message;
    if (err.name === 'SyntaxError') return '响应解析失败';
    return '网络不可达';
  }

  function setLink(status, reason) {
    document.body.dataset.link = status;
    var pill = $('link-status');
    if (pill) pill.dataset.state = status;
    setText('link-status-text', status === 'online' ? '遥测在线' : (status === 'offline' ? '遥测离线' : '校准遥测…'));
    var banner = $('link-banner');
    if (!banner) return;
    if (status === 'offline') {
      setText('link-banner-title', lastState ? '遥测链路中断 · 正在自动重试' : '遥测尚未接通 · 正在自动重试');
      setText('link-banner-detail', '无法取得遥测（' + (reason || '链路中断') + '）。' + (lastState ? '当前展示的是上次成功校准的数据。' : '尚未取得首帧数据。') + '每 2 秒自动重试，也可手动重新校准。');
      if (banner.hidden) banner.hidden = false;
    } else if (status === 'online') {
      if (!banner.hidden) banner.hidden = true;
    }
    syncShellHeight();
  }

  function setRetryBusy(busy) {
    var button = $('retry-button');
    if (button) button.setAttribute('aria-busy', busy ? 'true' : 'false');
  }

  async function pollState(manual) {
    if (pollInFlight) return;
    pollInFlight = true;
    if (manual) setRetryBusy(true);
    var controller = new AbortController();
    var timer = window.setTimeout(function () { controller.abort(); }, 7000);
    var payload = null;
    var failure = null;
    try {
      var res = await fetch('/api/state', {
        method: 'GET',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { 'Accept': 'application/json' },
        signal: controller.signal
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      payload = await res.json();
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('遥测数据格式异常');
    } catch (err) {
      failure = err;
    }
    window.clearTimeout(timer);
    pollInFlight = false;
    if (manual) setRetryBusy(false);
    if (failure) {
      setLink('offline', fetchFailureReason(failure));
      return;
    }
    lastState = payload;
    lastGoodAt = Date.now();
    try {
      applyState(payload);
      setLink('online');
      tickClock();
    } catch (err) {
      console.error('NOCTIS dashboard: failed to apply state', err);
      setLink('offline', '遥测渲染异常');
    }
  }

  function initLink() {
    var button = $('retry-button');
    if (!button) return;
    button.addEventListener('click', function () {
      if (pollInFlight) return;
      pollState(true);
    });
  }

  /* ------------------------------------------------------------------
     Shell
     ------------------------------------------------------------------ */
  var shell = {
    busy: false,
    history: [],
    cursor: 0,
    draft: '',
    user: 'guest',
    host: 'noctis',
    cwd: '',
    cwdOverride: null
  };
  var announcerTimer = 0;

  function announce(message) {
    var node = $('shell-announcer');
    if (!node) return;
    window.clearTimeout(announcerTimer);
    node.textContent = '';
    announcerTimer = window.setTimeout(function () { node.textContent = message; }, 40);
  }

  function updateShellIdentity(identity) {
    var user = identity && identity.user ? String(identity.user) : shell.user;
    var host = identity && identity.hostname ? String(identity.hostname) : shell.host;
    shell.user = user;
    shell.host = host;
    if (shell.cwdOverride === null) shell.cwd = user ? '/home/' + user : '';
    setText('shell-prompt', user + '@' + host);
    setText('shell-cwd', shell.cwd || '—');
  }

  function shellPromptText() {
    var cwd = shell.cwd;
    var home = '/home/' + shell.user;
    if (!cwd || cwd === home) cwd = '~';
    else if (cwd.indexOf(home + '/') === 0) cwd = '~' + cwd.slice(home.length);
    return shell.user + '@' + shell.host + ':' + cwd + '$';
  }

  function loadHistory() {
    try {
      var raw = window.localStorage.getItem(HISTORY_KEY);
      var arr = raw ? JSON.parse(raw) : [];
      if (!Array.isArray(arr)) return [];
      return arr.filter(function (item) { return typeof item === 'string' && item.trim() !== ''; }).slice(-HISTORY_LIMIT);
    } catch (err) {
      return [];
    }
  }

  function saveHistory() {
    try {
      window.localStorage.setItem(HISTORY_KEY, JSON.stringify(shell.history.slice(-HISTORY_LIMIT)));
    } catch (err) { /* storage may be unavailable; history stays in memory */ }
  }

  function pushHistory(command) {
    if (shell.history[shell.history.length - 1] !== command) {
      shell.history.push(command);
      if (shell.history.length > HISTORY_LIMIT) shell.history.splice(0, shell.history.length - HISTORY_LIMIT);
      saveHistory();
    }
  }

  function setShellState(state) {
    var node = $('shell-state');
    if (!node) return;
    node.dataset.state = state;
    setText(node, state === 'running' ? '执行中' : '待命');
  }

  function autosizeComposer() {
    var input = $('shell-input');
    if (!input) return;
    input.style.height = 'auto';
    var next = Math.min(input.scrollHeight, 132);
    input.style.height = Math.max(next, 20) + 'px';
    input.style.overflowY = input.scrollHeight > 132 ? 'auto' : 'hidden';
  }

  function setComposerValue(value) {
    var input = $('shell-input');
    if (!input) return;
    input.value = value;
    autosizeComposer();
    var end = value.length;
    try { input.setSelectionRange(end, end); } catch (err) { /* non-fatal */ }
  }

  function clearComposer() {
    var input = $('shell-input');
    if (!input) return;
    input.value = '';
    autosizeComposer();
    shell.cursor = shell.history.length;
    shell.draft = '';
    announce('输入已清空。');
  }

  function insertComposerNewline() {
    var input = $('shell-input');
    if (!input) return;
    var start = input.selectionStart === null ? input.value.length : input.selectionStart;
    var end = input.selectionEnd === null ? start : input.selectionEnd;
    input.setRangeText('\n', start, end, 'end');
    autosizeComposer();
    input.focus({ preventScroll: true });
  }

  function scrollTranscriptToEnd() {
    var transcript = $('shell-transcript');
    if (!transcript) return;
    window.requestAnimationFrame(function () { transcript.scrollTop = transcript.scrollHeight; });
  }

  function trimTranscript() {
    var transcript = $('shell-transcript');
    if (!transcript) return;
    var entries = transcript.querySelectorAll('.entry');
    for (var i = 0; i < entries.length - 60; i += 1) entries[i].remove();
  }

  function onComposerKeydown(event) {
    if (event.isComposing || event.keyCode === 229) return;
    var input = event.currentTarget;
    if (event.key === 'Enter' && !event.shiftKey) {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      submitFromComposer();
      return;
    }
    if (event.key === 'Escape') {
      if (input.value.length > 0) {
        event.preventDefault();
        clearComposer();
      }
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'ArrowUp') {
      if (input.selectionStart !== input.selectionEnd) return;
      if (input.value.slice(0, input.selectionStart).indexOf('\n') !== -1) return;
      if (shell.cursor <= 0) return;
      if (shell.cursor === shell.history.length) shell.draft = input.value;
      event.preventDefault();
      shell.cursor -= 1;
      setComposerValue(shell.history[shell.cursor]);
      return;
    }
    if (event.key === 'ArrowDown') {
      if (input.selectionStart !== input.selectionEnd) return;
      if (input.value.slice(input.selectionEnd).indexOf('\n') !== -1) return;
      if (shell.cursor >= shell.history.length) return;
      event.preventDefault();
      shell.cursor += 1;
      setComposerValue(shell.cursor === shell.history.length ? shell.draft : shell.history[shell.cursor]);
    }
  }

  function submitFromComposer() {
    var input = $('shell-input');
    if (!input) return;
    var command = input.value.trim();
    if (!command) {
      announce('先输入一条命令。');
      input.focus({ preventScroll: true });
      return;
    }
    if (shell.busy) {
      announce('上一条命令仍在执行，请稍候。');
      return;
    }
    input.value = '';
    autosizeComposer();
    shell.cursor = shell.history.length;
    shell.draft = '';
    runCommand(command);
  }

  function finishExecution(entry, pending, data) {
    if (pending.parentNode) pending.remove();
    var ok = data.ok !== false;
    var stdout = data.stdout === undefined || data.stdout === null ? '' : String(data.stdout);
    var stderr = data.stderr === undefined || data.stderr === null ? '' : String(data.stderr);
    var errorText = data.error === undefined || data.error === null ? '' : String(data.error);
    if (stdout !== '') {
      var out = document.createElement('pre');
      out.className = 'entry__out';
      out.textContent = stdout;
      entry.append(out);
    }
    if (stderr !== '') {
      var err = document.createElement('pre');
      err.className = 'entry__err';
      err.textContent = stderr;
      entry.append(err);
    }
    if (errorText !== '') {
      var errorBox = document.createElement('div');
      errorBox.className = 'entry__error';
      errorBox.textContent = errorText;
      entry.append(errorBox);
    }
    if (stdout === '' && stderr === '' && errorText === '' && ok) {
      var muted = document.createElement('pre');
      muted.className = 'entry__out entry__out--empty';
      muted.textContent = '（无输出）';
      entry.append(muted);
    }
    if (!ok && stderr === '' && errorText === '') {
      var failBox = document.createElement('div');
      failBox.className = 'entry__error';
      failBox.textContent = '命令执行失败，内核没有附上更多说明。';
      entry.append(failBox);
    }
    entry.classList.toggle('entry--failed', !ok);
    if (data.cwd !== undefined && data.cwd !== null && String(data.cwd) !== '') {
      shell.cwdOverride = String(data.cwd);
      shell.cwd = shell.cwdOverride;
      setText('shell-cwd', shell.cwd);
    }
    var meta = document.createElement('div');
    meta.className = 'entry__meta';
    var exit = document.createElement('span');
    exit.className = 'entry__exit';
    var code = data.exitCode === undefined || data.exitCode === null || data.exitCode === '' ? null : Number(data.exitCode);
    var codeOk = ok && (code === null || !Number.isFinite(code) || code === 0);
    exit.dataset.ok = codeOk ? 'true' : 'false';
    exit.textContent = code !== null && Number.isFinite(code) ? 'EXIT ' + code : (ok ? 'EXIT —' : 'FAILED');
    meta.append(exit);
    if (data.durationMs !== undefined && data.durationMs !== null && Number.isFinite(Number(data.durationMs))) {
      var duration = document.createElement('span');
      duration.textContent = '用时 ' + fmtMs(Number(data.durationMs));
      meta.append(duration);
    }
    if (shell.cwd) {
      var cwdSpan = document.createElement('span');
      cwdSpan.className = 'entry__cwd';
      cwdSpan.textContent = 'cwd ' + shell.cwd;
      meta.append(cwdSpan);
    }
    entry.append(meta);
    scrollTranscriptToEnd();
  }

  function failExecution(entry, pending, err) {
    if (pending.parentNode) pending.remove();
    var message;
    if (err && err.payload && typeof err.payload === 'object' && err.payload.error) {
      message = String(err.payload.error);
    } else if (err && err.name === 'AbortError') {
      message = '执行超时：内核未在 ' + Math.round(EXEC_TIMEOUT_MS / 1000) + ' 秒内回执。';
    } else if (err && err.name === 'TypeError') {
      message = '无法连接 /api/exec，命令可能未被送达。';
    } else if (err && err.message) {
      message = '执行通道返回 ' + err.message + '。';
    } else {
      message = '未知错误。';
    }
    var box = document.createElement('div');
    box.className = 'entry__error';
    box.textContent = '执行通道异常 — ' + message;
    entry.append(box);
    entry.classList.add('entry--failed');
    var meta = document.createElement('div');
    meta.className = 'entry__meta';
    var exit = document.createElement('span');
    exit.className = 'entry__exit';
    exit.dataset.ok = 'false';
    exit.textContent = 'FAILED';
    meta.append(exit);
    entry.append(meta);
    scrollTranscriptToEnd();
  }

  function runCommand(command) {
    if (shell.busy) return;
    var transcript = $('shell-transcript');
    var input = $('shell-input');
    if (!transcript) return;
    shell.busy = true;
    pushHistory(command);
    shell.cursor = shell.history.length;
    shell.draft = input ? input.value : '';

    var entry = document.createElement('div');
    entry.className = 'entry';
    var echo = document.createElement('div');
    echo.className = 'entry__echo';
    var prompt = document.createElement('span');
    prompt.className = 'entry__prompt';
    prompt.textContent = shellPromptText();
    var cmd = document.createElement('span');
    cmd.className = 'entry__cmd';
    cmd.textContent = command;
    echo.append(prompt, cmd);
    var pending = document.createElement('div');
    pending.className = 'entry__pending';
    pending.textContent = '正在接收内核回执…';
    entry.append(echo, pending);
    transcript.append(entry);
    trimTranscript();
    scrollTranscriptToEnd();
    setShellState('running');

    var controller = new AbortController();
    var timer = window.setTimeout(function () { controller.abort(); }, EXEC_TIMEOUT_MS);
    fetch('/api/exec', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({ command: command }),
      credentials: 'same-origin',
      signal: controller.signal
    }).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (data) {
        if (!res.ok) {
          var e = new Error('HTTP ' + res.status);
          e.payload = data;
          throw e;
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('回执格式异常');
        finishExecution(entry, pending, data);
      });
    }).catch(function (err) {
      failExecution(entry, pending, err);
    }).finally(function () {
      window.clearTimeout(timer);
      shell.busy = false;
      setShellState('idle');
      scrollTranscriptToEnd();
      pollState();
    });
  }

  function initShell() {
    var form = $('shell-form');
    var input = $('shell-input');
    if (!form || !input) return;
    shell.history = loadHistory();
    shell.cursor = shell.history.length;
    shell.draft = '';
    autosizeComposer();
    input.addEventListener('input', autosizeComposer);
    input.addEventListener('keydown', onComposerKeydown);
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      submitFromComposer();
    });
    var newline = $('newline-btn');
    if (newline) newline.addEventListener('click', insertComposerNewline);
    var quick = $('quick-commands');
    if (quick) {
      quick.addEventListener('click', function (event) {
        var target = event.target instanceof Element ? event.target.closest('button[data-command]') : null;
        if (!target) return;
        var command = target.getAttribute('data-command');
        if (!command) return;
        if (shell.busy) {
          announce('上一条命令仍在执行，请稍候。');
          return;
        }
        runCommand(command);
      });
    }
  }

  /* ------------------------------------------------------------------
     Concurrency tabs (APG tabs pattern, automatic activation)
     ------------------------------------------------------------------ */
  function initTabs() {
    var tabs = [$('tab-threads'), $('tab-coroutines')].filter(Boolean);
    if (tabs.length !== 2) return;
    var panels = { threads: $('panel-threads'), coroutines: $('panel-coroutines') };
    function select(name, focus) {
      tabs.forEach(function (tab) {
        var active = tab.dataset.tab === name;
        tab.setAttribute('aria-selected', active ? 'true' : 'false');
        tab.tabIndex = active ? 0 : -1;
        if (panels[tab.dataset.tab]) panels[tab.dataset.tab].hidden = !active;
        if (active && focus) tab.focus();
      });
    }
    tabs.forEach(function (tab, index) {
      tab.addEventListener('click', function () { select(tab.dataset.tab, false); });
      tab.addEventListener('keydown', function (event) {
        var nextIndex = -1;
        if (event.key === 'ArrowRight') nextIndex = (index + 1) % tabs.length;
        else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + tabs.length) % tabs.length;
        else if (event.key === 'Home') nextIndex = 0;
        else if (event.key === 'End') nextIndex = tabs.length - 1;
        if (nextIndex < 0) return;
        event.preventDefault();
        select(tabs[nextIndex].dataset.tab, true);
      });
    });
    select('threads', false);
  }

  /* ------------------------------------------------------------------
     Starfield — deterministic, quiet, static under reduced motion
     ------------------------------------------------------------------ */
  function initStarfield() {
    var canvas = $('starfield');
    if (!canvas || typeof canvas.getContext !== 'function') return;
    var ctx = canvas.getContext('2d');
    if (!ctx) return;
    var motionQuery = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
    var w = 0;
    var h = 0;
    var stars = [];
    var seed = 0x4e4f4354;

    function rand() {
      seed += 0x6d2b79f5;
      var t = seed;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }

    function build() {
      seed = 0x4e4f4354;
      var count = Math.max(70, Math.min(240, Math.round(w * h / 11000)));
      stars = [];
      for (var i = 0; i < count; i += 1) {
        var big = rand() > 0.92;
        stars.push({
          x: rand() * w,
          y: rand() * h,
          r: big ? 0.9 + rand() * 0.9 : 0.35 + rand() * 0.65,
          a: 0.16 + rand() * 0.42,
          phase: rand() * Math.PI * 2,
          speed: 0.00045 + rand() * 0.0011,
          amp: big ? 0.14 : 0.08,
          warm: rand() < 0.08,
          twinkle: rand() > 0.35
        });
      }
    }

    function draw(now) {
      ctx.clearRect(0, 0, w, h);
      var still = motionQuery && motionQuery.matches;
      for (var i = 0; i < stars.length; i += 1) {
        var star = stars[i];
        var alpha = star.a;
        if (!still && star.twinkle) alpha += Math.sin(now * star.speed + star.phase) * star.amp;
        alpha = Math.max(0.04, Math.min(0.95, alpha));
        ctx.beginPath();
        ctx.fillStyle = star.warm ? 'rgba(255, 211, 158, ' + alpha.toFixed(3) + ')' : 'rgba(192, 221, 255, ' + alpha.toFixed(3) + ')';
        ctx.arc(star.x, star.y, star.r, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    function resize() {
      w = Math.max(1, window.innerWidth);
      h = Math.max(1, window.innerHeight);
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      build();
      draw(performance.now());
    }

    resize();
    var resizeTimer = 0;
    window.addEventListener('resize', function () {
      window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(resize, 140);
    });
    if (!(motionQuery && motionQuery.matches)) {
      window.setInterval(function () {
        if (!document.hidden) draw(performance.now());
      }, 1100);
    }
  }

  /* ------------------------------------------------------------------
     Boot
     ------------------------------------------------------------------ */
  function init() {
    initStarfield();
    initTabs();
    initShell();
    initLink();
    syncShellHeight();
    tickClock();
    window.setInterval(tickClock, 250);
    pollState();
    window.setInterval(function () { pollState(); }, POLL_MS);
    window.addEventListener('resize', syncShellHeight);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) {
        pollState();
        tickClock();
      }
    });
    window.addEventListener('online', function () { pollState(); });
  }

  /* Desktop: keep the sticky shell fully visible on first paint, not cut off below the fold. */
  function syncShellHeight() {
    var shell = $('shell-panel');
    if (!shell) return;
    if (window.matchMedia && window.matchMedia('(max-width: 1179px)').matches) {
      shell.style.removeProperty('--shell-height');
      return;
    }
    var top = 0;
    var node = shell;
    while (node) {
      top += node.offsetTop || 0;
      node = node.offsetParent;
    }
    var available = Math.max(460, Math.floor(window.innerHeight - 24 - top));
    shell.style.setProperty('--shell-height', available + 'px');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
