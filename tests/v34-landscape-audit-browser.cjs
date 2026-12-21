'use strict';
/* v34 strict real-Chromium iPhone landscape & map-coverage audit (Keith's Dec 20 landscape screenshots).
 *  a. iPhone landscape 844x390 and 932x430: top bar / footer / Controls fully inside the viewport,
 *     footer flush with the bottom (no dead black band > 2 px), #app fills the full height,
 *     top-left HUD items (NEW AIRCRAFT toast, FREE MAP chip, notice pill) do not overlap each other or #topbar.
 *  b. Sectional ON in Map: Radar mode, outer Sectional tiles transparent / 404: satellite base-map
 *     tiles are still requested and drawn underneath, so the non-Sectional area is not blank background.
 *  c. ADS-B pill honesty: 186 NM centred on home with live aircraft -> "not scanned" hidden; after a
 *     Free Map pan with rescan -> hidden; only shown when the map centre is genuinely outside the last scan.
 *  d. Label de-clutter: 40+ dense aircraft at 186 NM incl. aircraft near the top bar and footer:
 *     placed callsign pills have zero overlapping pairs and stay strictly between #topbar bottom and #footer top.
 * Run: node tests/v34-landscape-audit-browser.cjs [web dir] */
const { chromium } = require('playwright');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), zlib = require('node:zlib');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../web'));
const passes = [];
const HOME = { lat: 32.12, lon: -110.94 };

function crc32(buf) { let c, crc = 0xffffffff; for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; } return (crc ^ 0xffffffff) >>> 0; }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); }
function png(rgba) { // 256x256 solid colour
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(256, 0); ihdr.writeUInt32BE(256, 4); ihdr[8] = 8; ihdr[9] = 6;
  const row = Buffer.alloc(1 + 256 * 4); for (let x = 0; x < 256; x++) { row[1 + x * 4] = rgba[0]; row[2 + x * 4] = rgba[1]; row[3 + x * 4] = rgba[2]; row[4 + x * 4] = rgba[3]; }
  const raw = Buffer.concat(Array.from({ length: 256 }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const TRANSPARENT = png([0, 0, 0, 0]);
const SATELLITE = png([150, 140, 110, 255]); // clearly non-background base map colour
const CHART = png([225, 215, 170, 255]);

function tileY(lat, z) { return Math.floor((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) / 2 * 2 ** z); }

async function open(browser, viewport, settings, opts = {}) {
  const origin = 'https://v34.test';
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const page = await context.newPage(), errors = [], reqs = { eox: [], sectional: [], adsb: [] };
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(s => localStorage.setItem('flight-web-settings-v1', JSON.stringify(s)), settings);
  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    if (u.pathname === '/api/adsb') {
      const q = { lat: +u.searchParams.get('lat'), lon: +u.searchParams.get('lon'), dist: +u.searchParams.get('dist') };
      reqs.adsb.push(q);
      const ac = typeof opts.aircraft === 'function' ? opts.aircraft(q) : (opts.aircraft || []);
      return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac } });
    }
    if (u.pathname.startsWith('/tiles/eox/')) { reqs.eox.push(u.pathname); return r.fulfill({ contentType: 'image/png', body: SATELLITE }); }
    if (u.pathname.startsWith('/tiles/sectional/')) {
      reqs.sectional.push(u.pathname);
      const [, , , z, y] = u.pathname.split('/');
      // Outer/border tiles south of the home latitude band: transparent PNG or 404 (outside FAA coverage).
      if (+y > tileY(HOME.lat, +z) + (opts.sectionalSouthRows ?? 0)) {
        return opts.sectional404 ? r.fulfill({ status: 404, body: '' }) : r.fulfill({ contentType: 'image/png', body: TRANSPARENT });
      }
      return r.fulfill({ contentType: 'image/png', body: CHART });
    }
    if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
    const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
    return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
  });
  await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  return { context, page, errors, reqs };
}

