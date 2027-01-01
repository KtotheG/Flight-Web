'use strict';
// v35 Qodex round-4 regressions:
//  - Finding 6: browser audit negative-control mutation markers match web/app.js and stay valid JS
//  - Finding 7: poll() computes retryAt from aircraftRetryAt & adsbHardHoldUntil for pending forced scans
//               and clears forcedViewportScan only when the scan actually starts
//  - Finding 8: recoverUnscannedViewport() honors adsbHardHoldUntil (not adsbRetryUntil) when forcedViewportScan is pending
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const appPath = process.argv[2] || path.join(__dirname, '../web/app.js');
const auditPath = process.argv[3] || path.join(__dirname, 'v35-iphone-comprehensive-audit-browser.cjs');
const appSrc = fs.readFileSync(appPath, 'utf8');
const auditSrc = fs.readFileSync(auditPath, 'utf8');

// --- Check 1 (Finding 6): negative-control markers match web/app.js and produce valid JS
{
  const ma = auditSrc.match(/const a = '([^']+)';/);
  const mb = auditSrc.match(/const b = '([^']+)';/);
  assert.ok(ma && mb, 'negative-control marker declarations missing from browser audit');
  assert.ok(appSrc.includes(ma[1]), 'browser audit marker a missing from web/app.js: ' + ma[1]);
  assert.ok(appSrc.includes(mb[1]), 'browser audit marker b missing from web/app.js: ' + mb[1]);
  const mutated = appSrc.replace(ma[1], 'if (forcedViewportScan && feedOk) quotaHoldUntil = Math.min(quotaHoldUntil, adsbHardHoldUntil);').replace(mb[1], 'var retryAt = Math.max(adsbRetryUntil, aircraftRetryAt);\n  if (forcedViewportScan && feedOk && now >= aircraftRetryAt && now >= adsbHardHoldUntil) { retryAt = 0; forcedViewportScan = false; }');
  assert.doesNotThrow(() => new vm.Script(mutated), 'mutated negative-control app.js failed syntax parse');
}

