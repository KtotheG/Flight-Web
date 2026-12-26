'use strict';
/* v30 node regressions against the actual app.js IIFE (mocked DOM/network):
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
  '  select: function (h) { selectAircraft(h); }, unusedState: function () { return JSON.stringify({selected: selected, replay: !!replay, ids: Object.keys(aircraft).map(function (k) { return [k, aircraft[k].callsign, aircraft[k].detailRestricted]; }) }); }, detail: function () { return $("detail-source").textContent + String.fromCharCode(10) + ($("detail-route") ? $("detail-route").textContent : ""); },',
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
  // 1. Follow radius covers viewport corners at 0.87 NM on 844x390 landscape.
  api.setRange(9);
  const plane = { hex: 'c0181e', flight: 'CFJDL', lat: 32, lon: -111, seen_pos: 0, alt_baro: 3000, gs: 105, track: 201 };
  api.poll(); send({ now, ac: [plane] }); await flush();
  api.startFollow('c0181e');
  now += 1000; api.poll();
  const vp = api.viewport(32, -111);
  assert.ok(vp > 2, 'fixture viewport must exceed the old 2 NM follow query, got ' + vp);
  assert.ok(dist() >= Math.ceil(vp), 'Follow query ' + dist() + ' NM must cover viewport ' + vp.toFixed(2) + ' NM');
  send({ now, ac: [plane] }); await flush();
  assert.equal(api.notice(), '', 'no false "not scanned" notice after a Follow poll: ' + api.notice());
  results.push('follow radius ' + dist() + ' >= viewport ' + vp.toFixed(2));

  // 2. Empty backup scan plus appended restriction notice stays an empty search.
  api.follow(null); api.setRange(250);
  now += 5000; api.poll();
  send({ now, ac: [{ hex: 'abc123', lat: 32.01, lon: -111, seen_pos: 0 }] }); await flush();
  now += 5000; api.poll();
  send({ now, ac: [{ hex: 'AAA001', dbFlags: 8 }] }, 'airplanes.live'); await flush();
  const traffic = api.traffic();
  assert.notEqual(traffic, 'Traffic unavailable', 'notice-only rows must not read as unavailable traffic');
  assert.equal(traffic, 'No aircraft detected in this search', 'empty backup scan text: ' + traffic);
  results.push('empty backup + notice => ' + traffic);

  // 3. Retry-After on a revocation-only 200 keeps the quota hold.
  const before = api.retryUntil();
  now += 5000; api.poll();
  send({ ac: [{ hex: 'AAA001', dbFlags: 8 }] }, 'adsb.lol', '45'); await flush();
  assert.ok(api.retryUntil() >= now + 45000 && api.retryUntil() > before, 'Retry-After on revocation delivery must hold polling');
  results.push('quota hold preserved');

  // 4. privacyReset clears Replay identities (fail closed past the 512 cap).
  now += 60000; api.poll();
  const row = { hex: 'ddd004', flight: 'N4', lat: 32, lon: -111, seen_pos: 0 };
  send({ now, ac: [row] }); await flush();
  now += 2500; api.poll(); send({ now, ac: [row] }); await flush();
  const hist = now; api.enterReplay(); api.mark('ddd004');
  const has = t => !!api.hist(t)?.points.some(p => p.hex === 'ddd004');
  assert.ok(has(hist), 'track recorded before reset');
  now += 60000; api.poll();
  send({ ac: [], privacyReset: true }, 'adsb.lol'); await flush();
  assert.ok(!has(hist), 'privacyReset removes recorded Replay frames');
  assert.ok(!api.picked(), 'privacyReset clears the Replay pick');
  api.leaveReplay();
  results.push('privacyReset fail-closed');

  // 4b. privacyReset clears a displayed emergency banner even when the displayed identity
  //     is omitted from the bounded restricted list (review 6431997291).
  now += 960000; api.poll();
  const emg = { hex: 'eeb007', flight: 'SECRET7', squawk: '7700', lat: 32, lon: -111, seen_pos: 0, seen: 0 };
  send({ now, ac: [emg] }); await flush();
  now += 1000; api.updateDynamicText();
  let bs = api.bannerState(), bd = api.bannerDom();
  assert.ok(bs && bs.emergency && bs.hex === 'eeb007', 'emergency banner state shown for eeb007: ' + JSON.stringify(bs));
  assert.ok(/SECRET7/.test(bd.text) && !bd.hidden && bd.emergency, 'emergency banner DOM shows SECRET7: ' + JSON.stringify(bd));
  now += 5000; api.poll();
  // Overflow delivery: privacyReset with a bounded list that does NOT name eeb007.
  send({ ac: [{ hex: 'AAA001', dbFlags: 8 }, { hex: 'AAA002', dbFlags: 8 }], privacyReset: true }, 'adsb.lol'); await flush();
  bs = api.bannerState(); bd = api.bannerDom();
  assert.equal(bs, null, 'privacyReset clears emergency banner state immediately: ' + JSON.stringify(bs));
  assert.equal(bd.text, '', 'privacyReset clears emergency banner DOM text immediately: ' + JSON.stringify(bd));
  assert.equal(bd.hidden, true, 'privacyReset hides the emergency banner');
  assert.equal(bd.emergency, false, 'privacyReset removes emergency banner styling');
  assert.equal(bd.hasBanner, false, 'privacyReset removes has-banner body class');
  assert.equal(api.alertSeen(), 0, 'privacyReset drops remembered alert identities');
  // The next chrome tick may re-raise the emergency, but only as a withheld identity.
  now += 1000; api.updateDynamicText();
  bd = api.bannerDom();
  assert.ok(!/SECRET7|EEB007/i.test(bd.text), 'later chrome tick never re-shows the restricted identity: ' + bd.text);
  results.push('privacyReset clears emergency banner');

  // 5. WX off/on taps within one status interval reshow the faded pill.
  api.setLayers(16); api.setRain(1); api.updateWeatherDataStatus();
  fireDue(5000); fireDue(600);
  assert.equal(api.pill().faded, true, 'pill faded after 5 s');
  const click = id => elem(id).events.get('click')();
  click('btn-wx'); click('btn-wx');
  assert.equal(api.pill().hidden, false);
  assert.equal(api.pill().faded, false, 'WX off/on within the interval must reshow the pill immediately');
  fireDue(4000); assert.equal(api.pill().faded, false, 'reshown pill stays for 5 s');
  fireDue(1000); fireDue(600); assert.equal(api.pill().faded, true);
  results.push('pill re-show on WX taps');
  api.leaveReplay();
  // v31: a genuine unpositioned aircraft row is a detection, not "No aircraft detected".
  for (let i = 0; i < 14; i++) { now += 5000; api.poll(); send({ now: now / 1000, ac: [] }, 'adsb.lol'); await flush(); }
  now += 5000; api.poll();
  send({ now: now / 1000, ac: [{ hex: 'aaa001', seen: 0, flight: 'TEST1' }] }, 'adsb.lol'); await flush();
  let t1 = api.traffic();
  assert.equal(t1, 'No current aircraft shown', 'genuine unpositioned row must not read as zero aircraft or unavailable: ' + t1);
  now += 5000; api.poll();
  send({ now, ac: [{ hex: 'AAA002', dbFlags: 8 }] }, 'airplanes.live'); await flush();
  const t2 = api.traffic();
  assert.equal(t2, 'No aircraft detected in this search', 'notice-only scan still reads empty: ' + t2);
  results.push('unpositioned row => ' + t1 + '; notice-only => ' + t2);

  // v31: on-demand callsign route appears for commercial callsigns only, never private/restricted.
  api.leaveReplay();
  for (let i = 0; i < 190; i++) { now += 5000; api.poll(); send({ now, ac: [] }); await flush(); }
  now += 5000; api.poll();
  send({ now, ac: [
    { hex: 'a1b2c3', flight: 'ASA641', seen: 0, lat: 32.1, lon: -111.0, seen_pos: 0 },
    { hex: 'a1b2c4', flight: 'PRIVATE', seen: 0, lat: 32.2, lon: -111.0, seen_pos: 0 },
    { hex: 'a1b2c5', flight: 'UAL22', seen: 0, lat: 32.3, lon: -111.0, seen_pos: 0, dbFlags: 8 },
    { hex: 'a1b2c6', flight: 'N123AB', seen: 0, lat: 32.4, lon: -111.0, seen_pos: 0 }] }); await flush();
  const routeReqs = () => requests.filter(r => r.url.startsWith('/api/route?'));
  api.select('a1b2c3'); await flush();
  assert.equal(routeReqs().length, 1, 'commercial callsign selection requests its route');
  assert.match(routeReqs()[0].url, /^\/api\/route\?callsign=ASA641&lat=32\.1000&lon=-111\.0000$/, 'route lookup carries the live position');
  routeReqs()[0].resolve({ ok: true, status: 200, json: async () => ({ kind: 'callsign-route', airline: 'Alaska Airlines',
    origin: { icao_code: 'KTUS' }, destination: { icao_code: 'KSEA' }, source: 'adsbdb.com' }) });
  await flush(); await flush();
  assert.ok(api.detail().includes('Airline: Alaska Airlines\nDeparture: KTUS\nArrival: KSEA\n(callsign route)'), 'route shown prominently in detail: ' + api.detail());
  for (const hex of ['a1b2c4', 'a1b2c5', 'a1b2c6']) { api.select(hex); await flush(); }
  assert.equal(routeReqs().length, 1, 'PRIVATE, restricted and tail-number aircraft never trigger a route lookup');
  assert.equal(api.routeGuard({ hex: 'a1b2c7', callsign: 'Identity withheld' }), '');
  assert.equal(api.routeGuard({ hex: 'a1b2c8', callsign: 'DAL1023', detailRestricted: true }), '');
  assert.ok(!/callsign route/.test(api.detail()), 'no route line on non-commercial selection: ' + api.detail());
  results.push('route lookup on demand with privacy guard');

  console.log('PASS v30 node regressions: ' + results.join('; '));
})().catch(e => { console.error(e); process.exitCode = 1; });
