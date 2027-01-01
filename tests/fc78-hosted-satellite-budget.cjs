'use strict';
/* FC-78: hosted apps.grok.bot satellite budget at wide ranges on a 3x iPhone portrait,
 * queued satellite tiles reported as loading under the hosted cap of 6, satellite not
 * starved by other tiles in flight, and a real failure still reported as unavailable. */
const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
const src = fs.readFileSync(process.argv[2] || path.join(__dirname, '../web/app.js'), 'utf8');
const boot = src.indexOf('/* ---------------------------------------------------------------- boot */'); assert.ok(boot >= 0);

function makeEnv(opts) {
  const W = 390, H = 844, dpr = 3;
  const elements = new Map(), images = [], fetches = [];
  const context = { save() {}, restore() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, closePath() {}, arc() {},
    fill() {}, clip() {}, rect() {}, setTransform() {}, translate() {}, scale() {}, rotate() {}, measureText: s => ({ width: String(s).length * 7 }),
    setLineDash() {}, drawImage() {}, fillText() {}, strokeText() {} };
  function node(id) {
    if (elements.has(id)) return elements.get(id);
    const classes = new Set(['hidden']);
    const el = { textContent: '', innerHTML: '', offsetHeight: 20, style: { setProperty() {} }, addEventListener() {},
      classList: { toggle(k, on) { if (on) classes.add(k); else classes.delete(k); }, contains: k => classes.has(k), add: k => classes.add(k), remove: k => classes.delete(k) },
      getContext: () => context, querySelectorAll: () => [], setAttribute() {}, getAttribute() { return 0; }, appendChild() {} };
    elements.set(id, el); return el;
  }
  const doc = { getElementById: node, body: node('body'), querySelectorAll: () => [], addEventListener() {}, createElement: () => node('created'), visibilityState: 'visible' };
  const win = { document: doc, innerWidth: W, innerHeight: H, devicePixelRatio: dpr, addEventListener() {}, FLIGHT_WEB_CONFIG: {} };
  class Img { constructor() { images.push(this); this.naturalWidth = 0; this.naturalHeight = 0; } }
  const fixture = [
    "window.fc78={",
    "  range(r){S.range=r;}, photo(){S.photo=true;},",
    "  paint(){drawBasemap();return photoViewport;},",
    "  pill(){updateCoverageReadout();return $('map-coverage').textContent;},",
    "  tiles(){return tiles;}, inflight(){return tileInFlight;}, setInflight(n){tileInFlight=n;},",
    "  photoInflight(){return photoTileInFlight;}, setPhotoInflight(n){photoTileInFlight=n;}, resetTiles(){tiles={};tileInFlight=0;photoTileInFlight=0;}, hosted(){return hostedEdge();},",
    "  hold(ms){hostEdgeHoldUntil=Date.now()+ms;},",
    "  loading(url){return photoLoading(url);},",
    "  request(url){return tile(url);},",
    "  eox:eoxTileUrl,",
    "}; layout(); view.lat=32.13; view.lon=-110.94; })();"].join('\n');
  vm.runInNewContext(src.slice(0, boot) + fixture, { window: win, document: doc, navigator: { onLine: true }, console, Math, URLSearchParams,
    location: { hostname: opts.hostname },
    Image: Img, Blob: function Blob() {}, URL: Object.assign(function URL() {}, { createObjectURL: () => 'blob:x', revokeObjectURL() {} }),
    localStorage: { getItem: () => null, setItem() {} }, setTimeout: () => 1, clearTimeout() {}, setInterval() {},
    fetch(url) { fetches.push(String(url)); return new Promise(() => {}); } });
  return { t: win.fc78, images, fetches };
}
function photoCount(e) { return Object.keys(e.t.tiles()).filter(u => u.indexOf('/tiles/eox/') !== -1).length; }
function settle(e) {
  const tiles = e.t.tiles();
  for (const u in tiles) if (tiles[u].loading) { tiles[u].loading = false; tiles[u].ok = true; tiles[u].img = { naturalWidth: 256, naturalHeight: 256 }; }
  e.t.setInflight(0);
  vmPhotoReset(e);
}
function vmPhotoReset(e) { e.t.setPhotoInflight(0); }