// Helper to instantiate app.js before boot with controllable clock and timers
function loadApp(extraGlobals) {
  let now = Date.UTC(2026, 11, 22, 16, 0, 0);
  const elements = new Map(), schedules = [], network = [];
  let nextTimer = 1;
  const ctx2d = { save() {}, restore() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, drawImage() {} };
  function node(id) {
    if (elements.has(id)) return elements.get(id);
    const classes = new Set(['hidden']), events = new Map();
    const el = {
      textContent: '', innerHTML: '', events, offsetHeight: 20, offsetTop: 0,
      style: { setProperty() {} },
      rect: { left: 0, top: 0, width: 10, height: 10 }, getBoundingClientRect() { return this.rect; }, parentElement: null,
      addEventListener(k, f) { events.set(k, f); },
      classList: {
        toggle(k, on) { if (on) classes.add(k); else classes.delete(k); },
        contains: k => classes.has(k), add: k => classes.add(k), remove: k => classes.delete(k)
      },
      getContext: () => ctx2d, querySelectorAll: () => [],
      setAttribute() {}, getAttribute() { return 0; }, appendChild() {}, focus() {}, blur() {}, setPointerCapture() {}
    };
    elements.set(id, el);
    el.id = id;
    return el;
  }
  const doc = {
    getElementById: node, body: node('body'), querySelectorAll: () => [],
    addEventListener() {}, createElement: () => node('created'), visibilityState: 'visible'
  };
  const win = {
    document: doc, innerWidth: 390, innerHeight: 844, devicePixelRatio: 3,
    addEventListener() {}, FLIGHT_WEB_CONFIG: {}
  };
  class FakeDate extends Date {
    static now() { return now; }
    constructor(...a) { super(...(a.length ? a : [now])); }
  }
  const boot = appSrc.indexOf('/* ---------------------------------------------------------------- boot */');
  assert.ok(boot >= 0, 'boot marker missing in web/app.js');
  const harness = [
    'window.__t = {',
    '  poll, schedule, recoverUnscannedViewport, layout, startFollow, stopFollow, ingest, returnHome, centerMap, applyHome, setRange, enterReplay, leaveReplay, finishMapGesture,',
    '  setGesture(d, p) { downAt = d; pinch = p; },',
    '  getGesture() { return { downAt, pinch }; },',
    '  hudObstacleSignature, observeHudObstacles, hudObstacleRects, fitFooterText,',
    '  portraitFlag() { return portrait; },',
    "  get controlsOpen() { return document.body.classList.contains('controls-open'); },",
    "  setControlsOpen(v) { document.body.classList.toggle('controls-open', v); },",
    '  get forced() { return forcedViewportScan; },',
    '  set forced(v) { forcedViewportScan = v; },',
    '  get pollTimer() { return pollTimer; },',
    '  set pollTimer(v) { pollTimer = v; },',
    '  set retryUntil(v) { adsbRetryUntil = v; },',
    '  set hardHoldUntil(v) { adsbHardHoldUntil = v; },',
    '  set aircraftRetryAt(v) { aircraftRetryAt = v; },',
    '  set panWeatherPending(v) { panWeatherPending = v; },',
    '  setViewportOutOfCoverage() {',
    '    S.home = { lat: 32, lon: -111 };',
    '    view.lat = 35; view.lon = -111;',
    '    freeMap = true; S.range = 40;',
    '    lastAircraftCoverage = { lat: 32, lon: -111, radius: 40, receivedAt: Date.now() };',
    '    viewportAircraftRequest = null;',
    '    lastCoverageRecoveryAt = 0;',
    '  }',
    '};',
    '})();'
  ].join('\n');
  vm.runInNewContext(appSrc.slice(0, boot) + '\n' + harness, {
    window: win, document: doc, navigator: { onLine: true }, Date: FakeDate,
    console, Math, URLSearchParams, Image: class {},
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout(fn, ms) { const id = nextTimer++; schedules.push({ id, ms, fn }); return id; },
    clearTimeout() {}, setInterval() {},
    fetch(url) { return new Promise(resolve => network.push({ url, resolve })); },
    ...(extraGlobals || {})
  });
  win.__t.layout();
  return {
    t: win.__t, schedules, network, el: node,
    now: () => now,
    advance: ms => { now += ms; }
  };
}

// --- Check 2 (Finding 7): pending forced scan during failure backoff waits only for aircraftRetryAt, not adsbRetryUntil
{
  const h = loadApp();
  h.t.setViewportOutOfCoverage();
  h.t.retryUntil = h.now() + 300000;
  h.t.hardHoldUntil = 0;
  h.t.aircraftRetryAt = h.now() + 4000;
  h.t.panWeatherPending = false;
  h.t.forced = true;

  h.t.poll();
  assert.equal(h.network.length, 0, 'forced scan must wait for failure backoff');
  assert.ok(h.schedules.length > 0, 'poll() did not schedule a retry');
  assert.equal(h.schedules.at(-1).ms, 4000,
    'forced scan during failure backoff waited for fallback hold instead of 4000ms backoff: got ' + h.schedules.at(-1).ms);
  assert.equal(h.t.forced, true, 'forcedViewportScan must remain pending until the scan actually starts');

  h.advance(4000);
  h.t.poll();
  assert.equal(h.network.length, 1, 'forced scan did not start once failure backoff expired');
  assert.equal(h.t.forced, false, 'forcedViewportScan must clear once the scan starts');
}