const geom = page => page.evaluate(() => {
  const rect = id => { const b = document.getElementById(id).getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height }; };
  const vis = id => { const e = document.getElementById(id); return !!e && !e.classList.contains('hidden') && e.getBoundingClientRect().width > 0; };
  const controls = [];
  document.querySelectorAll('#topbar button, #btn-controls, #bottom span').forEach(e => {
    const b = e.getBoundingClientRect();
    if (b.width > 0 && b.height > 0) controls.push({ id: e.id || e.textContent.trim(), l: b.left, t: b.top, r: b.right, b: b.bottom, clipped: e.scrollWidth > e.clientWidth + 1 });
  });
  const hits = [];
  document.querySelectorAll('#topbar button, #btn-controls, #bottom button').forEach(e => {
    const b = e.getBoundingClientRect();
    if (b.width > 0 && b.height > 0) { const el = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); hits.push({ id: e.id || e.textContent.trim(), ok: !!el && (el === e || e.contains(el)), hit: el ? (el.id || el.tagName) : null }); }
  });
  return { hits, vw: innerWidth, vh: innerHeight, docH: document.documentElement.clientHeight, app: rect('app'), topbar: rect('topbar'), bottom: rect('bottom'), controls,
    hud: ['banner', 'follow-chip', 'map-coverage', 'weather-data-pill'].filter(vis).map(id => ({ id, ...rect(id) })),
    coverage: document.getElementById('map-coverage').classList.contains('hidden') ? '' : document.getElementById('map-coverage').textContent,
    labels: window.FlightWeb.labels(), frame: window.FlightWeb.mapFrame(), count: window.FlightWeb.state().count, view: window.FlightWeb.state().view };
});
function overlap(a, b) { return a.l < b.r - 0.5 && a.r > b.l + 0.5 && a.t < b.b - 0.5 && a.b > b.t + 0.5; }

async function landscapeChecks(browser, viewport) {
  const label = viewport.width + 'x' + viewport.height;
  const planes = Array.from({ length: 12 }, (_, i) => ({ hex: 'abc1' + String(10 + i), flight: 'TST' + (100 + i), lat: HOME.lat + (i % 4) * 0.2 - 0.3, lon: HOME.lon + Math.floor(i / 4) * 0.25 - 0.3, seen: 0, seen_pos: 0, track: 90 }));
  const { context, page, errors } = await open(browser, viewport, { home: HOME, range: 931, photo: false, layers: 32 }, { aircraft: planes });
  try {
    // Free Map pan so the FREE MAP chip and HUD stack are present.
    await page.mouse.move(420, 220); await page.mouse.down(); await page.mouse.move(400, 190, { steps: 6 }); await page.mouse.up();
    await page.waitForTimeout(1500);
    const g = await geom(page);
    assert.ok(g.hud.some(h => h.id === 'follow-chip'), label + ' FREE MAP chip visible after pan: ' + JSON.stringify(g.hud));
    assert.ok(g.app.b >= g.vh - 2 && g.app.t <= 1, label + ' #app fills the full viewport height: ' + JSON.stringify(g.app) + ' vh=' + g.vh);
    assert.ok(g.vh - g.bottom.b <= 2, label + ' footer flush with viewport bottom (dead band ' + (g.vh - g.bottom.b).toFixed(1) + ' px)');
    assert.ok(g.bottom.t > g.topbar.b, label + ' footer below top bar');
    for (const c of g.controls) {
      assert.ok(c.l >= -0.5 && c.r <= g.vw + 0.5 && c.t >= -0.5 && c.b <= g.vh + 0.5, label + ' control clipped by viewport: ' + JSON.stringify(c));
      assert.ok(!c.clipped, label + ' control text clipped: ' + JSON.stringify(c));
    }
    assert.ok(g.controls.some(c => c.id === 'btn-controls'), label + ' Controls button visible');
    for (const h of g.hits) assert.ok(h.ok, label + ' canvas/overlay intercepts button ' + h.id + ' (hit ' + h.hit + ')');
    for (const h of g.hud) {
      assert.ok(h.t >= g.topbar.b - 0.5, label + ' HUD item overlaps top bar: ' + JSON.stringify(h));
      assert.ok(h.b <= g.bottom.t + 0.5 && h.l >= -0.5 && h.r <= g.vw + 0.5, label + ' HUD item outside map: ' + JSON.stringify(h));
    }
    for (let i = 0; i < g.hud.length; i++) for (let j = i + 1; j < g.hud.length; j++)
      assert.ok(!overlap(g.hud[i], g.hud[j]), label + ' HUD items overlap: ' + JSON.stringify([g.hud[i], g.hud[j]]));
    assert.deepEqual(errors, [], label + ' page errors');
    passes.push(label + ' landscape chrome/footer/HUD ok (' + g.controls.length + ' controls, HUD ' + g.hud.map(h => h.id).join('+') + ')');
  } finally { await context.close(); }
}

