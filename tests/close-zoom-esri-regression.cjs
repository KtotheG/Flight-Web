'use strict';
/* FC-71: closer zoom to 0.05 NM, native Esri z19 photo tiles, 2x photo DPR cap,
 * TILE_LIMIT 24, center-outward photo tile requests, lower-detail pill only after exact tiles stop loading. */
const assert = require('node:assert/strict'), fs = require('node:fs'), vm = require('node:vm'), path = require('node:path');
const src = fs.readFileSync(process.argv[2] || path.join(__dirname, '../web/app.js'), 'utf8');
const boot = src.indexOf('/* ---------------------------------------------------------------- boot */'); assert.ok(boot >= 0);

function makeEnv(opts) {
  opts = opts || {};
  const W = opts.w || 390, H = opts.h || 844, dpr = opts.dpr || 3;
  const elements = new Map(), draws = [], images = [];
  const context = { save() {}, restore() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, closePath() {}, arc() {},
    fill() {}, clip() {}, rect() {}, setTransform() {}, translate() {}, scale() {}, rotate() {}, measureText: s => ({ width: String(s).length * 7 }),
    setLineDash() {}, drawImage(...args) { draws.push(args); }, fillText(s) { draws.push(['fillText', String(s)]); }, strokeText() {} };
  function node(id) {
    if (elements.has(id)) return elements.get(id);
    const classes = new Set(['hidden']), events = new Map();
    const el = { textContent: '', innerHTML: '', events, offsetHeight: 20, style: { setProperty() {} }, addEventListener(k, f) { events.set(k, f); },
      classList: { toggle(k, on) { if (on) classes.add(k); else classes.delete(k); }, contains: k => classes.has(k), add: k => classes.add(k), remove: k => classes.delete(k) },
      getContext: () => context, querySelectorAll: () => [], setAttribute() {}, getAttribute() { return 0; }, appendChild() {}, focus() {}, blur() {}, setPointerCapture() {} };
    elements.set(id, el); return el;
  }
  const doc = { getElementById: node, body: node('body'), querySelectorAll: () => [], addEventListener() {}, createElement: () => node('created'), visibilityState: 'visible' };
  const win = { document: doc, innerWidth: W, innerHeight: H, devicePixelRatio: dpr, addEventListener() {}, FLIGHT_WEB_CONFIG: {} };
  class Img { constructor() { images.push(this); this.naturalWidth = 0; this.naturalHeight = 0; } }
  const fixture = [
    "window.fc71={",
    "  range(r){S.range=r;}, getRange(){return S.range;}, label(){return fmtRange(S.range);}, valid:validRange,",
    "  setView(lat,lon){view.lat=lat;view.lon=lon;}, photo(){S.photo=true;},",
    "  paint(){drawBasemap();return photoViewport;}, rings(){drawRings();},",
    "  pill(){updateCoverageReadout();return $('map-coverage').textContent;},",
    "  chrome(){updateRangeReadouts();return [$('btn-range').textContent,$('btm-range').textContent];},",
    "  tiles(){return tiles;}, inflight(){return tileInFlight;}, setInflight(n){tileInFlight=n;}, limit(){return TILE_LIMIT;}, dpr(){return DPR;}, size(){return [W,H];},",
    "  scale, mercX, mercY,",
    "  cache(z,x,y){var url=eoxTileUrl(z,x,y);tiles[url]={img:{url,naturalWidth:256,naturalHeight:256},ok:true,usedAt:1};},",
    "  failAllPending(){for(var u in tiles){var t=tiles[u];if(!t.ok){t.loading=false;t.failed=true;t.tries=5;t.retryAt=Infinity;t.img=null;}}},",
    "  resetTiles(){tiles={};tileInFlight=0;},",
    "}; layout(); view.lat=32.13; view.lon=-110.94; })();"].join('\n');
  const timers = [];
  vm.runInNewContext(src.slice(0, boot) + fixture, { window: win, document: doc, navigator: { onLine: true }, console, Math, URLSearchParams,
    Image: Img, localStorage: { getItem: () => null, setItem() {} }, setTimeout: (f, d) => { timers.push(f); return timers.length; }, clearTimeout() {}, setInterval() {},
    fetch() { return new Promise(() => {}); } });
  return { t: win.fc71, draws, images, node, W, H };
}
function touch(e, ev, id, x, y) { const cb = e.node('radar').events.get(ev); assert.ok(cb, ev); cb({ pointerType: 'touch', pointerId: id, clientX: x, clientY: y, preventDefault() {} }); }
const photoRe = /^\/tiles\/eox\/(\d+)\/(\d+)\/(\d+)\.jpg\?v=esri1$/;
function requested(e) { return e.images.filter(i => i.src && photoRe.test(i.src)).map(i => { const m = photoRe.exec(i.src); return { z: +m[1], y: +m[2], x: +m[3], url: i.src }; }); }