// --- Check 3 (Finding 8): recoverUnscannedViewport uses adsbHardHoldUntil (not adsbRetryUntil) for pending forced scans
{
  const h = loadApp();
  h.t.setViewportOutOfCoverage();
  h.t.retryUntil = h.now() + 300000;
  h.t.hardHoldUntil = 0;
  h.t.aircraftRetryAt = 0;
  h.t.pollTimer = null;
  h.t.forced = true;

  h.t.recoverUnscannedViewport();
  assert.equal(h.schedules.length, 1, 'recoverUnscannedViewport remained blocked by fallback hold despite pending forcedViewportScan');
  assert.equal(h.schedules[0].ms, 0, 'expected immediate recovery schedule(0), got ' + h.schedules[0].ms);

  // Negative control: an active hard hold MUST still block recovery even with forcedViewportScan pending.
  const h2 = loadApp();
  h2.t.setViewportOutOfCoverage();
  h2.t.retryUntil = h2.now() + 300000;
  h2.t.hardHoldUntil = h2.now() + 20000;
  h2.t.aircraftRetryAt = 0;
  h2.t.pollTimer = null;
  h2.t.forced = true;

  h2.t.recoverUnscannedViewport();
  assert.equal(h2.schedules.length, 0, 'recoverUnscannedViewport bypassed an active hard hold');
}


// --- Round-5 check 4 (Qodex PR #17 finding 2): startFollow supersedes a pending forced viewport scan
{
  const h = loadApp();
  h.t.ingest([{ hex: 'abc123', flight: 'N1', lat: 32.01, lon: -111, seen_pos: 1, dbFlags: 0 }], 'adsb.lol', h.now());
  h.t.setViewportOutOfCoverage();
  h.t.retryUntil = h.now() + 300000;   // successful-response fallback hold
  h.t.hardHoldUntil = 0;
  h.t.aircraftRetryAt = h.now() + 4000; // failure backoff
  h.t.panWeatherPending = false;
  h.t.forced = true;                   // gesture scan still pending during failure backoff
  h.t.startFollow('abc123');
  assert.equal(h.t.forced, false, 'startFollow left forcedViewportScan set after superseding the pending viewport scan');

  // Once failure backoff expires, the follow poll must still honor the fallback hold.
  h.advance(4000);
  h.t.poll();
  assert.equal(h.network.filter(n => n.url.startsWith('/api/adsb')).length, 0,
    'follow poll bypassed the successful-response hold through a carried-over forcedViewportScan');
}

// --- Round-5 check 5 (Qodex PR #17 finding 3): repaint signature includes the open portrait controls sheet bounds
{
  const h = loadApp();
  const sheet = h.el('sheet');
  h.t.setControlsOpen(true);
  sheet.rect = { left: 0, top: 500, width: 390, height: 344 };
  const before = h.t.hudObstacleSignature();
  assert.ok(before !== null, 'hudObstacleSignature unavailable in harness');
  sheet.rect = { left: 0, top: 420, width: 390, height: 424 }; // sheet grows without moving a tracked control
  const after = h.t.hudObstacleSignature();
  assert.notEqual(after, before, 'repaint signature ignored the open portrait controls sheet bounds');
  h.t.setControlsOpen(false);
  const closedA = h.t.hudObstacleSignature();
  sheet.rect = { left: 0, top: 800, width: 390, height: 44 };
  assert.equal(h.t.hudObstacleSignature(), closedA, 'closed controls sheet bounds changed the repaint signature');
}

// --- Round-5 check 6 (Qodex PR #17 finding 3): the controls sheet is observed for size changes
{
  const observed = [];
  const h = loadApp({ MutationObserver: class { observe() {} disconnect() {} }, ResizeObserver: class { constructor(cb) { this.cb = cb; } observe(el) { observed.push(el); } disconnect() {} } });
  h.t.observeHudObstacles();
  assert.ok(observed.includes(h.el('sheet')), 'controls sheet #sheet is not observed by the HUD ResizeObserver');
}