async function sectionalChecks(browser, sectional404) {
  const vp = { width: 844, height: 390 };
  const { context, page, errors, reqs } = await open(browser, vp, { home: HOME, range: 931, photo: false, layers: 32 },
    { aircraft: [], sectional404, sectionalSouthRows: 0 });
  try {
    // Pan south so the lower part of the view is outside FAA Sectional coverage.
    await page.mouse.move(420, 150); await page.mouse.down(); await page.mouse.move(420, 60, { steps: 8 }); await page.mouse.up();
    await page.waitForTimeout(4000);
    assert.ok(reqs.sectional.length > 0, 'Sectional tiles requested');
    assert.ok(reqs.eox.length > 0, 'satellite base-map tiles requested underneath Sectional even in Map: Radar mode (' + (sectional404 ? '404' : 'transparent') + ' outer Sectional)');
    const px = await page.evaluate(() => {
      const c = document.getElementById('radar'), g = c.getContext('2d'), dpr = c.width / c.getBoundingClientRect().width;
      const bottom = document.getElementById('bottom').getBoundingClientRect().top;
      const out = [];
      for (let y = Math.floor(bottom - 12); y > bottom - 70; y -= 8) for (let x = 60; x < 780; x += 60) {
        const d = g.getImageData(Math.round(x * dpr), Math.round(y * dpr), 1, 1).data; out.push([x, y, d[0], d[1], d[2]]);
      }
      return out;
    });
    // Night lighting darkens the satellite base; compare against the blank radar background (#0b1e24 = 11,30,36).
    const blank = p => Math.abs(p[2] - 11) <= 6 && Math.abs(p[3] - 30) <= 6 && Math.abs(p[4] - 36) <= 6;
    const base = px.filter(p => !blank(p) && p[2] + p[3] + p[4] > 60);
    assert.ok(base.length >= px.length * 0.5, 'non-Sectional area shows the base map underneath, not blank dark background (' + (sectional404 ? '404' : 'transparent') + '): ' + JSON.stringify(px.slice(0, 6)));
    assert.deepEqual(errors, []);
    passes.push('Sectional + ' + (sectional404 ? '404' : 'transparent') + ' outer tiles: ' + reqs.eox.length + ' base tiles drawn underneath (' + base.length + '/' + px.length + ' samples base map)');
  } finally { await context.close(); }
}