// 1. Closer zoom floor: 0.05 NM, clamped, formatted, ring labels distinct.
{
  const e = makeEnv({}), t = e.t;
  assert.match(src, /var MIN_MAP_RANGE = 0\.5\b/);
  assert.equal(t.valid(0.5), 0.5);
  assert.equal(t.valid(0.2), 0.5, 'below 0.05 NM clamps to 0.05 NM');
  assert.equal(t.valid(0.1), 0.5);
  assert.equal(t.valid(2.5), 2.5, 'old 0.25 NM floor is now reachable');
  assert.equal(t.valid(5000), 2500);
  t.range(10);
  touch(e, 'pointerdown', 1, 195 - 45, 420); touch(e, 'pointerdown', 2, 195 + 45, 420);
  touch(e, 'pointermove', 1, 195 - 1000, 420); touch(e, 'pointermove', 2, 195 + 1000, 420);
  assert.equal(t.getRange(), 0.5, 'pinch zoom-in reaches 0.05 NM');
  assert.equal(t.label(), '0.05');
  assert.deepEqual(Array.from(t.chrome()), ['0.05 NM ☰', 'RANGE 0.05 NM']);
  touch(e, 'pointerup', 1, 195 - 1000, 420); touch(e, 'pointerup', 2, 195 + 1000, 420);
  for (const r of [0.5, 0.75, 1, 1.5, 2.5]) {
    t.range(r); e.draws.length = 0; t.rings();
    const labels = e.draws.filter(d => d[0] === 'fillText').map(d => d[1]).filter(s => /^[\d.]+$/.test(s));
    assert.equal(labels.length, 3, 'three ring labels at range ' + r);
    assert.ok(labels.every(s => s !== '0.0' && s !== '0' && +s > 0), 'no 0.0 ring label at range ' + r + ': ' + labels);
    assert.equal(new Set(labels).size, 3, 'ring labels distinct at range ' + r + ': ' + labels);
    if (r === 0.5) assert.deepEqual(labels, ['0.02', '0.03', '0.05']);
  }
  console.log('PASS closer zoom: pinch reaches 0.05 NM floor, readouts show 0.05 NM, ring labels 0.02/0.03/0.05 distinct');
}

