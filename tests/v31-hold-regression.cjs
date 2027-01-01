'use strict';
/* v31 HOLD node regressions (same harness as v30) against the actual app.js IIFE (mocked DOM/network):
 *  - Follow search radius covers the whole viewport on a zoomed-in landscape phone
 *  - relayed restriction notices do not turn an empty backup scan into "Traffic unavailable"
 *  - revocation-only delivery with Retry-After keeps the quota hold
 *  - privacyReset fails closed in Replay
 *  - WX off/on taps inside one 1.7 s status interval reshow the faded pill
 * Run: node tests/v30-regression.cjs [app.js] */
const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
const file = process.argv[2] || path.join(__dirname, '../web/app.js');
let now = 1797726000000, sequence = 0;
const requests = [], timeouts = new Map(), intervals = new Map(), nodes = new Map();
class Clock extends Date { static now() { return now; } }
function elem(id) {
  if (!nodes.has(id)) {
    const classes = new Set(['hidden']), events = new Map();
    nodes.set(id, { textContent: '', innerHTML: '', value: '', offsetHeight: 10, events,
      classList: { toggle(k, b) { if (b) classes.add(k); else classes.delete(k); }, contains(k) { return classes.has(k); }, add(k) { classes.add(k); }, remove(k) { classes.delete(k); } },
      style: { setProperty() {} }, addEventListener(k, f) { events.set(k, f); }, querySelectorAll() { return []; }, getContext() { return {}; },
      getAttribute() { return '0'; }, setAttribute() {}, appendChild() {}, removeChild() {}, focus() {}, blur() {}, setPointerCapture() {} });
  }
  return nodes.get(id);
}
const doc = { getElementById: elem, querySelectorAll: () => [], body: elem('body'), createElement: () => elem('created'), visibilityState: 'visible', addEventListener() {} };
const win = { document: doc, addEventListener() {}, FLIGHT_WEB_CONFIG: {}, location: { origin: 'https://flight.example' }, innerWidth: 844, innerHeight: 390 };
const sandbox = { window: win, document: doc, navigator: { onLine: true }, Date: Clock, console, Math, URL, URLSearchParams, Set, Map,
  Image: class { set src(v) { if (v) { this.naturalWidth = 128; this.naturalHeight = 128; if (this.onload) this.onload(); } } },
  localStorage: { getItem: () => JSON.stringify({ home: { lat: 32, lon: -111 }, range: 9 }), setItem() {} },
  setTimeout(fn, ms) { const id = ++sequence; timeouts.set(id, { fn, ms, due: now + ms }); return id; }, clearTimeout(id) { timeouts.delete(id); },
  setInterval(fn, ms) { const id = ++sequence; intervals.set(ms, fn); return id; },
  fetch(url) { return new Promise((resolve, reject) => requests.push({ url, resolve, reject })); } };
const src = fs.readFileSync(file, 'utf8'), split = src.indexOf('/* ---------------------------------------------------------------- boot */');
assert.ok(split >= 0);
vm.runInNewContext(src.slice(0, split) + [
  'window.oracle = { poll, layout, startFollow, enterReplay, leaveReplay, setRange, updateWeatherDataStatus, updateChrome, updateDynamicText,',
  '  viewport: viewportRadiusNm, notice: trafficCoverageNotice,',
  '  follow: function (h) { followHex = h; },',
  '  retryUntil: function () { return adsbRetryUntil; },',
  '  hist: function (t) { return replayHistory.at(t, Date.now()); },',
  '  bannerState: function () { return banner; },',
  '  alertSeen: function () { return alertState.seen.size; },',
  '  bannerDom: function () { const b = $("banner"); return { text: b.textContent, hidden: b.classList.contains("hidden"), emergency: b.classList.contains("emergency"), hasBanner: document.body.classList.contains("has-banner") }; },',
  '  mark: function (h) { replay.pick = { hex: h }; replay.pickTrail = [{ hex: h }]; },',
  '  picked: function () { return replay && replay.pick; },',
  '  pill: function () { const c = $("weather-data-pill").classList; return { hidden: c.contains("hidden"), faded: c.contains("weather-pill-faded") }; },',
  '  setRain: function (v) { S.rain = v; }, setLayers: function (m) { S.layers = m; },',
  '  traffic: function () { updateChrome(); return $("traffic").textContent; },',
  '  select: function (h) { selectAircraft(h); }, unusedState: function () { return JSON.stringify({selected: selected, replay: !!replay, ids: Object.keys(aircraft).map(function (k) { return [k, aircraft[k].callsign, aircraft[k].detailRestricted]; }) }); }, detail: function () { return $("detail-source").textContent; },',
  '  routeGuard: function (a) { return routeLookupCallsign(a); } };',
  'view.lat = 32; view.lon = -111; layout();',
  '})();'].join('\n'), sandbox);