async function pillChecks(browser) {
  const vp = { width: 844, height: 390 };
  const planes = q => Array.from({ length: 50 }, (_, i) => ({ hex: 'abd' + String(100 + i), flight: 'LIVE' + i, lat: q.lat + ((i % 10) - 5) * 0.08, lon: q.lon + (Math.floor(i / 10) - 2) * 0.1, seen: 0, seen_pos: 0, track: 45 }));
  const { context, page, errors, reqs } = await open(browser, vp, { home: HOME, range: 1860, photo: true, layers: 32 }, { aircraft: planes });
  try {
    let g = await geom(page);
    assert.ok(g.count >= 40, 'live aircraft on screen at 186 NM: ' + g.count);
    assert.ok(!/not scanned/.test(g.coverage), '186 NM centred on home with live aircraft: pill hidden, got ' + JSON.stringify(g.coverage));
    // Free Map pan south (moderate): rescan centred on the new view, pill stays hidden.
    await page.mouse.move(420, 250); await page.mouse.down(); await page.mouse.move(420, 150, { steps: 8 }); await page.mouse.up();
    await page.waitForTimeout(3500);
    g = await geom(page);
    const last = reqs.adsb[reqs.adsb.length - 1];
    assert.ok(Math.abs(last.lat - g.view.lat) < 0.05 && Math.abs(last.lon - g.view.lon) < 0.05, 'Free Map pan rescans centred on the panned view: ' + JSON.stringify({ last, view: g.view }));
    assert.ok(last.dist >= 200 && last.dist <= 250, 'rescan radius covers the visible map up to the 250 NM cap: ' + last.dist);
    assert.ok(!/not scanned/.test(g.coverage), 'after Free Map pan + rescan: pill hidden, got ' + JSON.stringify(g.coverage));
    // Pan far away (~1000+ NM): centre genuinely outside the last scan. Hold ADS-B responses to observe.
    await page.route('**/api/adsb*', () => {}); // leave pending
    for (let k = 0; k < 6; k++) { await page.mouse.move(420, 330); await page.mouse.down(); await page.mouse.move(420, 20, { steps: 6 }); await page.mouse.up(); await page.waitForTimeout(150); }
    await page.waitForTimeout(800);
    g = await geom(page);
    assert.ok(Math.abs(g.view.lat - HOME.lat) > 12, 'panned far from scanned area: ' + JSON.stringify(g.view));
    assert.match(g.coverage, /not scanned|Updating aircraft here/, 'genuinely outside last scan shows the honest notice: ' + JSON.stringify(g.coverage));
    assert.deepEqual(errors, []);
    passes.push('ADS-B pill hidden at 186 NM and after Free Map pan rescan, shown only when centre is outside the last scan');
  } finally { await context.close(); }
}

async function labelChecks(browser, viewport) {
  const label = viewport.width + 'x' + viewport.height;
  const planes = [];
  for (let i = 0; i < 48; i++) {
    const ring = i % 6, spoke = Math.floor(i / 6);
    planes.push({ hex: 'abe' + String(100 + i), flight: 'DEN' + (1000 + i), lat: HOME.lat + (ring - 2.5) * 0.09 + (spoke % 2) * 0.02,
      lon: HOME.lon + (spoke - 3.5) * 0.11, seen: 0, seen_pos: 0, track: (i * 37) % 360 });
  }
  // aircraft near the top bar and footer edges
  for (let i = 0; i < 8; i++) planes.push({ hex: 'abf' + String(100 + i), flight: 'EDG' + (100 + i), lat: HOME.lat + (i < 4 ? 2.2 : -2.6), lon: HOME.lon + (i % 4) * 0.6 - 0.9, seen: 0, seen_pos: 0, track: 10 });
  const { context, page, errors } = await open(browser, viewport, { home: HOME, range: 1860, photo: true, layers: 32 }, { aircraft: planes });
  try {
    await page.waitForTimeout(1500);
    const g = await geom(page);
    assert.ok(g.labels.length >= 5, label + ' some labels placed: ' + g.labels.length);
    let pairs = 0;
    for (let i = 0; i < g.labels.length; i++) for (let j = i + 1; j < g.labels.length; j++) {
      const a = g.labels[i], b = g.labels[j];
      if (a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y) pairs++;
    }
    assert.equal(pairs, 0, label + ' placed callsign pills overlap: ' + pairs);
    for (const l of g.labels) {
      assert.ok(l.y >= g.topbar.b + 3 && l.y + l.h <= g.bottom.t - 3, label + ' label outside map frame: ' + JSON.stringify(l) + ' topbar.b=' + g.topbar.b + ' footer.t=' + g.bottom.t);
      assert.ok(l.x >= -0.5 && l.x + l.w <= g.vw + 0.5, label + ' label outside width: ' + JSON.stringify(l));
    }
    assert.deepEqual(errors, []);
    passes.push(label + ' labels: ' + g.labels.length + ' placed of ' + planes.length + ' aircraft, 0 overlaps, all inside map frame');
  } finally { await context.close(); }
}


