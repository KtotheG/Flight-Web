'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const src = fs.readFileSync(path.join(__dirname, '../web/app.js'), 'utf8');
const boot = src.indexOf('/* ---------------------------------------------------------------- boot */');
assert.ok(boot >= 0);

function makeEnv(opts = {}) {
  const W = opts.W || 430, H = opts.H || 932, dpr = opts.dpr || 3;
  const elements = new Map();
  const draws = [];
  const fetches = [];
  const ctxState = { imageSmoothingEnabled: false, imageSmoothingQuality: 'low' };
  const context = {
    get imageSmoothingEnabled() { return ctxState.imageSmoothingEnabled; },
    set imageSmoothingEnabled(v) { ctxState.imageSmoothingEnabled = v; },
    get imageSmoothingQuality() { return ctxState.imageSmoothingQuality; },
    set imageSmoothingQuality(v) { ctxState.imageSmoothingQuality = v; },
    save() {}, restore() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
    stroke() {}, closePath() {}, arc() {}, fill() {}, clip() {}, rect() {},
    setTransform() {}, translate() {}, scale() {}, rotate() {},
    measureText: s => ({ width: String(s).length * 7 }),
    setLineDash() {}, fillText() {}, strokeText() {},
    drawImage(img, ...args) {
      draws.push({ img, args, smoothing: ctxState.imageSmoothingEnabled, quality: ctxState.imageSmoothingQuality });
    },
  };
  function node(id) {
    if (elements.has(id)) return elements.get(id);
    const classes = new Set(['hidden']);
    const el = {
      textContent: '', innerHTML: '', offsetHeight: 20, style: { setProperty() {} },
      addEventListener() {},
      classList: {
        toggle(k, on) { if (on) classes.add(k); else classes.delete(k); },
        contains: k => classes.has(k), add: k => classes.add(k), remove: k => classes.delete(k),
      },
      getContext: () => context, querySelectorAll: () => [],
      setAttribute() {}, getAttribute() { return 0; }, appendChild() {},
    };
    elements.set(id, el);
    return el;
  }
  const doc = {
    getElementById: node, body: node('body'), querySelectorAll: () => [],
    addEventListener() {}, createElement: () => node('created'), visibilityState: 'visible',
  };
  const win = {
    document: doc, innerWidth: W, innerHeight: H, devicePixelRatio: dpr,
    addEventListener() {}, FLIGHT_WEB_CONFIG: {},
  };
  class Img { constructor() { this.naturalWidth = 0; this.naturalHeight = 0; } }
  const fixture = [
    'window.__fc84 = {',
    '  S: () => S, view: () => view, tiles: () => tiles,',
    '  resetTiles() { tiles = {}; tileInFlight = 0; photoTileInFlight = 0; secTileInFlight = 0; },',
    '  settle() {',
    '    for (const u in tiles) {',
    '      if (tiles[u].loading) {',
    '        tiles[u].loading = false; tiles[u].ok = true;',
    '        const m = u.match(/\\/(sectional|eox)\\/(\\d+)\\//);',
    '        tiles[u].img = { naturalWidth: 256, naturalHeight: 256, __z: m ? Number(m[2]) : -1, __url: u };',
    '      }',
    '    }',
    '    tileInFlight = 0; photoTileInFlight = 0; secTileInFlight = 0;',
    '  },',
    '  drawBasemap() { return drawBasemap(); },',
    '  drawSectional() { return drawSectional(); },',
    '  setPinch(on) { pinch = on ? { changed: true, initialRange: S.range } : null; },',
    '  seedSecTile(z, y, x) {',
    '    const u = API + "/tiles/sectional/" + z + "/" + y + "/" + x + "?v=sec2";',
    '    tiles[u] = { ok: true, loading: false, failed: false, usedAt: Date.now(), img: { naturalWidth: 256, naturalHeight: 256, __z: z, __url: u } };',
    '    return u;',
    '  },',
    '  setCoverage(c) { lastAircraftCoverage = c; },',
    '  holdEdge(ms) { hostEdgeHoldUntil = ms > 0 ? Date.now() + ms : 0; },',
    '  coverageNotice() { return trafficCoverageNotice(); },',
    '  panAndRescan(lat, lon) {',
    '    freeMap = true; followHex = ""; view.lat = lat; view.lon = lon;',
    '    forcedViewportScan = true; poll();',
    '  },',
    '}; layout(); view.lat = 32.2226; view.lon = -110.9747; })();',
  ].join('\n');

  vm.runInNewContext(src.slice(0, boot) + fixture, {
    window: win, document: doc, navigator: { onLine: true }, console, Math, URLSearchParams,
    location: { hostname: opts.hostname || 'airspace-personal.apps.grok.bot', origin: 'https://airspace-personal.apps.grok.bot' },
    Image: Img, Blob: function Blob() {},
    URL: Object.assign(function URL(u, base) { return new globalThis.URL(u, base); }, { createObjectURL: () => 'blob:x', revokeObjectURL() {} }),
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout: () => 1, clearTimeout() {}, setInterval() {},
    fetch(url) { fetches.push(String(url)); return new Promise(() => {}); },
  });
  return { api: win.__fc84, draws, fetches };
}

