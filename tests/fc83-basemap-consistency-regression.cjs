'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'web', 'app.js'), 'utf8');

function makeEnv(opts = {}) {
  const draws = [];
  const noop = () => {};
  const ctx = {
    save: noop, restore: noop, fillRect: noop, clearRect: noop, beginPath: noop, moveTo: noop,
    lineTo: noop, stroke: noop, arc: noop, fill: noop, translate: noop, rotate: noop, closePath: noop,
    scale: noop, rect: noop, clip: noop, setTransform: noop, quadraticCurveTo: noop, bezierCurveTo: noop, ellipse: noop,
    fillText: noop, strokeText: noop, setLineDash: noop, measureText: () => ({ width: 20 }),
    drawImage(img, ...args) { draws.push({ img, args }); },
    createLinearGradient: () => ({ addColorStop: noop }),
    createRadialGradient: () => ({ addColorStop: noop }),
  };
  const el = () => ({
    classList: { add: noop, remove: noop, toggle: noop, contains: () => false },
    style: { setProperty: noop, removeProperty: noop }, dataset: {}, addEventListener: noop, removeEventListener: noop,
    setAttribute: noop, getAttribute: () => null, querySelector: () => el(), querySelectorAll: () => [],
    getContext: () => ctx, getBoundingClientRect: () => ({ width: 430, height: 932, top: 0, left: 0, right: 430, bottom: 932 }),
    appendChild: noop,
  });
  const imgs = [];
  class FakeImage {
    constructor() { this.naturalWidth = 256; this.naturalHeight = 256; imgs.push(this); }
    set src(v) { this._src = v; }
    get src() { return this._src; }
  }
  const win = {
    innerWidth: 430, innerHeight: 932, devicePixelRatio: 3,
    location: { hostname: opts.hostname || 'localhost', protocol: 'http:', search: '', hash: '' },
    addEventListener: noop, matchMedia: () => ({ matches: false, addEventListener: noop }),
    requestAnimationFrame: noop, cancelAnimationFrame: noop,
  };
  const doc = {
    getElementById: () => el(), querySelector: () => el(), querySelectorAll: () => [],
    createElement: () => el(), body: el(), documentElement: el(), addEventListener: noop,
  };
  const hook = [
    'window.__fc83 = {',
    '  tiles: () => tiles,',
    '  S: () => S,',
    '  view: () => view,',
    '  setWH: (w, h, dpr) => { W = w; H = h; DPR = dpr; },',
    '  drawPhoto: () => drawPhotoLayer(),',
    '  drawSec: () => drawSectional(),',
    '  eoxUrl: (z, x, y, s) => eoxTileUrl(z, x, y, s),',
    '  photoSource: () => photoSource,',
    '  setPhotoSource: (s) => { photoSource = s; photoSourceFallbackAt = s === PHOTO_PRIMARY_SOURCE ? 0 : Date.now(); },',
    '  resetTiles: () => { for (const k of Object.keys(tiles)) delete tiles[k]; tileInFlight = 0; photoTileInFlight = 0; secTileInFlight = 0; },',
    '  resetInflight: () => { tileInFlight = 0; photoTileInFlight = 0; secTileInFlight = 0; },',
    '};',
  ].join('\n');
  const wrapped = src.replace(/\}\)\(\);\s*$/, hook + '\n})();\n');
  vm.runInNewContext(wrapped, {
    window: win, document: doc, navigator: { userAgent: 'test' }, Image: FakeImage,
    localStorage: { getItem: () => null, setItem: noop },
    setTimeout: () => 1, clearTimeout: noop, setInterval: () => 1, clearInterval: noop,
    location: win.location, URL, URLSearchParams, performance: { now: () => Date.now() },
    requestAnimationFrame: noop, cancelAnimationFrame: noop, fetch: () => new Promise(() => {}),
    console, Math, Date, Object, Array, Number, String, Boolean, RegExp, JSON, Error,
    encodeURIComponent, decodeURIComponent, isFinite, parseInt, parseFloat,
  });
  return { api: win.__fc83, draws, imgs };
}