async function viewportFillChecks(browser, viewport) {
  const label = viewport.width + 'x' + viewport.height;
  const { context, page, errors } = await open(browser, viewport, { home: HOME, range: 1860, photo: true, layers: 32 }, { aircraft: [] });
  try {
    const g = await geom(page);
    assert.ok(g.app.b >= g.vh - 2 && g.app.t <= 1, label + ' #app fills the full viewport height: ' + JSON.stringify(g.app) + ' vh=' + g.vh);
    assert.ok(g.vh - g.bottom.b <= 2, label + ' footer flush with viewport bottom (dead band ' + (g.vh - g.bottom.b).toFixed(1) + ' px)');
    for (const c of g.controls) assert.ok(c.l >= -0.5 && c.r <= g.vw + 0.5 && c.t >= -0.5 && c.b <= g.vh + 0.5 && !c.clipped, label + ' control clipped: ' + JSON.stringify(c));
    for (const h of g.hits) assert.ok(h.ok, label + ' canvas/overlay intercepts button ' + h.id + ' (hit ' + h.hit + ')');
    assert.deepEqual(errors, []);
    passes.push(label + ' full-viewport height, footer flush, ' + g.hits.length + ' buttons hit-testable');
  } finally { await context.close(); }
}

async function freeMapZoomChecks(browser, viewport) {
  const label = viewport.width + 'x' + viewport.height;
  const planes = q => Array.from({ length: 30 }, (_, i) => ({ hex: 'abd' + String(100 + i), flight: 'LIVE' + i, lat: q.lat + ((i % 6) - 3) * 0.08, lon: q.lon + (Math.floor(i / 6) - 2) * 0.1, seen: 0, seen_pos: 0, track: 45 }));
  const { context, page, errors, reqs } = await open(browser, viewport, { home: HOME, range: 931, photo: true, layers: 32 }, { aircraft: planes });
  try {
    await page.mouse.move(420, 200); await page.mouse.down(); await page.mouse.move(380, 180, { steps: 6 }); await page.mouse.up();
    await page.waitForTimeout(2500);
    const n0 = reqs.adsb.length;
    // Free Map zoom in with ctrl+wheel (desktop-style zoom gesture) centred on the map.
    await page.mouse.move(420, 200); await page.keyboard.down('Control'); await page.mouse.wheel(0, -240); await page.keyboard.up('Control');
    await page.waitForTimeout(3000);
    const g = await geom(page);
    assert.ok(!/not scanned/.test(g.coverage), label + ' Free Map after zoom: pill hidden while live aircraft cover the view, got ' + JSON.stringify(g.coverage));
    assert.deepEqual(errors, []);
    passes.push(label + ' Free Map zoom keeps pill honest (' + (reqs.adsb.length - n0) + ' rescans)');
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined, args: ['--no-sandbox'] });
  try {
    await landscapeChecks(browser, { width: 844, height: 390 });
    await landscapeChecks(browser, { width: 932, height: 430 });
    await sectionalChecks(browser, false);
    await sectionalChecks(browser, true);
    await pillChecks(browser);
    await labelChecks(browser, { width: 844, height: 390 });
    await labelChecks(browser, { width: 932, height: 430 });
    for (const vp of [{ width: 375, height: 812 }, { width: 390, height: 844 }, { width: 768, height: 1024 }, { width: 844, height: 390 }, { width: 932, height: 430 }]) await viewportFillChecks(browser, vp);
    await freeMapZoomChecks(browser, { width: 844, height: 390 });
    await freeMapZoomChecks(browser, { width: 932, height: 430 });
    console.log('PASS v34 landscape audit: ' + passes.join('; '));
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
