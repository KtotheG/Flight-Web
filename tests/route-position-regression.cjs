'use strict';
/* Route position check (client): the route lookup carries live lat/lon/track, a rejected
 * route shows the airline but never a contradictory Departure/Arrival, and a cached answer
 * for a callsign is not reused once the aircraft has moved or turned somewhere else.
 * Run: node tests/route-position-regression.cjs [path/to/app.js] */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const file = process.argv[2] || path.join(__dirname, '../web/app.js');
let now = 1000000;
let sequence = 0;
const requests = [];
const timeouts = new Map();
const intervals = new Map();
const nodes = new Map();
class Clock extends Date { static now() { return now; } }
function elem(id) {
  if (!nodes.has(id)) {
    const classes = new Set(['hidden']);
    nodes.set(id, {
      textContent: '', innerHTML: '', value: '', offsetHeight: 10,
      classList: {
        toggle(k, b) { if (b) classes.add(k); else classes.delete(k); },
        contains(k) { return classes.has(k); }, add(k) { classes.add(k); }, remove(k) { classes.delete(k); },
      },
      style: { setProperty() {} }, addEventListener() {}, querySelectorAll() { return []; }, getContext() { return {}; },
      getAttribute() { return '0'; }, setAttribute() {}, appendChild() {}, removeChild() {}, focus() {}, blur() {}, setPointerCapture() {},
    });
  }
  return nodes.get(id);
}
const doc = { getElementById: elem, querySelectorAll: () => [], body: elem('body'), createElement: () => elem('created'),
  visibilityState: 'visible', addEventListener() {} };
const win = { document: doc, addEventListener() {}, FLIGHT_WEB_CONFIG: {}, innerWidth: 844, innerHeight: 390 };
const sandbox = {
  window: win, document: doc, navigator: { onLine: true }, Date: Clock, console, Math, URLSearchParams, AbortController, TextDecoder,
  Image: class {},
  localStorage: { getItem: () => JSON.stringify({ home: { lat: 32, lon: -111 }, range: 250 }), setItem() {} },
  setTimeout(fn, ms) { const id = ++sequence; timeouts.set(id, { fn, ms, due: now + ms }); return id; },
  clearTimeout(id) { timeouts.delete(id); }, setInterval(fn, ms) { const id = ++sequence; intervals.set(ms, fn); return id; },
  fetch(url, opts) { return new Promise((resolve, reject) => requests.push({ url, opts, resolve, reject })); },
};
const source = fs.readFileSync(file, 'utf8');
const split = source.indexOf('/* ---------------------------------------------------------------- boot */');
assert.ok(split >= 0, 'expected script structure');
vm.runInNewContext(source.slice(0, split) + `
  window.oracle = { ingest, poll, selectAircraft };
  view.lat = 32; view.lon = -111; layout();
})();`, sandbox);
const api = win.oracle;
const flush = () => new Promise(setImmediate);
const routeReqs = () => requests.filter(r => String(r.url).startsWith('/api/route?'));
const routeText = () => elem('detail-route').textContent;
function feed(rows) { now += 1000; api.ingest(rows, 'adsb.lol', now); }
const reply = (req, body, status = 200) => req.resolve({ ok: status === 200, status, json: async () => body });

(async () => {
  // 1. Keith's case: westbound over Arizona, server rejects Portland -> New York but keeps the airline.
  feed([{ hex: 'a0b0c0', flight: 'ASA123', lat: 32.2, lon: -110.9, track: 270, seen_pos: 0, dbFlags: 0, alt_baro: 35000, gs: 450 }]);
  api.selectAircraft('a0b0c0');
  await flush();
  assert.equal(routeReqs().length, 1, 'one route lookup');
  assert.equal(routeReqs()[0].url, '/api/route?callsign=ASA123&lat=32.2000&lon=-110.9000&track=270.0');
  reply(routeReqs()[0], { kind: 'callsign-route', airline: 'Alaska Airlines', origin: null, destination: null,
    source: 'adsbdb.com', callsign: 'ASA123', route_check: 'rejected' });
  await flush(); await flush();
  assert.match(routeText(), /Airline: Alaska Airlines/, 'airline kept: ' + routeText());
  assert.doesNotMatch(routeText(), /Departure|Arrival|Portland|New York|callsign route/, 'rejected endpoints never shown: ' + routeText());

  // 2. Same callsign, aircraft now far away and eastbound: the rejected answer is not reused.
  const before = routeReqs().length;
  feed([{ hex: 'a0b0c0', flight: 'ASA123', lat: 46.5, lon: -110.0, track: 80, seen_pos: 0, dbFlags: 0, alt_baro: 35000, gs: 450 }]);
  api.selectAircraft('a0b0c0');
  await flush();
  assert.equal(routeReqs().length, before + 1, 'moved/turned aircraft asks again with its new position');
  const again = routeReqs()[routeReqs().length - 1];
  assert.equal(again.url, '/api/route?callsign=ASA123&lat=46.5000&lon=-110.0000&track=80.0');
  assert.doesNotMatch(routeText(), /Departure|Arrival/, 'old answer not shown while the new lookup is pending');
  reply(again, { kind: 'callsign-route', airline: 'Alaska Airlines', origin: { icao_code: 'KPDX', municipality: 'Portland' },
    destination: { icao_code: 'KJFK', municipality: 'New York' }, source: 'adsbdb.com', route_check: 'position-verified' });
  await flush(); await flush();
  assert.match(routeText(), /Departure: Portland \(KPDX\)/, routeText());
  assert.match(routeText(), /Arrival: New York \(KJFK\)/, routeText());

  // 3. Small movement inside the same coarse cell does not spam lookups.
  const settled = routeReqs().length;
  feed([{ hex: 'a0b0c0', flight: 'ASA123', lat: 46.52, lon: -110.01, track: 82, seen_pos: 0, dbFlags: 0, alt_baro: 35000, gs: 450 }]);
  api.selectAircraft('a0b0c0');
  await flush();
  assert.equal(routeReqs().length, settled, 'no extra lookup for a tiny position change');

  // 4. A different aircraft reusing the same callsign elsewhere gets its own lookup.
  feed([{ hex: 'a0b0c0', flight: 'ASA123', lat: 46.52, lon: -110.01, track: 82, seen_pos: 0, dbFlags: 0, alt_baro: 35000, gs: 450 },
        { hex: 'd0e0f0', flight: 'ASA123', lat: 32.2, lon: -110.9, track: 270, seen_pos: 0, dbFlags: 0, alt_baro: 33000, gs: 440 }]);
  api.selectAircraft('d0e0f0');
  await flush();
  assert.equal(routeReqs().length, settled + 1, 'same callsign on another aircraft/position is re-checked');
  assert.match(routeReqs()[routeReqs().length - 1].url, /lat=32\.2000&lon=-110\.9000&track=270\.0$/);
  assert.doesNotMatch(routeText(), /Portland|New York/, 'previous aircraft route not shown for the other aircraft');
  reply(routeReqs()[routeReqs().length - 1], { kind: 'callsign-route', airline: 'Alaska Airlines', origin: null, destination: null,
    route_check: 'rejected' });
  await flush(); await flush();
  assert.doesNotMatch(routeText(), /Departure|Arrival|Portland|New York/, routeText());

  console.log('PASS route position check: lookup carries lat/lon/track, rejected endpoints hidden, cache keyed by aircraft and position');
})().catch(e => { console.error(e); process.exitCode = 1; });