// --- Round-6 check 9 (Qodex PR #18 finding 2): returning Home clears a pending forced gesture scan
{
  const h = loadApp();
  h.t.setViewportOutOfCoverage();
  h.t.retryUntil = h.now() + 300000;   // successful-response fallback hold
  h.t.hardHoldUntil = 0;
  h.t.aircraftRetryAt = 0;
  h.t.forced = true;                   // gesture scan still pending
  h.t.returnHome();
  assert.equal(h.t.forced, false, 'returnHome left forcedViewportScan set from the replaced pending gesture scan');
  h.advance(200);
  h.t.poll();
  assert.equal(h.network.filter(n => n.url.startsWith('/api/adsb')).length, 0,
    'Home query bypassed the successful-response hold through a carried-over forcedViewportScan');
}

// --- Round-6 check 10 (Qodex PR #18 finding 3): a changed Follow pinch does not force a viewport scan
{
  const h = loadApp();
  h.t.ingest([{ hex: 'abc123', flight: 'N1', lat: 32.01, lon: -111, seen_pos: 1, dbFlags: 0 }], 'adsb.lol', h.now());
  h.t.setViewportOutOfCoverage();
  h.t.startFollow('abc123');
  h.t.retryUntil = h.now() + 300000;   // successful-response fallback hold
  h.t.hardHoldUntil = 0;
  h.t.aircraftRetryAt = 0;
  h.t.forced = false;
  h.t.setGesture({ panning: false, moved: true }, { changed: true, initialRange: 40 });
  h.t.finishMapGesture();
  assert.equal(h.t.forced, false, 'changed Follow pinch set forcedViewportScan');
  h.advance(200);
  h.t.poll();
  assert.equal(h.network.filter(n => n.url.startsWith('/api/adsb')).length, 0,
    'Follow pinch poll bypassed the successful-response hold');

  // Preserved: a changed Free Map pinch (no Follow target) still forces the viewport scan.
  const f = loadApp();
  f.t.setViewportOutOfCoverage();
  f.t.forced = false;
  f.t.setGesture({ panning: false, moved: true }, { changed: true, initialRange: 40 });
  f.t.finishMapGesture();
  assert.equal(f.t.forced, true, 'changed Free Map pinch no longer forces the viewport scan');
  // Preserved: a Free Map pan still forces the viewport scan.
  const g = loadApp();
  g.t.setViewportOutOfCoverage();
  g.t.forced = false;
  g.t.setGesture({ panning: true, moved: true }, null);
  g.t.finishMapGesture();
  assert.equal(g.t.forced, true, 'Free Map pan no longer forces the viewport scan');
}

