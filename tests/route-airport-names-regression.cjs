'use strict';
/* Airport K-designator translation (client): Departure/Arrival show city, state and airport
 * name when the server supplies them, legacy payloads keep their old labels, name-only
 * endpoints still render, and nothing leaks raw JSON / empty {} / undefined.
 * Run: node tests/route-airport-names-regression.cjs [path/to/app.js] */
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const file = process.argv[2] || path.join(__dirname, '../web/app.js');
let now = 1000000;
let sequence = 0;
const requests = [];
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
const win = { document: doc, addEventListener() {}, FLIGHT_WEB_CONFIG: {}, innerWidth: 390, innerHeight: 844 };
const sandbox = {
  window: win, document: doc, navigator: { onLine: true }, Date: Clock, console, Math, URLSearchParams, AbortController, TextDecoder,
  Image: class {},
  localStorage: { getItem: () => JSON.stringify({ home: { lat: 32, lon: -111 }, range: 250 }), setItem() {} },
  setTimeout(fn) { return ++sequence; }, clearTimeout() {}, setInterval() { return ++sequence; },
  fetch(url, opts) { return new Promise((resolve, reject) => requests.push({ url, opts, resolve, reject })); },
};
const source = fs.readFileSync(file, 'utf8');
const split = source.indexOf('/* ---------------------------------------------------------------- boot */');
assert.ok(split >= 0, 'expected script structure');
vm.runInNewContext(source.slice(0, split) + '\n  window.oracle = { ingest, selectAircraft };\n  view.lat = 32; view.lon = -111; layout();\n})();', sandbox);
const api = win.oracle;
const flush = () => new Promise(setImmediate);
const routeReqs = () => requests.filter(r => String(r.url).startsWith('/api/route?'));
const routeText = () => elem('detail-route').textContent;

