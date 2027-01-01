'use strict';
/* FC-85: wide-range aircraft icon scaling, outline softening, hit targets, and coverage-based stale expiry. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../web/app.js'), 'utf8');
const cut = source.indexOf('/* ---------------------------------------------------------------- boot */');
assert.ok(cut > 0, 'boot marker present');

function makeHarness(initialRange = 2500) {
  let now = 1760000000000;
  const nodes = new Map();
  const requests = [];
  const drawCalls = [];
  class Clock extends Date { static now() { return now; } }
  function elem(id) {
    if (!nodes.has(id)) {
      const classes = new Set(['hidden']);
      const events = new Map();
      nodes.set(id, {
        id, textContent: '', innerHTML: '', value: '', offsetHeight: 10, events,
        classList: {
          toggle(k, b) { if (b) classes.add(k); else classes.delete(k); },
          contains(k) { return classes.has(k); }, add(k) { classes.add(k); }, remove(k) { classes.delete(k); },
        },
        style: { setProperty() {} },
        addEventListener(k, f) { events.set(k, f); },
        querySelectorAll() { return []; },
        getContext() {
          return new Proxy({}, {
            get(_, k) {
              if (k === 'measureText') return text => ({ width: text.length * 9 });
              return () => {};
            }
          });
        },
        getAttribute() { return '0'; }, setAttribute() {},
        appendChild() {}, removeChild() {}, focus() {}, blur() {},
        setPointerCapture() {}, hasPointerCapture() { return false; },
      });
    }
    return nodes.get(id);
  }
  const doc = {
    getElementById: elem, querySelectorAll: () => [], body: elem('body'), createElement: () => elem('created'),
    visibilityState: 'visible', addEventListener() {},
  };
  const win = { document: doc, addEventListener() {}, FLIGHT_WEB_CONFIG: {}, innerWidth: 430, innerHeight: 932 };
  const sandbox = {
    window: win, document: doc, navigator: { onLine: true }, Date: Clock, URL, URLSearchParams, AbortController,
    localStorage: { getItem: () => JSON.stringify({ home: { lat: 33.45, lon: -112.07 }, range: initialRange }), setItem() {} },
    fetch(url) { return new Promise((resolve, reject) => requests.push({ url, resolve, reject })); },
    setInterval() { return 1; }, clearInterval() {}, setTimeout() { return 1; }, clearTimeout() {},
    requestAnimationFrame() { return 1; }, cancelAnimationFrame() {},
  };
  vm.runInNewContext(source.slice(0, cut) + `
    var _origDrawSymbol = drawSymbol;
    drawSymbol = function(c, sym, x, y, span, track, color, selectedRing, heavy, wideT) {
      window._drawLog.push({ sym: sym, x: x, y: y, span: span, color: color, selectedRing: !!selectedRing, heavy: !!heavy, wideT: wideT || 0 });
      return _origDrawSymbol(c, sym, x, y, span, track, color, selectedRing, heavy, wideT);
    };
    window._drawLog = [];
    window.api = {
      setRangeNm: function(nm) { S.range = Math.round(nm * 10); },
      aircraftBaseSpan: aircraftBaseSpan,
      aircraftRangeScale: aircraftRangeScale,
      aircraftWideOutlineT: aircraftWideOutlineT,
      aircraftSpan: aircraftSpan,
      drawAircraft: function() { window._drawLog.length = 0; drawAircraft(); return window._drawLog.slice(); },
      ingest: ingest,
      expireLiveAircraft: expireLiveAircraft,
      selectAircraft: selectAircraft,
      startFollow: startFollow,
      stopFollow: stopFollow,
      project: project,
      hitBoxes: function() { return hitBoxes.slice(); },
      aircraft: function() { return aircraft; },
      state: function() { return { selected: selected, followHex: followHex, count: Object.keys(aircraft).length }; },
      setHostEdgeHold: function(ms) { hostEdgeHoldUntil = Date.now() + ms; },
      setFeedFail: function(ok, fails) { feedOk = ok; feedFails = fails; },
      clearHolds: function() { hostEdgeHoldUntil = 0; adsbHardHoldUntil = 0; adsbRetryUntil = 0; aircraftRetryAt = 0; feedOk = true; feedFails = 0; },
      positionStale: positionStale,
    };
    view.lat = 33.45; view.lon = -112.07; layout();
  })();`, sandbox);
  const canvas = elem('radar');
  function tap(x, y) {
    const down = { type: 'pointerdown', target: canvas, clientX: x, clientY: y, pointerId: 1, pointerType: 'touch', button: 0, buttons: 1, preventDefault() {}, stopImmediatePropagation() {} };
    const up = { type: 'pointerup', target: canvas, clientX: x, clientY: y, pointerId: 1, pointerType: 'touch', button: 0, buttons: 0, preventDefault() {}, stopImmediatePropagation() {} };
    canvas.events.get('pointerdown')(down);
    canvas.events.get('pointerup')(up);
    return win.api.state().selected;
  }
  return {
    api: win.api,
    tap,
    now: () => now,
    advance: ms => { now += ms; },
  };
}

