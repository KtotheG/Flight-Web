'use strict';
/* v31 fallback-audit node regressions against the actual app.js IIFE (mocked DOM/network):
 *  3. radar tiles served by the IEM/NOAA fallback (X-Radar-Fallback: 1 response header, read
 *     from fetch) are not labelled with the RainViewer frame time; RainViewer tiles keep the
 *     frame time. Provenance never reads the bounded resource-timing buffer.
 *  5. METAR/TAF fallback reports show their real observation/issue time and real source.
 */
const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
const file = process.argv[2] || path.join(__dirname, '../web/app.js');
let now = 1797726000000, sequence = 0;
const requests = [], timeouts = new Map(), intervals = new Map(), nodes = new Map();
const radarHeaders = new Map(); // radar tile URL -> response headers
let timingReads = 0, radarFallbackMode = false;
class Clock extends Date { static now() { return now; } }
function elem(id) {
  if (!nodes.has(id)) {
    const classes = new Set(['hidden']), events = new Map();
    nodes.set(id, { textContent: '', innerHTML: '', value: '', offsetHeight: 10, events,
      classList: { toggle(k, b) { if (b) classes.add(k); else classes.delete(k); }, contains(k) { return classes.has(k); }, add(k) { classes.add(k); }, remove(k) { classes.delete(k); } },
      style: { setProperty() {} }, addEventListener(k, f) { events.set(k, f); }, querySelectorAll() { return []; }, getContext() { return new Proxy({}, { get: (t, k) => k in t ? t[k] : (k === 'canvas' ? null : () => {}) }); },
      getAttribute() { return '0'; }, setAttribute() {}, appendChild() {}, removeChild() {}, focus() {}, blur() {}, setPointerCapture() {} });
  }
  return nodes.get(id);
}
const doc = { getElementById: elem, querySelectorAll: () => [], body: elem('body'), createElement: () => elem('created'), visibilityState: 'visible', addEventListener() {} };
const win = { document: doc, addEventListener() {}, FLIGHT_WEB_CONFIG: {}, location: { origin: 'https://flight.example', href: 'https://flight.example/' }, innerWidth: 1280, innerHeight: 800 };
const sandbox = { window: win, document: doc, navigator: { onLine: true }, Date: Clock, console, Math, URL, URLSearchParams, Set, Map, WeakSet,
  Blob,
  performance: { getEntriesByName() { timingReads++; return []; }, getEntriesByType() { timingReads++; return []; } },
  location: win.location,
  Image: class { set src(v) { this._src = v; if (v) { this.naturalWidth = 256; this.naturalHeight = 256; if (this.onload) this.onload(); } } },
  localStorage: { getItem: () => JSON.stringify({ home: { lat: 32, lon: -111 }, range: 250 }), setItem() {} },
  setTimeout(fn, ms) { const id = ++sequence; timeouts.set(id, { fn, ms, due: now + ms }); return id; }, clearTimeout(id) { timeouts.delete(id); },
  setInterval(fn, ms) { const id = ++sequence; intervals.set(ms, fn); return id; },
  fetch(url, opts) {
    if (String(url).includes('/tiles/rain/')) {
      radarFetches.push(url);
      radarFetchCaches.push(opts && opts.cache);
      const h = radarFallbackMode ? { 'X-Radar-Fallback': '1', 'X-Radar-Source': 'iem-nexrad-n0q', 'X-Radar-Time': 'unverified' } : {};
      return Promise.resolve({ ok: true, status: 200, headers: { get: k => (k in h ? h[k] : null) },
        blob: async () => new Blob([new Uint8Array(68)], { type: 'image/png' }) });
    }
    return new Promise((resolve, reject) => requests.push({ url, resolve, reject }));
  } };
const radarFetches = [], radarFetchCaches = [];
const src = fs.readFileSync(file, 'utf8'), split = src.indexOf('/* ---------------------------------------------------------------- boot */');
assert.ok(split >= 0);
vm.runInNewContext(src.slice(0, split) + `
  window.oracle = { layout, drawRain, updateWeatherDataStatus, lookupStation, showReport,
    setRain: function (v) { S.rain = v; },
    rain: function (info) { rainInfo = info; },
    tiles: function () { return tiles; } };
  $('weather-panel').classList.remove('hidden');
  view.lat = 32; view.lon = -111;
})();`, sandbox);
const api = win.oracle;
const tick = () => new Promise(setImmediate);
const status = () => { api.updateWeatherDataStatus(); return elem('weather-data-status').textContent; };

