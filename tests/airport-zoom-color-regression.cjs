/* Airports: markers stay drawn at tight zoom / after zoom invalidation, and airport color is adjustable + persisted. */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname, '../web/app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../web/index.html'), 'utf8');
const boot = src.indexOf('/* ---------------------------------------------------------------- boot */');
assert.ok(boot > 0);
assert.match(html, /id="ring-options"[\s\S]*AIRPORT COLOR[\s\S]*id="airport-options"/, 'airport color control sits with ring color');

function makeEnv(saved) {
  const nodes = new Map(), requests = [], draws = [], allButtons = [], store = { v: saved };
  const ctx = new Proxy({}, { get(t, k) {
    if (k in t) return t[k];
    return (...a) => { draws.push({ op: k, args: a, fill: t.fillStyle, stroke: t.strokeStyle }); };
  }, set(t, k, v) { t[k] = v; return true; } });
  function node(id) {
    if (!nodes.has(id)) {
      const classes = new Set(['hidden']);
      nodes.set(id, { id, textContent: '', innerHTML: '', style: { setProperty() {} }, children: [], attrs: {}, events: new Map(),
        classList: { toggle(k, on) { if (on === undefined) { classes.has(k) ? classes.delete(k) : classes.add(k); } else if (on) classes.add(k); else classes.delete(k); }, contains: k => classes.has(k), add: k => classes.add(k), remove: k => classes.delete(k) },
        addEventListener(k, f) { this.events.set(k, f); }, querySelectorAll: () => [], getContext: () => ctx,
        getAttribute(k) { return this.attrs[k] ?? '0'; }, setAttribute(k, v) { this.attrs[k] = String(v); },
        appendChild(c) { this.children.push(c); allButtons.push(c); }, focus() {}, blur() {}, setPointerCapture() {},
        click() { const f = this.events.get('click'); if (f) f({}); } });
    }
    return nodes.get(id);
  }
  const doc = { getElementById: node, body: node('body'), querySelectorAll: sel => {
      const m = /^\[data-([a-z]+)\]$/.exec(sel); if (!m) return [];
      return allButtons.filter(b => b.attrs['data-' + m[1]] !== undefined);
    }, querySelector: () => null, createElement: () => node('c' + Math.random()), addEventListener() {}, visibilityState: 'visible' };
  const win = { document: doc, addEventListener() {}, FLIGHT_WEB_CONFIG: {}, innerWidth: 390, innerHeight: 844 };
  vm.runInNewContext(src.slice(0, boot) + '\n' + [
    'window.__ap = {',
    '  setRange(r){S.range=r;}, layers(v){S.layers=v;},',
    '  setMetars(rows){metars=rows;metarFailed=false;metarSourceArea=null;},',
    '  metars(){return metars;}, invalidate: invalidateGestureRequests, fetchMetars: fetchMetars,',
    '  draw(){drawWx();}, fade(v){sectionalFade=v;}, build: buildLegend,',
    '  airport(){return S.airport;}, ring(){return S.ring;}, ringRgb(){return S.ringRgb;}',
    ', pick(h,s,v){$("pick-h").value=h;$("pick-s").value=s;$("pick-v").value=v;$("pick-apply").click();},',
    '};',
    'view.lat = 32.1315; view.lon = -110.9564; layout();',
    '})();'
  ].join('\n'), {
    window: win, document: doc, navigator: { onLine: true }, console, Math, URLSearchParams, Image: class {},
    localStorage: { getItem: () => store.v, setItem(k, v) { store.v = v; } },
    setTimeout, clearTimeout, setInterval() {}, requestAnimationFrame() {},
    fetch(url) { requests.push(String(url)); return new Promise(() => {}); },
  });
  return { t: win.__ap, requests, draws, store, buttons: allButtons };
}

const labels = d => d.filter(x => x.op === 'fillText').map(x => x.args[0]);
const KTUS = () => [{ icaoId: 'KTUS', lat: 32.1315, lon: -110.9564, fltCat: 'VFR', sourceAt: Date.now() }];