const failures = [];
function test(name, fn) {
  try { fn(); console.log('PASS ' + name); }
  catch (e) { failures.push(name); console.error('FAIL ' + name + ': ' + e.stack); }
}

test('icon scale shrinks smoothly with range and outline softens', () => {
  const h = makeHarness(250);
  const s20 = h.api.aircraftRangeScale(20);
  const s40 = h.api.aircraftRangeScale(40);
  const s50 = h.api.aircraftRangeScale(50);
  const s100 = h.api.aircraftRangeScale(100);
  const s157 = h.api.aircraftRangeScale(157);
  const s250 = h.api.aircraftRangeScale(250);
  assert.equal(s20, 1);
  assert.equal(s40, 1);
  assert.ok(s50 < s40 && s100 < s50 && s157 < s100 && s250 < s157, 'monotonically decreases with range');
  assert.ok(s250 >= 0.55 && s250 <= 0.65, '250 NM scale in 55-65% target band: ' + s250);
  assert.equal(h.api.aircraftWideOutlineT(40), 0);
  assert.ok(h.api.aircraftWideOutlineT(157) > 0.4 && h.api.aircraftWideOutlineT(157) < 0.7);
  assert.equal(h.api.aircraftWideOutlineT(250), 1);
});

test('selected, followed, and emergency aircraft stay full size and draw on top at 250 NM', () => {
  const h = makeHarness(2500);
  const t = h.now();
  const cov = { lat: 33.45, lon: -112.07, radius: 250, receivedAt: t };
  h.api.ingest([
    { hex: 'aaa111', flight: 'REG1', lat: 33.45, lon: -112.07, alt_baro: 30000, track: 90, seen: 0, seen_pos: 0, dbFlags: 0 },
    { hex: 'bbb222', flight: 'SEL1', lat: 33.45, lon: -112.07, alt_baro: 31000, track: 90, seen: 0, seen_pos: 0, dbFlags: 0 },
    { hex: 'ccc333', flight: 'EMG1', lat: 33.55, lon: -112.07, alt_baro: 32000, track: 90, seen: 0, seen_pos: 0, dbFlags: 0, squawk: '7700' },
    { hex: 'ddd444', flight: 'FOL1', lat: 33.65, lon: -112.07, alt_baro: 33000, track: 90, seen: 0, seen_pos: 0, dbFlags: 0 },
  ], 'adsb.lol', t, 0, cov, false);
  h.api.startFollow('ddd444');
  h.api.selectAircraft('bbb222');
  const base = h.api.aircraftBaseSpan();
  const regSpan = h.api.aircraftSpan(h.api.aircraft().aaa111);
  const selSpan = h.api.aircraftSpan(h.api.aircraft().bbb222);
  const emgSpan = h.api.aircraftSpan(h.api.aircraft().ccc333);
  const folSpan = h.api.aircraftSpan(h.api.aircraft().ddd444);
  assert.ok(regSpan < base * 0.65, 'regular aircraft shrinks at 250 NM');
  assert.equal(selSpan, base, 'selected aircraft stays full base size');
  assert.equal(emgSpan, base, 'emergency aircraft stays full base size');
  assert.ok(Math.abs(folSpan - base * 1.15) < 0.01, 'followed aircraft stays 1.15x base size');
  const log = h.api.drawAircraft();
  assert.equal(log.length, 4);
  assert.ok(log[0].wideT === 1 && log[0].span === regSpan, 'regular drawn first with wideT=1');
  assert.ok(log[1].wideT === 0 && log[1].span === base, 'priority (selected/emergency) drawn after regular with wideT=0');
  assert.ok(log[2].wideT === 0 && log[2].span === base, 'priority (selected/emergency) drawn after regular with wideT=0');
  assert.ok(log[3].heavy && log[3].wideT === 0, 'followed drawn last on top');
  // Exact-tie tap between regular aaa111 and selected bbb222 at same position selects bbb222 (on top)
  const p = h.api.project(33.45, -112.07);
  assert.equal(h.tap(p.x, p.y), 'bbb222', 'selected aircraft on top wins exact-tie tap');
});