// --- Round-7 checks 11-12 (Qodex PR #19 finding 3 + whole viewport-replacement class):
// Every viewport-replacing path clears forcedViewportScan via clearForcedViewportScan(),
// and a static guard ensures no viewport-replacing path can regress.
{
  const paths = [
    ['applyHome', h => h.t.applyHome(33.5, -112.0, 'Phoenix')],
    ['centerMap', h => h.t.centerMap({ lat: 33.5, lon: -112.0 }, true)],
    ['stopFollow', h => { h.t.ingest([{ hex: 'abc123', flight: 'N1', lat: 32.01, lon: -111, seen_pos: 1, dbFlags: 0 }], 'adsb.lol', h.now()); h.t.startFollow('abc123'); h.t.forced = true; h.t.stopFollow(); }],
    ['setRange', h => h.t.setRange(80)],
    ['enterReplay', h => h.t.enterReplay()],
    ['leaveReplay', h => { h.t.enterReplay(); h.t.forced = true; h.t.leaveReplay(); }],
  ];
  for (const [name, invoke] of paths) {
    const h = loadApp();
    h.t.setViewportOutOfCoverage();
    h.t.retryUntil = h.now() + 300000;   // successful-response fallback hold
    h.t.hardHoldUntil = 0;
    h.t.aircraftRetryAt = 0;
    h.t.forced = true;                   // pending gesture scan
    invoke(h);
    assert.equal(h.t.forced, false, name + ' left forcedViewportScan set after replacing viewport');
    if (name !== 'enterReplay') {
      h.advance(200);
      h.t.poll();
      assert.equal(h.network.filter(n => n.url.startsWith('/api/adsb')).length, 0,
        name + ' poll bypassed the successful-response hold through carried-over forcedViewportScan');
    }
  }

  function checkViewportGuards(source) {
    assert.match(source, /function clearForcedViewportScan\s*\(/,
      'missing unified clearForcedViewportScan helper');
    assert.equal(/forcedViewportScan\s*=\s*true\b/.test(source), false,
      'direct forcedViewportScan = true assignment is forbidden');

    const extractBody = (fnName) => {
      const re = new RegExp('function\\s+' + fnName + '\\s*\\([^)]*\\)\\s*\\{');
      const m = re.exec(source);
      assert(m, 'missing function ' + fnName);
      let depth = 0, i = m.index + m[0].length - 1;
      for (; i < source.length; i++) {
        if (source[i] === '{') depth++;
        else if (source[i] === '}') {
          depth--;
          if (depth === 0) return source.slice(m.index, i + 1);
        }
      }
      throw new Error('unclosed function ' + fnName);
    };

    const mustClear = [
      'startFollow', 'stopFollow', 'returnHome', 'centerMap',
      'applyHome', 'setRange', 'enterReplay', 'leaveReplay',
    ];
    for (const fn of mustClear) {
      const body = extractBody(fn);
      assert.match(body, /\bclearForcedViewportScan\s*\(/,
        'viewport-replacing function ' + fn + ' does not call clearForcedViewportScan()');
    }
    const fmg = extractBody('finishMapGesture');
    assert.match(fmg, /forcedViewportScan\s*=\s*freeMap\s*&&\s*!followHex\s*;/,
      'finishMapGesture must gate forcedViewportScan on freeMap && !followHex');

    const allowedScheduleFns = new Set([
      'poll', 'schedule', 'recoverUnscannedViewport', 'wakeLive', 'finishMapGesture',
      'startFollow', 'stopFollow', 'centerMap', 'applyHome', 'setRange',
    ]);
    const srcLines = source.split('\n');
    let cur = '<top>';
    for (let i = 0; i < srcLines.length; i++) {
      const fm = srcLines[i].match(/^\s*function\s+([A-Za-z0-9_$]+)\s*\(/);
      if (fm) cur = fm[1];
      if (/\bschedule\s*\(/.test(srcLines[i])) {
        assert(allowedScheduleFns.has(cur),
          'unclassified schedule() call at line ' + (i + 1) + ' in function ' + cur);
      }
    }
  }

  checkViewportGuards(appSrc);

  // Negative control: removing clearForcedViewportScan('applyHome') must fail the static guard.
  const brokenApplyHome = appSrc.replace("  clearForcedViewportScan('applyHome');\n", '');
  assert.notEqual(brokenApplyHome, appSrc, 'negative control anchor missing in applyHome');
  assert.throws(() => checkViewportGuards(brokenApplyHome), /applyHome/,
    'static viewport guard failed to catch missing clearForcedViewportScan in applyHome');
}


// --- Round-8 checks 13-17 (Qodex PR #20 findings 4, 5, 6, 7, 8) ---
// Check 13 (finding 4): static guard for poll() restoring forcedViewportScan on transient error
{
  assert.match(appSrc, /var wasForced = forcedViewportScan;\s*\n\s*forcedViewportScan = false;/,
    'poll() must capture wasForced before clearing forcedViewportScan');
  assert.match(appSrc, /if \(wasForced\) forcedViewportScan = freeMap && !followHex;\s*\n\s*schedule\(backoff\);/,
    'poll().catch() must restore forcedViewportScan = freeMap && !followHex before schedule(backoff)');
}

// Check 14 (finding 5): show() gates syncHudRepaint on changed && !chromeBatchDepth; updateChrome batches in try/finally
{
  assert.match(appSrc, /var chromeBatchDepth = 0;/, 'missing chromeBatchDepth guard');
  assert.match(appSrc, /if \(changed && !chromeBatchDepth && typeof syncHudRepaint === 'function'\) syncHudRepaint\(\);/,
    'show() must gate syncHudRepaint on changed && !chromeBatchDepth');
  assert.match(appSrc, /function updateChrome\(\) \{\s*\n\s*chromeBatchDepth\+\+;\s*\n\s*try \{[\s\S]*?\} finally \{\s*\n\s*chromeBatchDepth--;\s*\n\s*\}\s*\n\s*if \(!chromeBatchDepth && typeof syncHudRepaint === 'function'\) syncHudRepaint\(\);/,
    'updateChrome() must batch syncHudRepaint with try/finally');
}

// Check 15 (finding 6): setRange() clears active map contacts so pinch release cannot re-arm forcedViewportScan
{
  const h = loadApp();
  h.t.setViewportOutOfCoverage();
  h.t.setGesture({ id: 1, panning: true, moved: true }, { id: 2, moved: true });
  h.t.setRange(80);
  const g = h.t.getGesture();
  assert.equal(g.downAt, null, 'setRange() did not clear downAt contact');
  assert.equal(g.pinch, null, 'setRange() did not clear pinch contact');
  assert.equal(h.t.forced, false, 'setRange() left forcedViewportScan set');
}

// --- Round-5 checks 7-8 (Qodex PR #17 findings 4-5): worker deploy recipe and warning dedupe limit
(async () => {
  const workerSrc = fs.readFileSync(path.join(__dirname, '../worker.js'), 'utf8');
  const header = workerSrc.split('\n').slice(0, 12).filter(l => l.startsWith('//')).join('\n');
  assert.ok(/ALLOWED_ORIGINS/.test(header) && /README/.test(header),
    'inline Worker deploy recipe does not mention ALLOWED_ORIGINS / README setup');

  const warnings = [];
  const wctx = {
    Date, Response, Request, Headers, URL, URLSearchParams,
    console: { log() {}, error() {}, warn: (...a) => warnings.push(a.join(' ')) },
    caches: { default: { match: async () => undefined, put: async () => {} } },
    fetch: async () => new Response('')
  };
  vm.createContext(wctx);
  vm.runInContext(workerSrc.replace(/^export default/m, 'const __default =') + '\nthis.__worker = __default;', wctx);
  const invalid = Array.from({ length: 70 }, (_, i) => 'bad-entry-' + i).join(',');
  const call = () => wctx.__worker.fetch(new Request('https://worker.test/healthz', { headers: { Origin: 'https://airspace-personal.apps.grok.bot' } }), { ALLOWED_ORIGINS: invalid });
  await call();
  const firstPass = warnings.length;
  assert.equal(firstPass, 64, 'expected 64 warnings for the first 64 distinct invalid entries, got ' + firstPass);
  await call();
  await call();
  assert.equal(warnings.length, firstPass,
    'invalid ALLOWED_ORIGINS entries beyond the 64-entry dedupe limit were warned again on later requests: total ' + warnings.length);

  // Round-8 checks 16-17 (Qodex PR #20 findings 7-8): dot-segment ALLOWED_ORIGINS and Vary token check
  {
    const w2Warnings = [];
    const w2ctx = {
      Date, Response, Request, Headers, URL, URLSearchParams,
      console: { log() {}, error() {}, warn: (...a) => w2Warnings.push(a.join(' ')) },
      caches: { default: { match: async () => undefined, put: async () => {} } },
      fetch: async () => new Response('ok', { headers: { Vary: 'X-Origin' } })
    };
    vm.createContext(w2ctx);
    vm.runInContext(workerSrc.replace(/^export default/m, 'const __default =') + '\nthis.__worker = __default; this.__applyCors = applyCors;', w2ctx);

    // Dot-segment path origin must be rejected (no Access-Control-Allow-Origin echoed)
    const rDot = await w2ctx.__worker.fetch(
      new Request('https://worker.test/healthz', { headers: { Origin: 'https://example.com' } }),
      { ALLOWED_ORIGINS: 'https://example.com/a/..' }
    );
    assert.equal(rDot.headers.get('Access-Control-Allow-Origin'), null,
      'dot-segment ALLOWED_ORIGINS entry https://example.com/a/.. was erroneously accepted');
    assert.ok(w2Warnings.some(w => w.includes('https://example.com/a/..')),
      'dot-segment ALLOWED_ORIGINS entry did not emit a warning');

    // Valid origin with or without trailing slash must still be accepted
    const rOk = await w2ctx.__worker.fetch(
      new Request('https://worker.test/healthz', { headers: { Origin: 'https://example.com' } }),
      { ALLOWED_ORIGINS: 'https://example.com/' }
    );
    assert.equal(rOk.headers.get('Access-Control-Allow-Origin'), 'https://example.com',
      'valid origin https://example.com/ was unexpectedly rejected');

    // Vary: X-Origin must get ", Origin" appended; Vary: Origin and Vary: * must not
    const v1 = w2ctx.__applyCors(new Response('ok', { headers: { Vary: 'X-Origin' } }), {});
    assert.equal(v1.headers.get('Vary'), 'X-Origin, Origin', 'Vary: X-Origin missed Origin token');
    const v2 = w2ctx.__applyCors(new Response('ok', { headers: { Vary: 'Accept-Encoding, Origin' } }), {});
    assert.equal(v2.headers.get('Vary'), 'Accept-Encoding, Origin', 'Vary with Origin was duplicated');
    const v3 = w2ctx.__applyCors(new Response('ok', { headers: { Vary: '*' } }), {});
    assert.equal(v3.headers.get('Vary'), '*', 'Vary: * was modified');
  }

  // Async verification of Check 13 (poll().catch() restores forcedViewportScan on transient failure)
  {
    const h = loadApp({ fetch: () => Promise.reject(new Error('transient')) });
    h.t.setViewportOutOfCoverage();
    h.t.retryUntil = h.now() + 300000;
    h.t.hardHoldUntil = 0;
    h.t.aircraftRetryAt = 0;
    h.t.panWeatherPending = false;
    h.t.forced = true;
    h.t.poll();
    assert.equal(h.t.forced, false, 'forcedViewportScan should clear while request is in flight');
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    assert.equal(h.t.forced, true, 'poll().catch() failed to restore forcedViewportScan after transient error');
    const lastSched = h.schedules[h.schedules.length - 1];
    assert.ok(lastSched && lastSched.ms < 10000,
      'poll().catch() stalled on long adsbRetryUntil instead of retrying after backoff: delay=' + (lastSched && lastSched.ms));
  }

  // --- Round-9 checks (Qodex PR #21 findings 3, 5, 6, 7) ---
  // Finding 3: restriction-only HTTP 200 with Retry-After and no observation timestamp keeps forced scan armed
  {
    const noticeFetch = () => Promise.resolve({
      ok: true, status: 200, redirected: false, url: '',
      headers: { get: k => (k === 'Retry-After' ? '120' : k === 'X-Flight-Aircraft-Source' ? 'adsb.lol' : null) },
      json: async () => ({ ac: [{ hex: 'aaa001', dbFlags: 8 }] })
    });
    const h = loadApp({ fetch: noticeFetch });
    h.t.setViewportOutOfCoverage();
    h.t.retryUntil = 0;
    h.t.hardHoldUntil = 0;
    h.t.aircraftRetryAt = 0;
    h.t.panWeatherPending = false;
    h.t.forced = true;
    h.t.poll();
    assert.equal(h.t.forced, false, 'forcedViewportScan should clear while request is in flight');
    for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r));
    assert.equal(h.t.forced, true, 'forcedViewportScan lost after restriction-only 200 without observation timestamp');
    const lastSched = h.schedules[h.schedules.length - 1];
    assert.ok(lastSched && lastSched.ms <= 4000,
      'restriction-only response did not retry the forced scan with failure backoff: delay=' + (lastSched && lastSched.ms));

    // A real scan (observation timestamp) still consumes the forced scan.
    const scanFetch = () => Promise.resolve({
      ok: true, status: 200, redirected: false, url: '',
      headers: { get: k => (k === 'X-Flight-Aircraft-Source' ? 'adsb.lol' : null) },
      json: async () => ({ ac: [], now: s.now() })
    });
    const s = loadApp({ fetch: scanFetch });
    s.t.setViewportOutOfCoverage();
    s.t.retryUntil = 0; s.t.hardHoldUntil = 0; s.t.aircraftRetryAt = 0; s.t.panWeatherPending = false;
    s.t.forced = true;
    s.t.poll();
    for (let i = 0; i < 6; i++) await new Promise(r => setImmediate(r));
    assert.equal(s.t.forced, false, 'successful scan must clear forcedViewportScan');
  }

  // Finding 6: open landscape control stack is a HUD exclusion and part of the HUD signature
  {
    const h = loadApp();
    h.el('body');
    const stack = h.el('control-stack');
    stack.classList.remove('hidden');
    h.t.layout();
    const landscape = h.t.portraitFlag ? !h.t.portraitFlag() : false;
    h.t.setControlsOpen(true);
    const before = h.t.hudObstacleSignature();
    stack.rect = { left: 8, top: 200, width: 300, height: 120 };
    const after = h.t.hudObstacleSignature();
    const rects = h.t.hudObstacleRects();
    if (landscape) {
      assert.notEqual(before, after, 'landscape control-stack geometry missing from HUD signature');
      assert.ok(rects.some(r => r.w === 300 && r.h === 120), 'landscape control-stack missing from HUD exclusion rects');
    }
    assert.match(appSrc, /var stack = portrait \? null : document\.getElementById\('control-stack'\);/,
      'hudObstacleRects must exclude the landscape #control-stack');
    assert.match(appSrc, /var stackEl = document\.getElementById\('control-stack'\); \/\* v35 round 9 \*\//,
      'observeHudObstacles must observe #control-stack resizes');
  }

  // Finding 7: fitFooterText skips refit when text and width are unchanged
  {
    assert.match(appSrc, /if \(fitKey === lastFooterFitKey\) return;/, 'fitFooterText lacks unchanged-layout cache');
    const h = loadApp();
    const bar = h.el('bottom');
    let resets = 0;
    bar.style = { setProperty() {}, set fontSize(v) { resets++; }, get fontSize() { return ''; } };
    bar.clientWidth = 320; bar.clientHeight = 30; bar.textContent = 'Traffic 3 aircraft shown';
    h.t.fitFooterText();
    const first = resets;
    h.t.fitFooterText();
    h.t.fitFooterText();
    assert.equal(resets, first, 'fitFooterText repeated layout for unchanged footer text/width');
    bar.textContent = 'Traffic stale';
    h.t.fitFooterText();
    assert.equal(resets, first + 1, 'fitFooterText did not refit after footer text changed');
    bar.clientWidth = 280;
    h.t.fitFooterText();
    assert.equal(resets, first + 2, 'fitFooterText did not refit after footer width changed');
  }

  // Finding 5: review regressions awaited before suite results are printed
  {
    const awaitIdx = auditSrc.indexOf('const reviewError = await reviewDone;');
    const printIdx = auditSrc.indexOf('for (const line of viewportResults) console.log(line);');
    assert.ok(awaitIdx >= 0 && printIdx >= 0 && awaitIdx < printIdx,
      'browser audit prints viewportResults before reviewDone can record its failure');
  }

  console.log('PASS v35 round-4/5/7/8/9 forced-scan, startFollow, controls-sheet signature, and worker regressions');
})().catch(e => { console.error(e); process.exit(1); });