// 2. Photo max zoom 19 and 2x photo DPR cap.
function visiblePhotoTiles(t, z) {
  const [w, h] = t.size(), sc = t.scale(), n = 2 ** z, size = sc / n;
  const cx = t.mercX(-110.94) * n, cy = t.mercY(32.13) * n;
  return (Math.floor(cx + w / (2 * size)) - Math.floor(cx - w / (2 * size)) + 1) *
         (Math.floor(cy + h / (2 * size)) - Math.floor(cy - h / (2 * size)) + 1);
}
function photoZoom(t, dpr) { return Math.min(19, Math.ceil(Math.log(t.scale() * dpr / 256) / Math.LN2 - 0.02)); }
{
  assert.match(src, /var TILE_LIMIT = 24\b/);
  assert.match(src, /var photoDpr = Math\.min\(DPR, 2\);/);
  const e3 = makeEnv({ dpr: 3 }), t3 = e3.t;
  assert.equal(t3.dpr(), 3);
  t3.photo();
  // Close zoom: native z19 allowed.
  t3.range(0.5); t3.resetTiles(); e3.images.length = 0; t3.paint();
  let req = requested(e3);
  assert.ok(req.length > 0);
  assert.equal(Math.max(...req.map(r => r.z)), 19, 'close zoom requests native z19 photo tiles');
  // Ranges where a 3x screen would otherwise pick one zoom deeper than 2x.
  let checked = 0;
  for (const range of [5, 8, 10, 20]) { // 0.5, 0.8, 1.0, 2.0 NM
    t3.range(range); t3.resetTiles(); e3.images.length = 0; t3.paint();
    req = requested(e3);
    const z2 = photoZoom(t3, 2), z3 = photoZoom(t3, 3);
    assert.ok(z3 > z2, 'fixture: 3x DPR would pick a deeper zoom at range ' + range);
    const zs = new Set(req.map(r => r.z));
    assert.ok(zs.has(z2), 'photo exact zoom uses the 2x DPR cap at range ' + range + ': ' + [...zs] + ' expected ' + z2);
    assert.ok(!zs.has(z3), 'photo does not request the 3x DPR zoom at range ' + range);
    const capped = visiblePhotoTiles(t3, z2), uncapped = visiblePhotoTiles(t3, z3);
    assert.ok(uncapped >= capped * 2.5, 'uncapped 3x view needs far more tiles: ' + uncapped + ' vs ' + capped);
    assert.ok(capped <= 70, 'capped view stays modest: ' + capped);
    checked++;
  }
  assert.equal(checked, 4);
  // 1x and 2x devices keep their previous photo zoom.
  for (const dpr of [1, 2]) {
    const e = makeEnv({ dpr }), t = e.t;
    t.photo();
    for (const range of [5, 12.9, 50]) {
      t.range(range); t.resetTiles(); e.images.length = 0; t.paint();
      assert.ok(new Set(requested(e).map(r => r.z)).has(photoZoom(t, dpr)), 'DPR ' + dpr + ' keeps zoom ' + photoZoom(t, dpr));
    }
  }
  t3.range(8);
  console.log('PASS photo zoom: native z19 at close zoom, 2x DPR cap on 3x screens (0.8 NM: ' + visiblePhotoTiles(t3, photoZoom(t3, 3)) +
    ' -> ' + visiblePhotoTiles(t3, photoZoom(t3, 2)) + ' visible tiles), 1x/2x unchanged');
}

// 3. Center-outward request order and TILE_LIMIT 24.
{
  const e = makeEnv({ dpr: 3 }), t = e.t;
  assert.equal(t.limit(), 24);
  t.photo(); t.range(12.9); t.resetTiles(); e.images.length = 0; t.paint();
  const req = requested(e);
  assert.equal(req.length, 24, 'first paint starts exactly TILE_LIMIT requests');
  const z = photoZoom(t, 2);
  const exact = req.filter(r => r.z === z);
  assert.ok(visiblePhotoTiles(t, z) > 24, 'more visible exact tiles than the in-flight limit');
  assert.ok(exact.length >= 12, 'exact tiles requested in the first wave: ' + exact.length);
  const n = 2 ** z, cx = t.mercX(-110.94) * n, cy = t.mercY(32.13) * n;
  // Distance of each request from the view centre, in exact-zoom tile units (coarse parents map to their centre).
  const dist = r => { const f = 2 ** (z - r.z); const x = (r.x + 0.5) * f, y = (r.y + 0.5) * f; return (x - cx) ** 2 + (y - cy) ** 2; };
  const firstExact = exact[0];
  assert.ok(Math.abs(firstExact.x + 0.5 - cx) <= 1 && Math.abs(firstExact.y + 0.5 - cy) <= 1, 'first exact request touches the map centre');
  // Every requested exact tile is closer to the centre than any exact tile not requested in this wave.
  const requestedKeys = new Set(exact.map(r => r.x + '/' + r.y));
  const size = t.scale() / n;
  const [w, h] = t.size();
  const x0 = Math.floor(cx - w / (2 * size)), x1 = Math.floor(cx + w / (2 * size));
  const y0 = Math.floor(cy - h / (2 * size)), y1 = Math.floor(cy + h / (2 * size));
  let maxRequested = 0, minMissing = Infinity, topRequested = 0, bottomMissing = false;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const d = (x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2;
    if (requestedKeys.has(x + '/' + y)) { maxRequested = Math.max(maxRequested, d); if (y === y0) topRequested++; }
    else { minMissing = Math.min(minMissing, d); if (y === y1) bottomMissing = true; }
  }
  assert.ok(maxRequested <= minMissing + 1e-9, 'requested exact tiles are the ones nearest the centre');
  const ds = req.map(dist);
  void ds; void topRequested; void bottomMissing;
  // Not top-to-bottom: the old order requested the whole top row before the centre.
  assert.ok(exact.some(r => r.y > y0), 'requests reach below the top row in the first wave');
  console.log('PASS photo requests: center-outward order (' + exact.length + ' exact tiles nearest centre in first wave of 24), TILE_LIMIT 24');
}