test('hit testing stays usable on small 250 NM icons', () => {
  const h = makeHarness(2500);
  const t = h.now();
  h.api.ingest([
    { hex: 'aaa111', flight: 'TINY1', lat: 33.45, lon: -112.07, alt_baro: 30000, track: 90, seen: 0, seen_pos: 0, dbFlags: 0 },
  ], 'adsb.lol', t, 0, { lat: 33.45, lon: -112.07, radius: 250, receivedAt: t }, false);
  h.api.drawAircraft();
  const hb = h.api.hitBoxes().find(b => b.hex === 'aaa111');
  assert.ok(hb && hb.r >= 22, 'hit radius remains >= 22px on small icons: ' + (hb && hb.r));
  const p = h.api.project(33.45, -112.07);
  assert.equal(h.tap(p.x + 20, p.y), 'aaa111', 'offset tap 20px from small icon still selects it');
});

test('coverage-based removal drops out-of-coverage planes immediately and keeps grace period inside coverage', () => {
  const h = makeHarness(1570);
  let t = h.now();
  const phxCov = { lat: 33.45, lon: -112.07, radius: 157, receivedAt: t };
  h.api.ingest([
    { hex: 'a10001', flight: 'PHX1', lat: 33.45, lon: -112.07, alt_baro: 30000, track: 90, seen: 0, seen_pos: 0, dbFlags: 0 },
    { hex: 'b10001', flight: 'LAX1', lat: 33.94, lon: -118.40, alt_baro: 31000, track: 270, seen: 0, seen_pos: 0, dbFlags: 0 },
  ], 'adsb.lol', t, 0, phxCov, false);
  h.api.selectAircraft('a10001');

  // Pan to LAX: fresh LAX scan succeeds; a10001 is outside LAX 157 NM circle -> dropped immediately!
  h.advance(5000); t = h.now();
  const laxCov = { lat: 33.94, lon: -118.40, radius: 157, receivedAt: t };
  h.api.ingest([
    { hex: 'b10001', flight: 'LAX1', lat: 33.95, lon: -118.41, alt_baro: 31000, track: 270, seen: 0, seen_pos: 0, dbFlags: 0 },
    { hex: 'b10002', flight: 'LAX2', lat: 34.00, lon: -118.30, alt_baro: 28000, track: 180, seen: 0, seen_pos: 0, dbFlags: 0 },
  ], 'adsb.lol', t, 0, laxCov, false);
  assert.equal(h.api.aircraft().a10001, undefined, 'out-of-coverage plane dropped immediately on fresh scan');
  assert.equal(h.api.state().selected, '', 'selection cleared when selected plane is dropped');
  assert.ok(h.api.aircraft().b10001 && h.api.aircraft().b10002, 'returned planes present');

  // Next scan inside LAX omits b10002 ONCE -> grace period keeps it
  h.advance(5000); t = h.now();
  h.api.ingest([
    { hex: 'b10001', flight: 'LAX1', lat: 33.96, lon: -118.42, alt_baro: 31000, track: 270, seen: 0, seen_pos: 0, dbFlags: 0 },
  ], 'adsb.lol', t, 0, laxCov, false);
  assert.ok(h.api.aircraft().b10002, 'single missed report inside coverage kept during grace period');
  assert.equal(h.api.aircraft().b10002.missing, true);

  // Second consecutive missed scan inside LAX -> removed promptly (at 10s, not 60s)
  h.advance(5000); t = h.now();
  h.api.ingest([
    { hex: 'b10001', flight: 'LAX1', lat: 33.97, lon: -118.43, alt_baro: 31000, track: 270, seen: 0, seen_pos: 0, dbFlags: 0 },
  ], 'adsb.lol', t, 0, laxCov, false);
  assert.equal(h.api.aircraft().b10002, undefined, 'second consecutive missed scan inside coverage removes aircraft');
});