for (const vp of [{ W: 430, H: 932, dpr: 3 }, { W: 390, H: 844, dpr: 3 }]) {
  for (const nm of [3, 6.15, 12, 20]) {
    const e = makeEnv({ ...vp, hostname: 'airspace-personal.apps.grok.bot' });
    const a = e.api;
    a.S().range = Math.round(nm * 10);
    a.S().layers = 32;
    a.S().photo = false;
    a.resetTiles();
    for (let step = 0; step < 25; step++) {
      a.drawBasemap();
      a.drawSectional();
      a.settle();
    }
    const urls = Object.keys(a.tiles());
    const secUrls = urls.filter(u => u.includes('/tiles/sectional/'));
    const eoxUrls = urls.filter(u => u.includes('/tiles/eox/'));
    const total = secUrls.length + eoxUrls.length;
    const tag = vp.W + 'x' + vp.H + ' @ ' + nm + ' NM';
    assert.ok(total <= 60, tag + ' combined tiles (' + secUrls.length + ' sec + ' + eoxUrls.length + ' eox = ' + total + ') must stay <= 60');

    if (nm >= 6) {
      e.draws.length = 0;
      a.drawSectional();
      assert.ok(e.draws.length > 0, tag + ' must draw sectional tiles');
      const drawnZs = new Set(e.draws.map(d => d.img.__z));
      assert.equal(drawnZs.size, 1, tag + ' must draw at one single zoom, got ' + [...drawnZs]);
      const z = [...drawnZs][0];
      assert.ok(z <= 12, 'sectional zoom must be <= 12, got ' + z);
      if (nm === 6.15) assert.equal(z, 12, tag + ' must render at native max z12, got z=' + z);
      for (const d of e.draws) {
        assert.equal(d.smoothing, true, 'sectional overzoom must keep imageSmoothingEnabled=true');
        assert.equal(d.quality, 'high', 'sectional overzoom must keep imageSmoothingQuality=high');
      }
    }
  }
}

{
  const e = makeEnv({ W: 430, H: 932, dpr: 3, hostname: 'airspace-personal.apps.grok.bot' });
  const a = e.api;
  a.S().range = 62; a.S().layers = 32; a.S().photo = false;
  a.resetTiles();
  for (let i = 0; i < 20; i++) { a.drawSectional(); a.settle(); }
  const z12Urls = Object.keys(a.tiles()).filter(u => u.includes('/tiles/sectional/12/'));
  assert.ok(z12Urls.length > 6, 'expected > 6 z12 sectional tiles at 6.2 NM, got ' + z12Urls.length);

  a.resetTiles();
  for (const u of z12Urls) {
    const m = u.match(/\/tiles\/sectional\/12\/(\d+)\/(\d+)/);
    a.seedSecTile(10, Math.floor(Number(m[1]) / 4), Math.floor(Number(m[2]) / 4));
  }
  for (let i = 0; i < Math.floor(z12Urls.length / 2); i++) {
    const m = z12Urls[i].match(/\/tiles\/sectional\/12\/(\d+)\/(\d+)/);
    a.seedSecTile(12, Number(m[1]), Number(m[2]));
  }
  e.draws.length = 0;
  a.drawSectional();
  const partialZs = new Set(e.draws.map(d => d.img.__z));
  assert.deepEqual([...partialZs], [10], 'partial z12 load with uniform z10 parents must render uniformly at z10, got ' + [...partialZs]);

  for (const u of z12Urls) {
    const m = u.match(/\/tiles\/sectional\/12\/(\d+)\/(\d+)/);
    a.seedSecTile(12, Number(m[1]), Number(m[2]));
  }
  e.draws.length = 0;
  a.drawSectional();
  const fullZs = new Set(e.draws.map(d => d.img.__z));
  assert.deepEqual([...fullZs], [12], 'completed z12 load must render uniformly at z12, got ' + [...fullZs]);
}

{
  const e = makeEnv({ W: 430, H: 932, dpr: 3, hostname: 'airspace-personal.apps.grok.bot' });
  const a = e.api;
  a.S().range = 120; a.S().layers = 32; a.S().photo = false;
  a.resetTiles();
  a.setPinch(true);
  a.drawSectional();
  assert.equal(Object.keys(a.tiles()).length, 0, 'pinch preview must not fire intermediate sectional tile requests');
  a.setPinch(false);
}

{
  const e = makeEnv({ W: 430, H: 932, dpr: 3, hostname: 'airspace-personal.apps.grok.bot' });
  const a = e.api;
  a.S().range = 62;
  a.setCoverage({ lat: 32.2226, lon: -110.9747, radius: 19, receivedAt: Date.now() });
  e.fetches.length = 0;
  a.panAndRescan(31.95, -112.02);
  const adsbCalls = e.fetches.filter(u => u.includes('/api/adsb'));
  assert.equal(adsbCalls.length, 1, 'pan at 6.2 NM must trigger an /api/adsb rescan');
  assert.ok(adsbCalls[0].includes('lat=31.9500&lon=-112.0200'), 'rescan must center on panned view: ' + adsbCalls[0]);
  assert.equal(a.coverageNotice(), 'Updating aircraft here…', 'in-flight pan rescan must show Updating');

  const e2 = makeEnv({ W: 430, H: 932, dpr: 3, hostname: 'airspace-personal.apps.grok.bot' });
  const a2 = e2.api;
  a2.S().range = 62;
  a2.setCoverage({ lat: 32.2226, lon: -110.9747, radius: 19, receivedAt: Date.now() });
  a2.holdEdge(15000);
  a2.panAndRescan(31.95, -112.02);
  assert.equal(a2.coverageNotice(), 'Updating aircraft here…', 'edge-held pending pan rescan must show Updating');
}

console.log('PASS fc84-close-range-sectional-regression');