(async () => {
  const e = makeEnv(null);
  const t = e.t;
  t.layers(16);
  for (const range of [20, 10, 5, 2.5]) { // 2.0, 1.0, 0.5, 0.25 NM
    t.setRange(range);
    t.setMetars(KTUS());
    e.draws.length = 0; t.draw();
    assert.ok(labels(e.draws).includes('KTUS'), 'KTUS drawn at range ' + range / 10 + ' NM');
  }
  t.invalidate();
  assert.ok(t.metars() && t.metars().length === 1, 'stations kept through zoom/pan invalidation');
  e.draws.length = 0; t.draw();
  assert.ok(labels(e.draws).includes('KTUS'), 'KTUS still drawn right after zoom gesture invalidation');

  t.setRange(10); // 1 NM, portrait 390x844
  e.requests.length = 0; t.fetchMetars();
  const req = e.requests.find(u => u.includes('/api/metar?bbox='));
  assert.ok(req, 'metar bbox requested');
  const [s, w, n, ee] = req.split('bbox=')[1].split(',').map(Number);
  assert.ok(n - 32.1315 >= 2.6 / 60, 'bbox covers portrait top of viewport: ' + (n - 32.1315));
  assert.ok(32.1315 - s >= 2.6 / 60, 'bbox covers portrait bottom of viewport');
  assert.ok(ee > w);

  // Sectional fade at high zoom: airport markers still drawn when Sectional is on
  t.layers(32); t.fade(0);
  t.setMetars(KTUS());
  e.draws.length = 0; t.draw();
  assert.ok(labels(e.draws).includes('KTUS'), 'airport markers drawn when Sectional faded out at high zoom');
  t.fade(1); e.draws.length = 0; t.draw();
  assert.ok(!labels(e.draws).includes('KTUS'), 'no duplicate markers while the Sectional chart itself is shown');
  t.layers(0); e.draws.length = 0; t.draw();
  assert.ok(!labels(e.draws).includes('KTUS'), 'nothing drawn when neither Airports nor Sectional is on');

  // Fix 2: adjustable airport color
  t.layers(16); t.fade(1);
  t.setMetars(KTUS());
  e.draws.length = 0; t.draw();
  assert.equal(e.draws.find(x => x.op === 'fillText' && x.args[0] === 'KTUS').fill, '#22c55e', 'default Category keeps flight-category color');
  t.build();
  const sw = e.buttons.filter(b => b.attrs['data-airport'] !== undefined);
  assert.deepEqual(sw.map(b => b.textContent), ['Category', 'Cyan', 'White', 'Green', 'Amber', 'Yellow', 'Magenta']);
  sw.find(b => b.textContent === 'Magenta').click();
  assert.equal(t.airport(), 6, 'Magenta selected');
  assert.equal(JSON.parse(e.store.v).airport, 6, 'airport color persisted');
  e.draws.length = 0; t.draw();
  assert.equal(e.draws.find(x => x.op === 'fillText' && x.args[0] === 'KTUS').fill, '#ff5cf0', 'label uses selected airport color');
  assert.ok(e.draws.some(x => x.op === 'stroke' && x.stroke === '#ff5cf0'), 'marker ring uses selected airport color');
  sw.find(b => b.textContent === 'White').click();
  e.draws.length = 0; t.draw();
  assert.equal(e.draws.find(x => x.op === 'fillText' && x.args[0] === 'KTUS').fill, '#ffffff', 'cycle to White applies');
  assert.equal(makeEnv(JSON.stringify({ airport: 6 })).t.airport(), 6, 'saved airport color restored');
  assert.equal(makeEnv(JSON.stringify({ airport: 99 })).t.airport(), 0, 'invalid saved value falls back to default');

  // Fix 3: airport color swatches and ring color controls are independent
  t.build();
  const apSw = e.buttons.filter(b => b.attrs['data-airport'] !== undefined).slice(-7);
  const ringSw = e.buttons.filter(b => b.attrs['data-ring'] !== undefined).slice(-4);
  assert.equal(ringSw.length, 4, 'four ring swatches');
  assert.equal(apSw.length, 7, 'seven airport swatches');
  const ringBefore = [t.ring(), t.ringRgb()];
  apSw.find(b => b.textContent === 'Cyan').click();
  assert.equal(t.airport(), 1, 'airport Cyan selected');
  assert.deepEqual([t.ring(), t.ringRgb()], ringBefore, 'clicking an airport swatch does not change ring/plane color');
  apSw.find(b => b.textContent === 'Magenta').click();
  assert.equal(t.airport(), 6, 'airport Magenta selected');
  assert.deepEqual([t.ring(), t.ringRgb()], ringBefore, 'clicking airport Magenta does not change ring/plane color');
  assert.equal(JSON.parse(e.store.v).ring, ringBefore[0], 'stored ring index unchanged by airport swatch');
  assert.equal(JSON.parse(e.store.v).ringRgb, ringBefore[1], 'stored custom ring color unchanged by airport swatch');
  assert.equal(JSON.parse(e.store.v).airport, 6, 'airport color persisted');
  ringSw.find(b => b.textContent === 'Amber').click();
  assert.equal(t.ring(), 3, 'ring Amber selected');
  assert.equal(t.airport(), 6, 'clicking a ring swatch does not change airport color');
  t.pick(300, 100, 100);
  assert.equal(t.ringRgb(), '#ff00ff', 'custom picker sets ring color');
  assert.equal(t.airport(), 6, 'custom ring picker does not change airport color');
  assert.equal(JSON.parse(e.store.v).airport, 6, 'stored airport color unchanged by ring controls');
  ringSw.find(b => b.textContent === 'White').click();
  apSw.find(b => b.textContent === 'Magenta').click();
  t.layers(16); t.fade(1); t.setMetars(KTUS());
  e.draws.length = 0; t.draw();
  assert.equal(e.draws.find(x => x.op === 'fillText' && x.args[0] === 'KTUS').fill, '#ff5cf0', 'after ring changes, airport label still uses airport color');
  assert.ok(e.draws.some(x => x.op === 'stroke' && x.stroke === '#ff5cf0'), 'after ring changes, airport marker still uses airport color');
  apSw.find(b => b.textContent === 'Category').click();
  assert.equal(t.airport(), 0, 'Category restores flight-category colors');
  e.draws.length = 0; t.draw();
  assert.equal(e.draws.find(x => x.op === 'fillText' && x.args[0] === 'KTUS').fill, '#22c55e', 'Category label uses flight-category color');
  // The custom (ring) color picker must sit under RANGE RING COLOR, above the AIRPORT COLOR heading,
  // so it is not mistaken for an airport color control.
  const iRingH = html.indexOf('<h3>RANGE RING COLOR</h3>'), iRing = html.indexOf('id="ring-options"');
  const iPick = html.indexOf('id="pick-apply"'), iAirportH = html.indexOf('<h3>AIRPORT COLOR</h3>');
  const iAirport = html.indexOf('id="airport-options"'), iRange = html.indexOf('<h3>RANGE</h3>', iAirport);
  assert.ok(iRingH > 0 && iRingH < iRing && iRing < iPick && iPick < iAirportH && iAirportH < iAirport && iAirport < iRange,
    'order must be RANGE RING COLOR, ring swatches, custom ring picker, AIRPORT COLOR, airport swatches, RANGE');
  assert.equal(html.split('id="pick-apply"').length, 2, 'exactly one custom picker');
  assert.match(html, /id="pick-apply"[^>]*>Use custom ring color</, 'custom picker button says it sets the ring color');
  console.log('PASS airports: drawn at 0.25-2 NM, kept across zoom invalidation, viewport bbox, Sectional fade fallback, color select/persist/apply, airport/ring controls independent, ring picker grouped with ring color');
})().catch(err => { console.error(err); process.exit(1); });
