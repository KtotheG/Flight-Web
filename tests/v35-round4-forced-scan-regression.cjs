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
  const mutated = appSrc.replace(ma[1], '').replace(mb[1], 'var retryAt = Math.max(adsbRetryUntil, aircraftRetryAt);');
  assert.doesNotThrow(() => new vm.Script(mutated), 'mutated negative-control app.js failed syntax parse');
}

// Helper to instantiate app.js before boot with controllable clock and timers
function loadApp() {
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
      addEventListener(k, f) { events.set(k, f); },
      classList: {
        toggle(k, on) { if (on) classes.add(k); else classes.delete(k); },
        contains: k => classes.has(k), add: k => classes.add(k), remove: k => classes.delete(k)
      },
      getContext: () => ctx2d, querySelectorAll: () => [],
      setAttribute() {}, getAttribute() { return 0; }, appendChild() {}, focus() {}, blur() {}, setPointerCapture() {}
    };
    elements.set(id, el);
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
    '  poll, schedule, recoverUnscannedViewport, layout,',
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
    fetch(url) { return new Promise(resolve => network.push({ url, resolve })); }
  });
  win.__t.layout();
  return {
    t: win.__t, schedules, network,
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

console.log('PASS v35 round-4 forced-scan poll, recovery, and browser-audit negative-control markers');