// 1. Uniform zoom consistency: if exact zoom z has a failed tile and coarse zoom covers the view,
//    drawPhotoLayer must draw ALL tiles from the single uniform fallback zoom (zero mixed zooms).
{
  const e = makeEnv();
  const a = e.api;
  a.setWH(430, 932, 3);
  a.S().range = 1570;
  a.S().photo = true;
  a.view().lat = 32.5; a.view().lon = -112.0;
  a.resetTiles();
  // Populate all visible z=6 coarse and z=8 exact requests (respecting TILE_LIMIT=24)
  const ts = a.tiles();
  for (let pass = 0; pass < 8; pass++) {
    a.drawPhoto();
    for (const u of Object.keys(ts)) {
      if (ts[u].loading) {
        ts[u].loading = false; ts[u].ok = true;
        const zMatch = u.match(/\/tiles\/eox\/(\d+)\//);
        ts[u].img = { naturalWidth: 256, naturalHeight: 256, __z: Number(zMatch[1]) };
      }
    }
    a.resetInflight();
  }
  const z6Urls = Object.keys(ts).filter(u => u.includes('/tiles/eox/6/'));
  const z8Urls = Object.keys(ts).filter(u => u.includes('/tiles/eox/8/'));
  assert.ok(z6Urls.length > 0 && z8Urls.length > 0, 'expected both z6 coarse and z8 exact requests');
  // Mark ALL z6 tiles ok (tagged with zoom 6), mark half of z8 ok (tagged with zoom 8) and half failed
  for (const u of z6Urls) { ts[u].loading = false; ts[u].ok = true; ts[u].img = { naturalWidth: 256, naturalHeight: 256, __z: 6 }; }
  z8Urls.forEach((u, idx) => {
    ts[u].loading = false;
    if (idx % 2 === 0) { ts[u].ok = true; ts[u].img = { naturalWidth: 256, naturalHeight: 256, __z: 8 }; }
    else { ts[u].ok = false; ts[u].failed = true; ts[u].retryAt = Date.now() + 60000; }
  });
  e.draws.length = 0;
  const cov = a.drawPhoto();
  const drawnZooms = new Set(e.draws.map(d => d.img.__z));
  assert.deepEqual([...drawnZooms], [6], 'when exact zoom is incomplete/failed, whole underlay must render uniformly at fallback zoom 6, got ' + JSON.stringify([...drawnZooms]));
  assert.ok(cov.lower > 0 && cov.ready === 0, 'coverage reflects uniform fallback');
  // Now once ALL z8 tiles succeed, whole underlay must render uniformly at zoom 8
  for (const u of z8Urls) { ts[u].loading = false; ts[u].failed = false; ts[u].ok = true; ts[u].img = { naturalWidth: 256, naturalHeight: 256, __z: 8 }; }
  e.draws.length = 0;
  a.drawPhoto();
  const drawnZoomsExact = new Set(e.draws.map(d => d.img.__z));
  assert.deepEqual([...drawnZoomsExact], [8], 'once exact zoom completes, whole underlay must render uniformly at zoom 8');
}

// 2. Whole-underlay source consistency: switching photoSource to eox-s2cloudless must request
//    every tile with &src=eox-s2cloudless and ignore cached tiles from arcgis-world-imagery.
{
  const e = makeEnv();
  const a = e.api;
  a.setWH(430, 932, 3);
  a.S().range = 1570; a.S().photo = true;
  a.view().lat = 32.5; a.view().lon = -112.0;
  a.resetTiles();
  a.setPhotoSource('eox-s2cloudless');
  a.drawPhoto();
  const eoxUrls = Object.keys(a.tiles()).filter(u => u.includes('/tiles/eox/'));
  assert.ok(eoxUrls.length > 0, 'expected fallback eox requests');
  for (const u of eoxUrls) {
    assert.ok(u.includes('&src=eox-s2cloudless'), 'all underlay URLs must pin fallback source: ' + u);
  }
}

// 3. Sectional layer: uses ?v=sec2, never requests z < 7, never fires parent-tile HTTP requests,
//    and respects hosted-edge budget (<= 6 in-flight on hosted edge).
{
  const e = makeEnv({ hostname: 'airspace-personal.apps.grok.bot' });
  const a = e.api;
  a.setWH(430, 932, 3);
  a.S().range = 2500; a.S().layers = 32; a.S().photo = false;
  a.view().lat = 33.8; a.view().lon = -118.0;
  a.resetTiles();
  a.drawSec();
  const secUrls = Object.keys(a.tiles()).filter(u => u.includes('/tiles/sectional/'));
  assert.ok(secUrls.length > 0 && secUrls.length <= 6, 'hosted sectional caps initial burst at <= 6, got ' + secUrls.length);
  for (const u of secUrls) {
    assert.ok(u.endsWith('?v=sec2'), 'sectional URL must carry ?v=sec2: ' + u);
    const z = Number(u.match(/\/tiles\/sectional\/(\d+)\//)[1]);
    assert.ok(z >= 7, 'sectional must never request z < 7 (got z=' + z + '): ' + u);
  }
}

console.log('PASS fc83-basemap-consistency-regression');