(async () => {
  // ---- 3. radar fallback provenance
  api.layout();
  api.setRain(1);
  const frameTime = Math.floor(now / 1000) - 300;
  api.rain({ frame: { time: frameTime, path: '/v2/radar/abcdef12' }, state: 'ready' });
  api.drawRain();
  const loaded = Object.keys(api.tiles()).filter(u => u.includes('/tiles/rain/'));
  assert.ok(loaded.length > 0, 'radar tiles requested');
  let text = status();
  assert.match(text, /Radar \d\d:\d\dZ/, 'RainViewer tiles keep the RainViewer frame time: ' + text);
  assert.doesNotMatch(text, /unverified/);
  assert.ok(radarFetches.length > 0, 'radar tiles are loaded through fetch so their headers can be read');
  assert.ok(radarFetchCaches.every(c => c !== 'no-store' && c !== 'reload'),
    'radar tile fetch uses the browser HTTP cache (not no-store): ' + JSON.stringify(radarFetchCaches));

  // The relay now serves the same tiles from the IEM/NOAA fallback. Cached tiles keep their
  // provenance; new tiles (a new frame path) are fetched and read X-Radar-Fallback directly.
  radarFallbackMode = true; // relay now serves IEM/NOAA fallback tiles

  api.rain({ frame: { time: frameTime, path: '/v2/radar/abcdef14' }, state: 'ready' });
  api.drawRain();
  await tick(); await tick(); await tick();
  const fallbackTiles = Object.keys(api.tiles()).filter(u => u.includes('/tiles/rain/v2/radar/abcdef14/'));
  assert.ok(fallbackTiles.length > 0, 'fallback frame tiles requested');
  api.drawRain();
  text = status();
  assert.match(text, /Radar fallback \(IEM\/NOAA\) · observation time unverified/, 'fallback radar is marked unverified: ' + text);
  assert.doesNotMatch(text, /Radar \d\d:\d\dZ/, 'fallback radar never shows the RainViewer frame time: ' + text);

  // A newer RainViewer frame uses different tile URLs: normal labelling returns.
  radarFallbackMode = false; // RainViewer recovered
  api.rain({ frame: { time: frameTime + 300, path: '/v2/radar/abcdef13' }, state: 'ready' });
  api.drawRain();
  await tick(); await tick(); await tick();
  api.drawRain();
  text = status();
  assert.match(text, /Radar \d\d:\d\dZ/, 'new RainViewer frame labelled normally: ' + text);
  assert.equal(timingReads, 0, 'radar provenance never consults performance resource timing');
  api.setRain(0);

  // ---- 5. fallback METAR/TAF keep real time and source
  const reportCalls = () => requests.filter(r => r.url.startsWith('/api/weather-report?'));
  const reply = data => ({ ok: true, status: 200, headers: { get() { return null; } }, text: async () => JSON.stringify(data), json: async () => data });
  api.lookupStation('KTUS');
  await tick();
  const obs = Math.floor(now / 1000) - 600;
  reportCalls().at(-1).resolve(reply([{ icaoId: 'KTUS', rawOb: 'KTUS 201500Z TGFTP', obsTime: obs, source: 'NOAA tgftp.nws.noaa.gov' }]));
  await tick(); await tick();
  let report = elem('weather-report').textContent;
  assert.match(report, /NOAA tgftp\.nws\.noaa\.gov/, 'tgftp fallback attributed to tgftp: ' + report);
  assert.doesNotMatch(report, /aviationweather\.gov/, 'tgftp fallback not mislabelled aviationweather.gov: ' + report);
  assert.match(report, /Observation \d\d:\d\dZ/, 'tgftp fallback keeps observation time: ' + report);
  assert.doesNotMatch(report, /Source time unverified/);

  api.showReport();
  await tick();
  reportCalls().at(-1).resolve(reply([{ icaoId: 'KTUS', rawOb: 'KTUS 201500Z IEM', obsTime: obs, source: 'Iowa Environmental Mesonet ASOS' }]));
  await tick(); await tick();
  report = elem('weather-report').textContent;
  assert.match(report, /Iowa Environmental Mesonet ASOS/, report);
  assert.match(report, /Observation \d\d:\d\dZ/, report);

  api.showReport();
  await tick();
  reportCalls().at(-1).resolve(reply([{ icaoId: 'KTUS', rawOb: 'KTUS 201500Z PRIMARY', obsTime: obs }]));
  await tick(); await tick();
  report = elem('weather-report').textContent;
  assert.match(report, /aviationweather\.gov/, 'primary reports keep aviationweather.gov attribution: ' + report);
  console.log('PASS v31 fallback regressions: radar fallback provenance, METAR/TAF fallback time + attribution');
})().catch(err => { console.error(err); process.exit(1); });
