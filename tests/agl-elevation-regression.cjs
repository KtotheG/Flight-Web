/* AGL: selected aircraft detail card shows MSL and approximate terrain AGL. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname, '../web/app.js'), 'utf8');
const boot = src.indexOf('/* ---------------------------------------------------------------- boot */');
assert.ok(boot > 0);
const nodes = new Map(), requests = [];
function node(id) {
  if (!nodes.has(id)) {
    const classes = new Set(['hidden']);
    nodes.set(id, { textContent: '', innerHTML: '', style: { setProperty() {} }, events: new Map(),
      classList: { toggle(k, on) { if (on) classes.add(k); else classes.delete(k); }, contains: k => classes.has(k), add: k => classes.add(k), remove: k => classes.delete(k) },
      addEventListener() {}, querySelectorAll: () => [], getContext: () => ({}), getAttribute: () => '0', setAttribute() {}, appendChild() {}, focus() {}, blur() {}, setPointerCapture() {} });
  }
  return nodes.get(id);
}
const doc = { getElementById: node, body: node('body'), querySelectorAll: () => [], createElement: () => node('c'), addEventListener() {}, visibilityState: 'visible' };
const win = { document: doc, addEventListener() {}, FLIGHT_WEB_CONFIG: {}, innerWidth: 390, innerHeight: 844 };
vm.runInNewContext(src.slice(0, boot) + '\n' + [
  'window.__agl = { ingest: ingest, selectAircraft: selectAircraft, renderDetail: renderDetail, aircraftAt: function (h) { return aircraft[h]; } };',
  'view.lat = 32; view.lon = -111; layout();',
  '})();'
].join('\n'), {
  window: win, document: doc, navigator: { onLine: true }, console, Math, URLSearchParams, Image: class {},
  localStorage: { getItem: () => null, setItem() {} },
  setTimeout, clearTimeout, setInterval() {},
  fetch(url) { return new Promise((resolve, reject) => requests.push({ url: String(url), resolve, reject })); },
});
const t = win.__agl;
const elev = () => requests.filter(r => r.url.startsWith('/api/elevation?'));
const flush = () => new Promise(r => setImmediate(r));
(async () => {
  const now = Date.now();
  t.ingest([
    { hex: 'abc123', flight: 'N1', lat: 32.30, lon: -110.80, seen_pos: 1, alt_baro: 12400, alt_geom: 12600 },
    { hex: 'abc124', flight: 'N2', lat: 32.304, lon: -110.803, seen_pos: 1, alt_baro: 9000 },
    { hex: 'abc125', flight: 'N3', lat: 33.50, lon: -110.80, seen_pos: 1, alt_baro: 'ground' },
  ], 'adsb.lol', now);
  assert.equal(t.aircraftAt('abc123').altGeom, 12600, 'alt_geom captured');
  assert.equal(t.aircraftAt('abc124').altGeom, null, 'missing alt_geom stays null');
  t.selectAircraft('abc123');
  const body = () => node('detail-body').textContent;
  assert.match(body(), /Altitude 12,400 ft MSL\n/, 'while loading: clean MSL');
  assert.doesNotMatch(body(), /AGL/);
  t.renderDetail(); t.renderDetail();
  assert.equal(elev().length, 1, 'in-flight lookups deduped');
  assert.equal(elev()[0].url, '/api/elevation?lat=32.3000&lon=-110.8000');
  // switch aircraft before the first lookup resolves: stale callback must not overwrite the new card
  t.selectAircraft('abc124');
  assert.equal(elev().length, 1, 'same ~1 km grid cell reuses the pending lookup');
  elev()[0].resolve({ status: 200, json: async () => ({ ok: true, elev_ft: 2600 }) });
  await flush(); await flush();
  assert.match(body(), /Altitude 9,000 ft MSL \(~6,400 ft AGL\)/, 'abc124 uses baro alt minus terrain');
  t.selectAircraft('abc123');
  assert.equal(elev().length, 1, 'cached grid cell: no new request');
  assert.match(body(), /Altitude 12,400 ft MSL \(~10,000 ft AGL\)/, 'abc123 uses geometric alt minus terrain');
  t.selectAircraft('abc125');
  assert.match(body(), /Altitude On ground/);
  assert.equal(elev().length, 1, 'ground aircraft makes no elevation lookup');
  // upstream unavailable: keep clean MSL, no error text
  t.ingest([{ hex: 'abc126', flight: 'N4', lat: 34.50, lon: -110.80, seen_pos: 1, alt_baro: 5000 }], 'adsb.lol', Date.now());
  t.selectAircraft('abc126');
  assert.equal(elev().length, 2);
  elev()[1].resolve({ status: 200, json: async () => ({ ok: false }) });
  await flush(); await flush();
  assert.match(body(), /Altitude 5,000 ft MSL\n/);
  assert.doesNotMatch(body(), /AGL|error|unavailable/i);
  console.log('PASS AGL: alt_geom capture, terrain lookup dedupe/cache, MSL + approx AGL card text, stale-selection guard, unavailable fallback');
})().catch(e => { console.error(e); process.exit(1); });