for (const hostname of ['flight.apps.grok.bot', 'localhost']) {
  const hosted = hostname !== 'localhost';
  const e = makeEnv({ hostname });
  assert.equal(e.t.hosted(), hosted, 'hosted detection for ' + hostname);
  const counts = {};
  for (const nm of [100, 152, 244]) {
    e.t.resetTiles(); e.t.range(nm * 10); e.t.photo();
    for (let i = 0; i < 40; i++) { e.t.paint(); settle(e); }
    counts[nm] = photoCount(e);
  }
  console.log(hostname, JSON.stringify(counts));
  if (hosted) {
    assert.ok(counts[152] <= 32, 'hosted 152 NM satellite tiles stay well under the edge limiter: ' + counts[152]);
    assert.ok(counts[244] <= 32, 'hosted 244 NM satellite tiles stay well under the edge limiter: ' + counts[244]);
  } else {
    assert.ok(counts[244] > 40, 'non-hosted 244 NM keeps full detail: ' + counts[244]);
  }
}

// Queued satellite tiles under the hosted cap of 6 read as loading, not unavailable.
{
  const e = makeEnv({ hostname: 'flight.apps.grok.bot' }), t = e.t;
  t.range(2440); t.photo();
  t.paint();
  assert.equal(t.photoInflight(), 6, 'hosted satellite starts at most 6 at once, got ' + t.photoInflight());
  const queued = t.eox(3, 1, 1);
  assert.equal(t.tiles()[queued], undefined);
  assert.equal(t.loading(queued), true, 'satellite tile queued behind the hosted cap of 6 is loading');
  const cov = t.paint();
  if (cov.missing > 0) assert.equal(cov.loading, true, 'missing coverage while queued is loading');
  assert.doesNotMatch(t.pill(), /unavailable/, 'queued satellite is not reported unavailable: ' + t.pill());

  // Other tiles occupying the shared counter must not starve satellite.
  const e2 = makeEnv({ hostname: 'flight.apps.grok.bot' });
  e2.t.setInflight(8);
  e2.t.request(e2.t.eox(6, 10, 10));
  assert.equal(e2.t.photoInflight(), 1, 'satellite starts while 8 other tiles are in flight');

  // Edge hold defers requests: that is loading, not unavailable.
  const e3 = makeEnv({ hostname: 'flight.apps.grok.bot' });
  e3.t.hold(8000);
  assert.equal(e3.t.loading(e3.t.eox(6, 11, 11)), true, 'edge hold counts as loading');
  const failed = e3.t.eox(6, 12, 12);
  e3.t.tiles()[failed] = { loading: false, failed: true, retryAt: Date.now() + 8000 };
  assert.equal(e3.t.loading(failed), true, 'failed tile waiting out the edge hold counts as loading');
}

// Without a hold, a failed tile is not loading (real failure still shows lower detail / unavailable).
{
  const e = makeEnv({ hostname: 'flight.apps.grok.bot' });
  const failed = e.t.eox(6, 12, 12);
  e.t.tiles()[failed] = { loading: false, failed: true, retryAt: Date.now() + 3000 };
  assert.equal(e.t.loading(failed), false, 'failed tile outside an edge hold is not loading');
  const local = makeEnv({ hostname: 'localhost' });
  local.t.setInflight(6);
  assert.equal(local.t.loading(local.t.eox(6, 1, 1)), false, 'non-hosted queue check still uses TILE_LIMIT 24');
}
console.log('PASS fc78 hosted satellite budget, queued-loading state, no satellite starvation, real failures unchanged');