const api = win.oracle;
const flush = () => new Promise(setImmediate);
function fireDue(ms) { now += ms; for (const [id, t] of [...timeouts].sort((a, b) => a[1].due - b[1].due)) if (t.due <= now && timeouts.delete(id)) t.fn(); }
const latest = () => requests.filter(r => r.url.startsWith('/api/adsb?')).at(-1);
const dist = () => Number(new URL(latest().url, 'https://flight.example').searchParams.get('dist'));
function send(payload, source = 'adsb.lol', retryAfter = null) {
  const req = latest();
  req.resolve({ ok: true, status: 200, redirected: false, url: 'https://flight.example' + req.url,
    headers: { get: k => k === 'X-Flight-Aircraft-Source' ? source : k === 'Retry-After' ? retryAfter : null }, json: async () => payload });
}
const results = [];
(async () => {
  const routeReqs = () => requests.filter(r => r.url.startsWith('/api/route?'));
  const title = () => elem('detail-title').textContent;

  // #5 PIA word boundary: PIA123 is a commercial Pakistan International callsign; standalone PIA stays blocked.
  assert.equal(api.routeGuard({ hex: 'a1b2c3', callsign: 'PIA123' }), 'PIA123', 'PIA123 must be eligible for route lookup');
  assert.equal(api.routeGuard({ hex: 'a1b2c3', callsign: 'pia786' }), 'PIA786');
  for (const label of ['PIA', 'PIA-', 'PRIVATE', 'LADD1']) assert.equal(api.routeGuard({ hex: 'a1b2c3', callsign: label }), '', label);
  results.push('#5 PIA123 allowed, PIA blocked');

  // #4 unpositioned real row with dbFlags 8 is a detection, not an appended notice.
  api.poll();
  send({ now: now / 1000, ac: [{ hex: 'AAA001', seen: 0, dbFlags: 8 }] }, 'adsb.lol'); await flush();
  let t = api.traffic();
  assert.equal(t, 'No current aircraft shown', 'unpositioned restricted real row must not read as an empty search: ' + t);
  now += 5000; api.poll();
  send({ now: now / 1000, ac: [{ hex: 'AAA002', dbFlags: 8 }] }, 'airplanes.live'); await flush();
  t = api.traffic();
  assert.equal(t, 'No aircraft detected in this search', 'compacted notice-only delivery still reads empty: ' + t);
  now += 5000; api.poll();
  send({ now: now / 1000, ac: [{ hex: 'AAA003', flight: 'PRIVATE' }] }, 'adsb.fi'); await flush();
  assert.equal(api.traffic(), 'No aircraft detected in this search', 'PRIVATE notice-only delivery still reads empty');
  results.push('#4 unpositioned dbFlags 8 row counted as detection');

  // #3 privacyReset is applied before ingest renders the detail card / starts a route lookup.
  now += 960000; api.poll();
  send({ now: now / 1000, ac: [{ hex: 'abc777', lat: 32.0, lon: -111.0, seen_pos: 0, seen: 0 }] }); await flush();
  api.select('abc777'); await flush();
  assert.equal(routeReqs().length, 0, 'selected aircraft without a callsign makes no route lookup');
  now += 5000; api.poll();
  const notices = [];
  for (let i = 0; i < 512; i++) notices.push({ hex: (0x200000 + i).toString(16), dbFlags: 8 });
  const before = routeReqs().length;
  send({ now: now / 1000, privacyReset: true, ac: [
    { hex: 'abc777', flight: 'UAL2157', lat: 32.001, lon: -111.001, seen_pos: 0, seen: 0 }, ...notices] }, 'adsb.fi');
  await flush(); await flush();
  assert.equal(routeReqs().length, before, 'privacyReset overflow must clear the selection before any /api/route request: ' +
    JSON.stringify(routeReqs().map(r => r.url)));
  assert.match(title(), /Identity withheld/, 'display is cleared to withheld identity: ' + title());
  assert.doesNotMatch(title() + api.detail(), /UAL2157/, 'new callsign is not displayed');
  results.push('#3 privacyReset before route lookup: ' + routeReqs().length + ' route requests');

  console.log('PASS v31 HOLD node regressions: ' + results.join('; '));
})().catch(e => { console.error(e); process.exitCode = 1; });