// 4. Lower-detail pill suppressed while exact tiles load, shown once they fail.
function settleAll(e, ok) {
  for (const img of e.images) {
    if (ok && img.onload) { img.naturalWidth = 256; img.naturalHeight = 256; img.onload(); }
    else if (!ok && img.onerror) img.onerror();
  }
}
{
  const e = makeEnv({ dpr: 2, w: 812, h: 368 }), t = e.t;
  t.photo(); t.range(1000);
  const z = photoZoom(t, 2), pz = z - 3;
  for (let x = 0; x < 2 ** pz; x++) for (let y = 0; y < 2 ** pz; y++) t.cache(pz, x, y);
  const loading = t.paint();
  assert.ok(loading.lower > 0, 'ancestor fallback drawn');
  assert.equal(loading.lowerLoading, true);
  assert.doesNotMatch(t.pill(), /lower detail/, 'no lower-detail pill while exact tiles are downloading');
  // Exact tiles keep failing (all sources down): once nothing is in flight or queued, the fallback is real.
  let failed;
  for (let wave = 0; wave < 12; wave++) {
    settleAll(e, false); t.failAllPending();
    assert.equal(t.inflight(), 0);
    failed = t.paint();
    if (!failed.lowerLoading) break;
  }
  assert.ok(failed.lower > 0);
  assert.equal(failed.lowerLoading, false);
  assert.match(t.pill(), /Satellite: lower detail/, 'lower-detail pill shown when exact tiles failed');
  console.log('PASS lower-detail pill: hidden while exact tiles load, shown after exact tiles fail');
}

// 5. Exact tiles queued behind a saturated in-flight limit still count as loading.
{
  const e = makeEnv({ dpr: 2, w: 812, h: 368 }), t = e.t;
  t.photo(); t.range(1000);
  const z = photoZoom(t, 2), pz = z - 3;
  for (let x = 0; x < 2 ** pz; x++) for (let y = 0; y < 2 ** pz; y++) t.cache(pz, x, y);
  // Wave 1: the centre tiles are requested, then fail permanently.
  t.paint(); settleAll(e, false); t.failAllPending();
  assert.equal(t.inflight(), 0);
  // Other layers occupy every download slot, so the remaining exact tiles cannot start.
  t.setInflight(24);
  const queued = t.paint();
  assert.ok(queued.lower > 0);
  assert.equal(queued.lowerLoading, true, 'exact tiles waiting for a download slot count as loading');
  assert.doesNotMatch(t.pill(), /lower detail/);
  t.setInflight(0);
  const stopped = t.paint();
  assert.equal(stopped.lowerLoading, true, 'with free slots the unrequested exact tiles start loading now');
  settleAll(e, false); t.failAllPending();
  let last;
  for (let wave = 0; wave < 12; wave++) { last = t.paint(); if (!last.lowerLoading) break; settleAll(e, false); t.failAllPending(); }
  assert.equal(last.lowerLoading, false);
  assert.match(t.pill(), /Satellite: lower detail/);
  console.log('PASS queued exact tiles behind the in-flight limit keep the lower-detail pill hidden');
}