test('60-second backstop holds when scans fail or are held by hosted-edge 429', () => {
  const h = makeHarness(1570);
  let t = h.now();
  const cov = { lat: 33.45, lon: -112.07, radius: 157, receivedAt: t };
  h.api.ingest([
    { hex: 'c10001', flight: 'HLD1', lat: 33.45, lon: -112.07, alt_baro: 30000, track: 90, seen: 0, seen_pos: 0, dbFlags: 0 },
  ], 'adsb.lol', t, 0, cov, false);
  // Miss once inside coverage
  h.advance(5000); t = h.now();
  h.api.ingest([], 'adsb.lol', t, 0, cov, false);
  assert.ok(h.api.aircraft().c10001, 'retained after 1 miss');

  // Hosted-edge 429 hold kicks in for 30s; advancing 15s must NOT evict under hold
  h.api.setHostEdgeHold(30000);
  h.advance(15000); t = h.now();
  h.api.expireLiveAircraft(t);
  assert.ok(h.api.aircraft().c10001, 'retained during hosted-edge hold past grace period');
  assert.equal(h.api.positionStale(h.api.aircraft().c10001, t), true, 'honestly marked stale during hold');

  // Failing feed also keeps 60s backstop
  h.api.clearHolds();
  h.api.setFeedFail(false, 2);
  h.advance(20000); t = h.now(); // total 40s since seenAt
  h.api.expireLiveAircraft(t);
  assert.ok(h.api.aircraft().c10001, 'retained while feed is failing under 60s');

  // Past 60s backstop -> evicted even under hold/failure
  h.advance(25000); t = h.now(); // total 65s since seenAt
  h.api.expireLiveAircraft(t);
  assert.equal(h.api.aircraft().c10001, undefined, 'evicted after 60s backstop');
});

test('followed aircraft does not vanish on missed scans or outside coverage', () => {
  const h = makeHarness(1570);
  let t = h.now();
  const cov = { lat: 33.45, lon: -112.07, radius: 157, receivedAt: t };
  h.api.ingest([
    { hex: 'd10001', flight: 'FOL1', lat: 33.45, lon: -112.07, alt_baro: 30000, track: 90, seen: 0, seen_pos: 0, dbFlags: 0 },
  ], 'adsb.lol', t, 0, cov, false);
  h.api.startFollow('d10001');
  h.advance(5000); t = h.now();
  h.api.ingest([], 'adsb.lol', t, 0, cov, false);
  assert.ok(h.api.aircraft().d10001, 'followed aircraft retained after 1 missed scan');
  h.advance(5000); t = h.now();
  h.api.ingest([], 'adsb.lol', t, 0, { lat: 40.0, lon: -120.0, radius: 50, receivedAt: t }, false);
  assert.ok(h.api.aircraft().d10001, 'followed aircraft retained even outside coverage');
  assert.equal(h.api.positionStale(h.api.aircraft().d10001, t), true, 'followed aircraft shows stale');
});

if (failures.length) process.exitCode = 1;