const cases = [
  ['hexdb KTUS-KPHX enriched', 'ASH101',
    { origin: { icao_code: 'KTUS', municipality: 'Tucson', region: 'AZ', name: 'Tucson International Airport' },
      destination: { icao_code: 'KPHX', municipality: 'Phoenix', region: 'AZ', name: 'Phoenix Sky Harbor International Airport' } },
    'Airline: American Airlines\nDeparture: Tucson, AZ \u2014 Tucson International Airport (KTUS)\nArrival: Phoenix, AZ \u2014 Phoenix Sky Harbor International Airport (KPHX)\n(callsign route)'],
  ['hexdb KPDX-KJFK enriched with IATA', 'ASA102',
    { origin: { icao_code: 'KPDX', iata_code: 'PDX', municipality: 'Portland', region: 'OR', name: 'Portland International Airport' },
      destination: { icao_code: 'KJFK', iata_code: 'JFK', municipality: 'New York', region: 'NY', name: 'John F. Kennedy International Airport' } },
    'Airline: American Airlines\nDeparture: Portland, OR \u2014 Portland International Airport (PDX / KPDX)\nArrival: New York, NY \u2014 John F. Kennedy International Airport (JFK / KJFK)\n(callsign route)'],
  ['regional KSDL-KRYN-like', 'ASH103',
    { origin: { icao_code: 'KSDL', municipality: 'Scottsdale', region: 'AZ', name: 'Scottsdale Airport' },
      destination: { icao_code: 'KRYN', municipality: 'Tucson', region: 'AZ', name: 'Ryan Field' } },
    'Airline: American Airlines\nDeparture: Scottsdale, AZ \u2014 Scottsdale Airport (KSDL)\nArrival: Tucson, AZ \u2014 Ryan Field (KRYN)\n(callsign route)'],
  ['regional KFFZ-KDVT', 'ASH104',
    { origin: { icao_code: 'KFFZ', municipality: 'Mesa', region: 'AZ', name: 'Falcon Field' },
      destination: { icao_code: 'KDVT', municipality: 'Phoenix', region: 'AZ', name: 'Phoenix Deer Valley Airport' } },
    'Airline: American Airlines\nDeparture: Mesa, AZ \u2014 Falcon Field (KFFZ)\nArrival: Phoenix, AZ \u2014 Phoenix Deer Valley Airport (KDVT)\n(callsign route)'],
  ['international EGLL-CYYZ', 'BAW105',
    { origin: { icao_code: 'EGLL', iata_code: 'LHR', municipality: 'London', region: 'GB', name: 'London Heathrow Airport' },
      destination: { icao_code: 'CYYZ', iata_code: 'YYZ', municipality: 'Toronto', region: 'ON', name: 'Toronto Pearson International Airport' } },
    'Airline: American Airlines\nDeparture: London, GB \u2014 London Heathrow Airport (LHR / EGLL)\nArrival: Toronto, ON \u2014 Toronto Pearson International Airport (YYZ / CYYZ)\n(callsign route)'],
  ['legacy city only keeps old label', 'UAL106',
    { origin: { icao_code: 'KEWR', iata_code: 'EWR', municipality: 'Newark' },
      destination: { icao_code: 'KDEN', iata_code: 'DEN', municipality: 'Denver' } },
    'Airline: American Airlines\nDeparture: Newark (EWR / KEWR)\nArrival: Denver (DEN / KDEN)\n(callsign route)'],
  ['legacy bare code stays code when unknown', 'UAL107',
    { origin: { icao_code: 'ZZZZ' }, destination: { icao_code: 'KSEA' } },
    'Airline: American Airlines\nDeparture: ZZZZ\nArrival: KSEA\n(callsign route)'],
  ['name-only endpoint', 'UAL108',
    { origin: { name: 'San Francisco International Airport' },
      destination: { icao_code: 'KDEN', iata_code: 'DEN', municipality: 'Denver', region: 'CO', name: 'Denver International Airport' } },
    'Airline: American Airlines\nDeparture: San Francisco International Airport\nArrival: Denver, CO \u2014 Denver International Airport (DEN / KDEN)\n(callsign route)'],
  ['region without city', 'ASH109',
    { origin: { icao_code: 'KABC', region: 'AZ', name: 'Some Field' }, destination: { icao_code: 'KTUS', municipality: 'Tucson', region: 'AZ' } },
    'Airline: American Airlines\nDeparture: AZ \u2014 Some Field (KABC)\nArrival: Tucson, AZ (KTUS)\n(callsign route)'],
  ['hostile markup stripped', 'ASH110',
    { origin: { icao_code: 'KTUS', municipality: '<b>Tucson</b>', region: 'AZ', name: 'Tucson\u202e International Airport' },
      destination: {} },
    'Airline: American Airlines\nDeparture: b Tucson /b, AZ \u2014 Tucson International Airport (KTUS)'],
];

(async () => {
  let n = 0;
  for (const [label, cs, route, expected] of cases) {
    n++;
    const hex = 'b0b0' + String(10 + n);
    now += 1000;
    api.ingest([{ hex, flight: cs, lat: 32.2 + n * 0.5, lon: -110.9, track: 300, seen_pos: 0, dbFlags: 0, alt_baro: 35000, gs: 450 }], 'adsb.lol', now);
    api.selectAircraft(hex);
    await flush();
    const req = routeReqs()[routeReqs().length - 1];
    assert.ok(req && req.url.includes('callsign=' + cs), label + ' route requested: ' + (req && req.url));
    req.resolve({ ok: true, status: 200, json: async () => Object.assign({ kind: 'callsign-route', airline: 'American Airlines', source: 'hexdb.io' }, route) });
    await flush(); await flush();
    const text = routeText();
    assert.equal(text, expected, label + ': ' + JSON.stringify(text));
    assert.doesNotMatch(text, /undefined|null|\{\}|\[object/, label + ' no leaks: ' + text);
    if (/enriched|regional|international/.test(label)) {
      assert.doesNotMatch(text, /^(Departure|Arrival): K[A-Z]{3}$/m, label + ' no bare K designator: ' + text);
    }
  }
  console.log('PASS route airport names: ' + cases.length + ' cases (city, state, airport name; legacy labels preserved; no leaks)');
})().catch(e => { console.error(e); process.exitCode = 1; });
