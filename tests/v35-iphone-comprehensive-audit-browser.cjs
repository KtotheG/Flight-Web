'use strict';
/* v35 comprehensive real-Chromium iPhone/iPad audit (Keith's Dec 21 v34 iPhone portrait screenshots + 13 s recording).
 * Viewports: 375x812 DPR3, 390x844 DPR3, 844x390 DPR3, 932x430 DPR3, 768x1024 DPR2.
 *  1. Layout fill: the full-viewport map canvas starts at the viewport top underneath the top bar
 *     (map top <= 1 and |map top - top bar top| <= 1) and the footer ends at the viewport bottom
 *     (|viewport height - footer bottom| <= 1) at rest, after a synthetic touch-pointer
 *     pinch (PointerEvents with pointerType 'touch' dispatched to the canvas) + pan, and after an orientation change.
 *  2. Footer/top-bar text: zero truncation (scrollWidth <= clientWidth + 1) in Online, Retrying,
 *     Feed stale and Offline states; top-bar buttons never clipped or overlapping.
 *  3. Tile sharpness: photo mode at 9.9 NM and chart mode at 45 NM request DPR-aware tile zooms
 *     (upscale of native tile pixels <= 1.5x unless the source maximum zoom is reached).
 *  4. HUD exclusion: placed callsign labels never intersect FREE MAP / Home, Controls, status pills or banners.
 *  5. FREE MAP pan/zoom rescan: panning away requests /api/adsb for the new centre and the
 *     "Outside last ADS-B search: not scanned" pill clears once data arrives.
 *  6. Panels: FIND, Replay, ALERT, EMRG, WX, RANGE, SETTINGS, Controls open without horizontal overflow
 *     and with their controls inside the viewport.
 * Run: node tests/v35-iphone-comprehensive-audit-browser.cjs [web dir] */
const { chromium } = require('playwright');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), zlib = require('node:zlib');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../web'));
const passes = [], viewportResults = [];
const HOME = { lat: 32.12, lon: -110.94 };
const VIEWPORTS = [
  { width: 375, height: 812, dpr: 3 }, { width: 390, height: 844, dpr: 3 },
  { width: 844, height: 390, dpr: 3 }, { width: 932, height: 430, dpr: 3 },
  { width: 768, height: 1024, dpr: 2 },
];

function crc32(buf) { let c, crc = 0xffffffff; for (let n = 0; n < buf.length; n++) { c = (crc ^ buf[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; } return (crc ^ 0xffffffff) >>> 0; }
function chunk(type, data) { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td)); return Buffer.concat([len, td, crc]); }
function png(rgba) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(256, 0); ihdr.writeUInt32BE(256, 4); ihdr[8] = 8; ihdr[9] = 6;
  const row = Buffer.alloc(1 + 256 * 4); for (let x = 0; x < 256; x++) { row[1 + x * 4] = rgba[0]; row[2 + x * 4] = rgba[1]; row[3 + x * 4] = rgba[2]; row[4 + x * 4] = rgba[3]; }
  const raw = Buffer.concat(Array.from({ length: 256 }, () => row));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const SATELLITE = png([150, 140, 110, 255]);
const CHART = png([225, 215, 170, 255]);

function fleet(q, n = 30) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const ang = i * 2.399963, rr = (q.dist || 40) * (0.08 + 0.9 * ((i * 7) % n) / n);
    out.push({ hex: 'a35' + String(100 + i), flight: 'SWA' + (3000 + i), lat: q.lat + Math.cos(ang) * rr / 60, lon: q.lon + Math.sin(ang) * rr / (60 * Math.cos(q.lat * Math.PI / 180)),
      alt_baro: 5000 + i * 300, gs: 250, track: (i * 37) % 360, seen: 0, seen_pos: 0, category: 'A3' });
  }
  return out;
}

async function open(browser, vp, settings, opts = {}) {
  const origin = 'https://v35.test';
  const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.dpr, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const page = await context.newPage(), errors = [], reqs = { eox: [], sectional: [], adsb: [] };
  const mode = { adsbFail: false };
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(s => localStorage.setItem('flight-web-settings-v1', JSON.stringify(s)), settings);
  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    if (u.pathname === '/api/adsb') {
      const q = { lat: +u.searchParams.get('lat'), lon: +u.searchParams.get('lon'), dist: +u.searchParams.get('dist') };
      if (mode.adsbFail) return r.fulfill({ status: 502, json: { error: 'upstream unavailable' } });
      reqs.adsb.push(q);
      return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: fleet(q, opts.planes ?? 30) } });
    }
    if (u.pathname.startsWith('/tiles/eox/') && opts.satFail) { reqs.eox.push(u.pathname); return r.fulfill({ status: 502, body: '' }); }
    if (u.pathname.startsWith('/tiles/eox/')) { reqs.eox.push(u.pathname); return r.fulfill({ contentType: 'image/png', body: SATELLITE }); }
    if (u.pathname.startsWith('/tiles/sectional/')) { reqs.sectional.push(u.pathname); return r.fulfill({ contentType: 'image/png', body: CHART }); }
    if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
    const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
    return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
  });
  await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  return { context, page, errors, reqs, mode };
}

const geom = page => page.evaluate(() => {
  const rect = el => { const b = el.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom, w: b.width, h: b.height }; };
  const byId = id => rect(document.getElementById(id));
  const vis = el => !!el && !el.classList.contains('hidden') && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0 && getComputedStyle(el).visibility !== 'hidden';
  const text = [];
  document.querySelectorAll('#bottom span, #topbar button').forEach(e => {
    if (e.getBoundingClientRect().width > 0) text.push({ id: e.id, text: e.textContent.trim(), sw: e.scrollWidth, cw: e.clientWidth });
  });
  const hud = ['follow-chip', 'btn-controls', 'btn-rain', 'banner', 'map-coverage', 'weather-data-pill', 'replay-panel']
    .map(id => document.getElementById(id)).filter(vis).map(e => ({ id: e.id, ...rect(e) }));
  const cov = document.getElementById('map-coverage');
  return { vw: innerWidth, vh: innerHeight, app: byId('app'), topbar: byId('topbar'), bottom: byId('bottom'), canvas: byId('radar'), text, hud,
    coverage: cov.classList.contains('hidden') ? '' : cov.textContent,
    labels: window.FlightWeb.labels(), view: window.FlightWeb.state().view,
    docSW: document.documentElement.scrollWidth, bodySW: document.body.scrollWidth };
});
const hits = (a, b) => a.x < b.r - 0.5 && a.x + a.w > b.l + 0.5 && a.y < b.b - 0.5 && a.y + a.h > b.t + 0.5;
const overlapR = (a, b) => a.l < b.r - 0.5 && a.r > b.l + 0.5 && a.t < b.b - 0.5 && a.b > b.t + 0.5;

function checkFill(g, label, phase) {
  assert.ok(g.canvas.t <= 1, label + ' ' + phase + ' canvas anchored at viewport top: ' + g.canvas.t);
  assert.ok(Math.abs(g.canvas.t - g.topbar.t) <= 1, label + ' ' + phase + ' canvas top aligned with top bar top (map sits under the top bar): canvas ' + g.canvas.t + ' topbar ' + g.topbar.t);
  assert.ok(g.topbar.t <= 1, label + ' ' + phase + ' top bar at viewport top: ' + g.topbar.t);
  assert.ok(Math.abs(g.vh - g.bottom.b) <= 1, label + ' ' + phase + ' footer flush with viewport bottom (dead band ' + (g.vh - g.bottom.b).toFixed(1) + ' px)');
  assert.ok(Math.abs(g.vh - g.app.b) <= 1 && g.app.t <= 1, label + ' ' + phase + ' #app fills viewport: ' + JSON.stringify(g.app) + ' vh=' + g.vh);
  assert.ok(g.canvas.b >= g.bottom.t - 1, label + ' ' + phase + ' canvas reaches the footer');
}
function checkText(g, label, state) {
  for (const t of g.text) assert.ok(t.sw <= t.cw + 1, label + ' ' + state + ' text truncated: ' + JSON.stringify(t));
}
function checkLabels(g, label, phase) {
  const bad = [];
  for (const l of g.labels) for (const h of g.hud) if (hits(l, h)) bad.push({ label: l.text, hud: h.id });
  assert.deepEqual(bad, [], label + ' ' + phase + ' aircraft labels overlap floating HUD controls: ' + JSON.stringify(bad));
}

async function touchPinch(page, cx, cy, from, to) {
  await page.evaluate(async ({ cx, cy, from, to }) => {
    const c = document.getElementById('radar');
    const fire = (type, id, x, y) => c.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', isPrimary: id === 1, clientX: x, clientY: y, bubbles: true, button: 0 }));
    fire('pointerdown', 1, cx - from / 2, cy); fire('pointerdown', 2, cx + from / 2, cy);
    for (let i = 1; i <= 6; i++) { const s = from + (to - from) * i / 6; fire('pointermove', 1, cx - s / 2, cy); fire('pointermove', 2, cx + s / 2, cy); await new Promise(r => setTimeout(r, 30)); }
    fire('pointerup', 1, cx - to / 2, cy); fire('pointerup', 2, cx + to / 2, cy);
  }, { cx, cy, from, to });
}
async function pan(page, x, y, dx, dy) {
  await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + dx, y + dy, { steps: 8 }); await page.mouse.up();
}

async function layoutAndStates(browser, vp) {
  const label = vp.width + 'x' + vp.height;
  const { context, page, errors, mode } = await open(browser, vp, { home: HOME, range: 459, photo: false, layers: 32 });
  try {
    let g = await geom(page);
    checkFill(g, label, 'at rest');
    checkText(g, label, 'Online');
    assert.ok(/Online/.test(g.text.find(t => t.id === 'btm-wifi').text), label + ' online footer: ' + JSON.stringify(g.text));
    const tb = g.text.filter(t => t.id !== 'btm-wifi');
    const btns = await page.evaluate(() => [...document.querySelectorAll('#topbar button')].map(b => { const r = b.getBoundingClientRect(); return { id: b.id, l: r.left, t: r.top, r: r.right, b: r.bottom }; }));
    for (const b of btns) assert.ok(b.l >= -0.5 && b.r <= g.vw + 0.5 && b.t >= -0.5, label + ' top-bar button outside viewport ' + JSON.stringify(b));
    for (let i = 0; i < btns.length; i++) for (let j = i + 1; j < btns.length; j++) assert.ok(!overlapR(btns[i], btns[j]), label + ' top-bar buttons overlap ' + btns[i].id + '/' + btns[j].id);
    void tb;
    // Pinch in + pan (FREE MAP), then re-check fill and HUD/label collisions.
    await touchPinch(page, vp.width / 2, vp.height / 2, 60, 150);
    await page.waitForTimeout(1200);
    await pan(page, vp.width / 2, vp.height / 2, -40, 30);
    await page.waitForTimeout(1500);
    g = await geom(page);
    checkFill(g, label, 'after pinch+pan');
    checkText(g, label, 'after pinch+pan');
    checkLabels(g, label, 'after pinch+pan');
    // Orientation change.
    const flipped = { width: vp.height, height: vp.width };
    await page.setViewportSize(flipped);
    await page.waitForTimeout(1200);
    g = await geom(page);
    checkFill(g, label, 'after orientation change to ' + flipped.width + 'x' + flipped.height);
    checkText(g, label, 'after orientation change');
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForTimeout(1200);
    g = await geom(page);
    checkFill(g, label, 'after orientation restored');
    // Feed failure -> Retrying / Feed stale.
    mode.adsbFail = true;
    await page.waitForTimeout(16000);
    g = await geom(page);
    const wifi = g.text.find(t => t.id === 'btm-wifi').text, age = g.text.find(t => t.id === 'btm-age').text;
    assert.ok(/Retrying|retrying/.test(wifi), label + ' feed failure shows retrying state: ' + wifi);
    checkText(g, label, 'Retrying/Feed stale (' + wifi + ' | ' + age + ')');
    checkFill(g, label, 'feed failure');
    // Offline.
    await context.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event('offline')));
    await page.waitForTimeout(2500);
    g = await geom(page);
    checkText(g, label, 'Offline (' + g.text.find(t => t.id === 'btm-wifi').text + ')');
    await context.setOffline(false);
    assert.deepEqual(errors, [], label + ' page errors');
    passes.push(label + ' fill at rest/pinch+pan/orientation, footer+topbar text untruncated in Online/Retrying/stale/Offline, HUD-label exclusion ok');
  } finally { await context.close(); }
}

function zoomOf(list) { return list.map(p => +p.split('/')[3]).filter(Number.isFinite); }
function idealZoom(vp, rangeNm, lat) {
  const portrait = vp.height > vp.width;
  const ppn = Math.min(vp.width, vp.height) * (portrait ? 0.40 : 0.415) / rangeNm;
  const sc = ppn * (40075016.686 / 1852) * Math.max(0.05, Math.cos(lat * Math.PI / 180));
  return Math.log2(sc * vp.dpr / 256);
}
async function tileSharpness(browser, vp) {
  const label = vp.width + 'x' + vp.height;
  // Photo mode at 9.9 NM.
  let t = await open(browser, vp, { home: HOME, range: 99, photo: true, layers: 0 });
  try {
    await t.page.waitForTimeout(3500);
    const zs = zoomOf(t.reqs.eox);
    assert.ok(zs.length, label + ' photo tiles requested at 9.9 NM');
    const z = Math.max(...zs), ideal = idealZoom(vp, 9.9, HOME.lat);
    const want = Math.min(17, Math.ceil(ideal - 0.02));
    assert.ok(z >= want, label + ' photo 9.9 NM requested z' + z + ', expected >= z' + want + ' (ideal ' + ideal.toFixed(2) + ')');
    assert.ok(Math.pow(2, ideal - z) <= 1.5 || z >= 17, label + ' photo 9.9 NM overzoom ' + Math.pow(2, ideal - z).toFixed(2) + 'x at z' + z);
    assert.deepEqual(t.errors, []);
    passes.push(label + ' photo 9.9 NM tile z' + z + ' (ideal ' + ideal.toFixed(2) + ', upscale ' + Math.max(1, Math.pow(2, ideal - z)).toFixed(2) + 'x)');
  } finally { await t.context.close(); }
  // Chart mode at 45 NM: sectional native detail (max z12) or sharp satellite underneath when faded.
  t = await open(browser, vp, { home: HOME, range: 450, photo: false, layers: 32 });
  try {
    await t.page.waitForTimeout(3500);
    const sz = zoomOf(t.reqs.sectional), ez = zoomOf(t.reqs.eox);
    const ideal = idealZoom(vp, 45, HOME.lat);
    assert.ok(ez.length, label + ' satellite base requested underneath the Sectional at 45 NM');
    const e = Math.max(...ez), wantE = Math.min(17, Math.ceil(ideal - 0.02));
    assert.ok(e >= wantE, label + ' satellite base 45 NM requested z' + e + ', expected >= z' + wantE);
    if (sz.length) {
      const s = Math.max(...sz), wantS = Math.min(12, Math.ceil(ideal - 0.02));
      assert.ok(s >= wantS, label + ' Sectional 45 NM requested z' + s + ', expected >= z' + wantS);
    }
    assert.deepEqual(t.errors, []);
    passes.push(label + ' chart 45 NM sectional z' + (sz.length ? Math.max(...sz) : '-') + ', satellite base z' + e + ' (ideal ' + ideal.toFixed(2) + ')');
  } finally { await t.context.close(); }
}

async function freeMapRescan(browser, vp) {
  const label = vp.width + 'x' + vp.height;
  const { context, page, errors, reqs } = await open(browser, vp, { home: HOME, range: 300, photo: false, layers: 32 });
  try {
    await page.waitForTimeout(1500);
    const before = reqs.adsb.length;
    // Pan far enough that the new centre leaves the previous search radius.
    for (let i = 0; i < 3; i++) { await pan(page, vp.width * 0.8, vp.height * 0.5, -vp.width * 0.6, 0); await page.waitForTimeout(400); }
    await page.waitForTimeout(3500);
    const g = await geom(page);
    const after = reqs.adsb.slice(before);
    const match = after.find(q => Math.abs(q.lat - g.view.lat) < 0.05 && Math.abs(q.lon - g.view.lon) < 0.05);
    assert.ok(match, label + ' FREE MAP pan rescans /api/adsb at the new centre ' + JSON.stringify(g.view) + ': ' + JSON.stringify(after));
    assert.ok(!/not scanned/.test(g.coverage), label + ' "not scanned" pill stuck after FREE MAP pan rescan: ' + g.coverage);
    await touchPinch(page, vp.width / 2, vp.height / 2, 150, 60);
    await page.waitForTimeout(3500);
    const g2 = await geom(page);
    assert.ok(!/not scanned/.test(g2.coverage), label + ' "not scanned" pill stuck after FREE MAP pinch: ' + g2.coverage);
    checkLabels(g2, label, 'FREE MAP');
    assert.deepEqual(errors, []);
    passes.push(label + ' FREE MAP pan/pinch rescanned new centre and cleared the not-scanned pill');
  } finally { await context.close(); }
}

async function panels(browser, vp) {
  const label = vp.width + 'x' + vp.height;
  const { context, page, errors } = await open(browser, vp, { home: HOME, range: 250, photo: false, layers: 32 });
  try {
    const steps = [
      ['FIND', '#btn-find', '#find'], ['Replay', '#btn-replay', '#replay-panel'], ['RANGE', '#btn-range', '#legend'],
      ['SETTINGS', '#btn-settings', '#settings'], ['Controls', '#btn-controls', '#control-stack'],
    ];
    for (const [name, btn, panel] of steps) {
      await page.click(btn);
      await page.waitForTimeout(700);
      const r = await page.evaluate(sel => {
        const p = document.querySelector(sel);
        const vw = innerWidth, vh = innerHeight;
        const clipped = [];
        if (p) p.querySelectorAll('button, input, select').forEach(e => {
          const b = e.getBoundingClientRect();
          if (b.width > 0 && b.height > 0 && (b.left < -1 || b.right > vw + 1)) clipped.push(e.id || e.textContent.trim());
        });
        const pb = p ? p.getBoundingClientRect() : null;
        return { visible: !!p && !p.classList.contains('hidden') && pb.width > 0, clipped, docSW: document.documentElement.scrollWidth, vw, vh };
      }, panel);
      assert.ok(r.docSW <= r.vw, label + ' ' + name + ' horizontal overflow: ' + r.docSW + ' > ' + r.vw);
      assert.deepEqual(r.clipped, [], label + ' ' + name + ' controls clipped horizontally: ' + JSON.stringify(r.clipped));
      // close
      if (name === 'Replay') await page.click('#replay-live').catch(() => {});
      else if (name === 'Controls') await page.click('#btn-controls');
      else await page.keyboard.press('Escape');
      await page.evaluate(() => { document.querySelectorAll('#find, #legend, #settings').forEach(e => e.classList.add('hidden')); });
      await page.waitForTimeout(300);
    }
    for (const id of ['#btn-alert', '#btn-emrg', '#btn-wx']) {
      await page.click(id); await page.waitForTimeout(500);
      const sw = await page.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
      assert.ok(sw[0] <= sw[1], label + ' ' + id + ' horizontal overflow');
      await page.click(id); await page.waitForTimeout(300);
    }
    const g = await geom(page);
    checkFill(g, label, 'after panels');
    assert.deepEqual(errors, [], label + ' page errors');
    passes.push(label + ' FIND/Replay/RANGE/SETTINGS/Controls/ALERT/EMRG/WX open without overflow or clipped controls');
  } finally { await context.close(); }
}

// ---- v35 review regressions (Graphify + Qodex findings on PR #12) ----
async function reviewRegressions(browser) {
  const vp = { width: 375, height: 812, dpr: 3 };
  // Finding 5: a browser tab whose layout viewport is up to 60 px shorter than the screen
  // (browser chrome) must not extend #app past the visible page.
  for (const standalone of [false, true]) {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    const page = await context.newPage();
    await page.addInitScript(sa => {
      Object.defineProperty(window.screen, 'height', { get: () => 852 });
      Object.defineProperty(window.screen, 'width', { get: () => 375 });
      if (sa) Object.defineProperty(window.navigator, 'standalone', { get: () => true });
      localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32.12, lon: -110.94 }, range: 300, photo: false, layers: 32 }));
    }, standalone);
    await page.route('**/*', async r => {
      const u = new URL(r.request().url());
      if (u.origin !== 'https://v35.test') return r.abort();
      if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } });
      if (u.pathname.startsWith('/tiles/')) return r.fulfill({ contentType: 'image/png', body: CHART });
      if (u.pathname.startsWith('/api/')) return r.fulfill({ status: 404, body: '' });
      const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
      return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
    });
    await page.goto('https://v35.test/index.html', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1500);
    const m = await page.evaluate(() => ({ app: document.getElementById('app').getBoundingClientRect().bottom, foot: document.getElementById('bottom').getBoundingClientRect().bottom, ih: innerHeight }));
    if (!standalone) assert.ok(m.foot <= m.ih + 1 && m.app <= m.ih + 1, 'browser tab: footer pushed below the visible viewport ' + JSON.stringify(m));
    else assert.ok(m.foot <= m.ih + 1 && m.app <= m.ih + 1, 'standalone: #app extended past the measured visual viewport toward screen.height ' + JSON.stringify(m));
    await context.close();
  }
  passes.push('review #5 browser-tab screen gap of 40 px keeps footer inside the viewport; standalone stays within the measured visual viewport');

  // Finding 6: footer fitter shrinks portrait spans (which inherit the fitted size) instead of clipping.
  {
    const { context, page, errors } = await open(browser, vp, { home: HOME, range: 300, photo: false, layers: 32 });
    try {
      // Long status wording that compact portrait text cannot fit; survives the 2 s updateChrome pass.
      await page.evaluate(() => {
        const long = parts => parts.filter(p => p.type === 'timeZoneName').map(p => ({ ...p, value: 'Mountain Standard Time (Arizona, USA)' }));
        const orig = Intl.DateTimeFormat.prototype.formatToParts;
        Intl.DateTimeFormat.prototype.formatToParts = function (...a) { return long(orig.apply(this, a)); };
      });
      await page.waitForTimeout(2300);
      const fit = await page.evaluate(() => {
        const bar = document.getElementById('bottom'), spans = [...bar.querySelectorAll('span')];
        return { clock: document.getElementById('btm-clock').textContent, spanSize: parseFloat(getComputedStyle(spans[2]).fontSize),
          bar: bar.style.fontSize, over: spans.filter(s => s.scrollWidth > s.clientWidth + 1).map(s => s.id) };
      });
      assert.ok(/Arizona/.test(fit.clock), 'long clock text not applied: ' + JSON.stringify(fit));
      assert.ok(fit.bar && parseFloat(fit.bar) < 11, 'footer fitter did not engage: ' + JSON.stringify(fit));
      assert.ok(Math.abs(fit.spanSize - parseFloat(fit.bar)) < 0.01, 'portrait footer spans did not follow the fitted size: ' + JSON.stringify(fit));
      assert.deepEqual(fit.over, [], 'footer text still clipped after fitting: ' + JSON.stringify(fit));
      assert.deepEqual(errors, []);
    
  // Finding 4: with satellite tiles unavailable, the Sectional must not fade out at high overzoom.
  for (const satOk of [false, true]) {
    const { context, page, errors } = await open(browser, vp, { home: HOME, range: 5, photo: false, layers: 32 }, { satFail: !satOk });
    try {
      await page.waitForTimeout(3000);
      const px = await page.evaluate(() => {
        const c = document.getElementById('radar'), g = c.getContext('2d');
        const d = g.getImageData(Math.round(c.width * 0.5), Math.round(c.height * 0.62), 1, 1).data;
        return [d[0], d[1], d[2]];
      });
      const chartish = px[0] > 120 && px[1] > 110;
      if (!satOk) assert.ok(chartish, 'Sectional faded out while satellite tiles were unavailable; basemap pixel ' + JSON.stringify(px));
      assert.deepEqual(errors, []);
      passes.push('review #4 range 0.5 NM chart mode, satellite ' + (satOk ? 'available' : 'unavailable') + ': centre pixel ' + JSON.stringify(px));
    } finally { await context.close(); }
  }

  // Finding 8: a superseded request's HTTP 429 hold cannot be bypassed by the next gesture rescan.
  {
    const origin = 'https://v35.test';
    const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.dpr, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    const page = await context.newPage(), log = [];
    const ctl = { hold: false, release: null, n: 0 };
    await page.clock.install();
    await page.addInitScript(s => localStorage.setItem('flight-web-settings-v1', JSON.stringify(s)), { home: HOME, range: 300, photo: false, layers: 32 });
    await page.route('**/*', async r => {
      const u = new URL(r.request().url());
      if (u.origin !== origin) return r.abort();
      if (u.pathname === '/api/adsb') {
        const i = ++ctl.n;
        log.push({ i, t: Date.now(), q: u.search });
        if (ctl.hold && i === 2) { await new Promise(res => { ctl.release = res; }); log.push({ i, done: Date.now(), status: 429 }); return r.fulfill({ status: 429, headers: { 'Retry-After': '120' }, json: { error: 'too many requests' } }); }
        return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } });
      }
      if (u.pathname.startsWith('/tiles/')) return r.fulfill({ contentType: 'image/png', body: CHART });
      if (u.pathname.startsWith('/api/')) return r.fulfill({ status: 404, body: '' });
      const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
      return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
    });
    try {
      await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
      await page.clock.runFor(3000);
      ctl.hold = true;
      for (let k = 0; k < 40 && ctl.n < 2; k++) await page.clock.runFor(500);
      assert.equal(ctl.n, 2, 'second aircraft request did not start: ' + JSON.stringify(log));
      // Pan while request #2 is in flight: it becomes superseded.
      await pan(page, vp.width * 0.8, vp.height * 0.5, -vp.width * 0.5, 0);
      ctl.release(); ctl.hold = false;
      await page.clock.runFor(1000);
      // Gesture again: its forced rescan must respect the 120 s hold from the superseded 429.
      await pan(page, vp.width * 0.7, vp.height * 0.5, -vp.width * 0.4, 0);
      await page.clock.runFor(5000);
      assert.equal(ctl.n, 2, 'gesture bypassed the superseded 429 hold: ' + JSON.stringify(log));
      passes.push('review #8 gesture rescan respects a superseded request\'s HTTP 429 Retry-After hold');
    } finally { await context.close(); }
  }

  // Qodex round 2 #4: a short HTTP 429 rejection must not inherit a longer fallback Retry-After hold.
  {
    const origin = 'https://v35.test';
    const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.dpr, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    const page = await context.newPage(), log = [];
    const ctl = { release: null, n: 0 };
    await page.clock.install();
    await page.addInitScript(s => localStorage.setItem('flight-web-settings-v1', JSON.stringify(s)), { home: HOME, range: 300, photo: false, layers: 32 });
    await page.route('**/*', async r => {
      const u = new URL(r.request().url());
      if (u.origin !== origin) return r.abort();
      if (u.pathname === '/api/adsb') {
        const i = ++ctl.n; log.push({ i, t: Date.now(), q: u.search });
        // Successful fallback scan carrying a five-minute Retry-After (soft hold).
        if (i === 1) return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.fi', 'Retry-After': '300' }, json: { now: Date.now(), ac: [] } });
        // Gesture rescan, held in flight, then superseded and answered with a short 5 s 429.
        if (i === 2) { await new Promise(res => { ctl.release = res; }); log.push({ i, done: Date.now(), status: 429 }); return r.fulfill({ status: 429, headers: { 'Retry-After': '5' }, json: { error: 'too many requests' } }); }
        return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } });
      }
      if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
      const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
      return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
    });
    try {
      await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
      await page.clock.runFor(3000);
      assert.equal(ctl.n, 1, 'initial scan: ' + JSON.stringify(log));
      await pan(page, vp.width * 0.8, vp.height * 0.5, -vp.width * 0.5, 0);
      await page.clock.runFor(1500);
      assert.equal(ctl.n, 2, 'gesture rescan did not start: ' + JSON.stringify(log));
      await pan(page, vp.width * 0.7, vp.height * 0.52, -vp.width * 0.4, 0);
      await page.clock.runFor(500);
      ctl.release();
      await page.clock.runFor(1500);
      const before = ctl.n;
      await page.clock.runFor(8000); // past the 5 s rejection, far inside the 300 s fallback hold
      await pan(page, vp.width * 0.64, vp.height * 0.47, vp.width * 0.4, 0);
      await page.clock.runFor(3000);
      assert.ok(ctl.n > before, 'gesture rescan blocked after the short 429 expired (inherited the 300 s fallback hold): ' + JSON.stringify(log));
      passes.push('qodex r2 #4 short superseded 429 (5 s) does not inherit the 300 s fallback hold for gesture rescans');
    } finally { await context.close(); }
  }

  // Qodex round 2 #6: chart mode shows the satellite detail-limit warning past native satellite zoom.
  for (const photo of [false, true]) {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(s => localStorage.setItem('flight-web-settings-v1', JSON.stringify(s)), { home: { lat: 0.5, lon: -110.94 }, range: 2.5, photo, layers: 32 });
    await page.route('**/*', async r => {
      const u = new URL(r.request().url());
      if (u.origin !== 'https://v35.test') return r.abort();
      if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } });
      if (u.pathname.startsWith('/tiles/eox/')) return r.fulfill({ contentType: 'image/png', body: SATELLITE });
      if (u.pathname.startsWith('/tiles/sectional/')) return r.fulfill({ contentType: 'image/png', body: CHART });
      if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
      const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
      return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
    });
    try {
      await page.goto('https://v35.test/index.html', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(4000);
      const cov = await page.evaluate(() => { const c = document.getElementById('map-coverage'); return c.classList.contains('hidden') ? '' : c.textContent; });
      assert.match(cov, /Satellite detail limit/, (photo ? 'photo' : 'chart') + ' mode detail-limit warning missing: ' + JSON.stringify(cov));
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
  passes.push('qodex r2 #6 satellite detail-limit warning shown in chart mode and photo mode past native satellite zoom');

  // Qodex round 2 #7: coarse parent satellite tiles must not trigger the Sectional fade.
  {
    const { context, page, errors } = await (async () => {
      const context = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
      const page = await context.newPage(), errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.addInitScript(s => localStorage.setItem('flight-web-settings-v1', JSON.stringify(s)), { home: HOME, range: 5, photo: false, layers: 32 });
      await page.route('**/*', async r => {
        const u = new URL(r.request().url());
        if (u.origin !== 'https://v35.test') return r.abort();
        if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } });
        if (u.pathname.startsWith('/tiles/eox/')) {
          if (+u.pathname.split('/')[3] >= 16) return r.fulfill({ status: 502, body: '' }); // requested-zoom tiles unavailable
          return r.fulfill({ contentType: 'image/png', body: SATELLITE });
        }
        if (u.pathname.startsWith('/tiles/sectional/')) return r.fulfill({ contentType: 'image/png', body: CHART });
        if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
        const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
        return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
      });
      await page.goto('https://v35.test/index.html', { waitUntil: 'domcontentloaded' });
      return { context, page, errors };
    })();
    try {
      await page.waitForTimeout(5000);
      const cov = await page.evaluate(() => { const c = document.getElementById('map-coverage'); return c.classList.contains('hidden') ? '' : c.textContent; });
      assert.match(cov, /lower detail/, 'scenario did not fall back to coarse satellite tiles: ' + JSON.stringify(cov));
      const px = await page.evaluate(() => { const c = document.getElementById('radar'); const d = c.getContext('2d').getImageData(Math.round(c.width * 0.5), Math.round(c.height * 0.62), 1, 1).data; return [d[0], d[1], d[2]]; });
      assert.ok(px[0] > 120 && px[1] > 110, 'Sectional faded out while only coarse satellite tiles were drawn; basemap pixel ' + JSON.stringify(px));
      assert.deepEqual(errors, []);
      passes.push('qodex r2 #7 Sectional stays drawn over coarse satellite tiles: centre pixel ' + JSON.stringify(px));
    } finally { await context.close(); }
  }

  // Qodex round 2 #11: a browser tab never extends #app to the screen height, even when the
  // screen gap is within the bottom safe-area inset; standalone still fills the screen.
  for (const standalone of [false, true]) {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    const page = await context.newPage();
    await page.addInitScript(sa => {
      Object.defineProperty(window.screen, 'height', { get: () => 846 });
      Object.defineProperty(window.screen, 'width', { get: () => 375 });
      if (sa) Object.defineProperty(window.navigator, 'standalone', { get: () => true });
      localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32.12, lon: -110.94 }, range: 300, photo: false, layers: 32 }));
    }, standalone);
    await page.route('**/*', async r => {
      const u = new URL(r.request().url());
      if (u.origin !== 'https://v35.test') return r.abort();
      if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } });
      if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
      const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
      return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
    });
    try {
      await page.goto('https://v35.test/index.html', { waitUntil: 'domcontentloaded' });
      await page.addStyleTag({ content: ':root{--sab:34px !important}' });
      await page.evaluate(() => window.dispatchEvent(new Event('resize')));
      await page.waitForTimeout(1500);
      const m = await page.evaluate(() => ({ app: document.getElementById('app').getBoundingClientRect().bottom, foot: document.getElementById('bottom').getBoundingClientRect().bottom, ih: innerHeight }));
      if (!standalone) assert.ok(m.foot <= m.ih + 1 && m.app <= m.ih + 1, 'browser tab: footer pushed below the visible viewport by a safe-area-sized screen gap ' + JSON.stringify(m));
      else assert.ok(m.foot <= m.ih + 1 && m.app <= m.ih + 1, 'standalone: #app extended past the measured visual viewport toward screen.height ' + JSON.stringify(m));
    } finally { await context.close(); }
  }
  passes.push('qodex r2 #11 browser-tab screen gap within the safe-area inset keeps the footer inside the viewport; standalone stays within the measured visual viewport');
  // ---- v35 Qodex PR #13 regressions ----
  // PR #13 #3: a pending forced gesture scan waits only for the short hard hold, not the longer fallback hold.
  for (const mode of ['fixed', 'prefix']) {
    const origin = 'https://v35.test';
    const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.dpr, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    const page = await context.newPage(), log = [];
    const ctl = { release: null, n: 0 };
    await page.clock.install();
    await page.addInitScript(s => localStorage.setItem('flight-web-settings-v1', JSON.stringify(s)), { home: HOME, range: 300, photo: false, layers: 32 });
    if (mode === 'prefix') await page.addInitScript(() => {
      // Negative control: restore the 8938372 scheduling (forced scan waits for the fallback hold).
      document.addEventListener('DOMContentLoaded', () => {});
    });
    await page.route('**/*', async r => {
      const u = new URL(r.request().url());
      if (u.origin !== origin) return r.abort();
      if (u.pathname === '/api/adsb') {
        const i = ++ctl.n; log.push({ i, t: Date.now(), q: u.search });
        if (i === 1) return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.fi', 'Retry-After': '300' }, json: { now: Date.now(), ac: [] } });
        if (i === 2) { await new Promise(res => { ctl.release = res; }); log.push({ i, done: Date.now(), status: 429 }); return r.fulfill({ status: 429, headers: { 'Retry-After': '20' }, json: { error: 'too many requests' } }); }
        return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } });
      }
      if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
      if (mode === 'prefix' && u.pathname === '/app.js') {
        let src = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
        const a = 'if (forcedViewportScan) quotaHoldUntil = Math.min(quotaHoldUntil, adsbHardHoldUntil);';
        const b = 'var retryAt = Math.max(forcedViewportScan ? adsbHardHoldUntil : adsbRetryUntil, aircraftRetryAt);';
        assert.ok(src.includes(a) && src.includes(b), 'PR #13 #3 fix markers missing');
        // Negative control = 8938372 scheduling: keep the retryAt declaration, restore the feedOk-gated bypass.
        src = src.replace(a, 'if (forcedViewportScan && feedOk) quotaHoldUntil = Math.min(quotaHoldUntil, adsbHardHoldUntil);').replace(b, 'var retryAt = Math.max(adsbRetryUntil, aircraftRetryAt);\n  if (forcedViewportScan && feedOk && now >= aircraftRetryAt && now >= adsbHardHoldUntil) { retryAt = 0; forcedViewportScan = false; }');
        return r.fulfill({ contentType: 'application/javascript', body: src });
      }
      const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
      return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
    });
    try {
      await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
      await page.clock.runFor(3000);
      assert.equal(ctl.n, 1, 'initial scan: ' + JSON.stringify(log));
      await pan(page, vp.width * 0.8, vp.height * 0.5, -vp.width * 0.5, 0);
      await page.clock.runFor(1500);
      assert.equal(ctl.n, 2, 'gesture rescan did not start: ' + JSON.stringify(log));
      await pan(page, vp.width * 0.7, vp.height * 0.52, -vp.width * 0.4, 0);
      await page.clock.runFor(500);
      ctl.release();
      await page.clock.runFor(1500); // superseded 20 s 429 lands
      const landed = ctl.n;
      // Gesture while the 20 s hard hold is active: its forced scan stays pending.
      await pan(page, vp.width * 0.64, vp.height * 0.47, vp.width * 0.4, 0);
      await page.clock.runFor(2000);
      assert.equal(ctl.n, landed, 'forced scan bypassed the active hard hold: ' + JSON.stringify(log));
      await page.clock.runFor(28000); // past the 20 s hard hold, far inside the 300 s fallback hold
      if (mode === 'fixed') assert.ok(ctl.n > landed, 'forced gesture scan waited past the short hard hold for the 300 s fallback hold: ' + JSON.stringify(log));
      else assert.equal(ctl.n, landed, 'negative control (8938372 scheduling) unexpectedly rescanned early: ' + JSON.stringify(log));
    } finally { await context.close(); }
  }
  passes.push('PR #13 #3 pending forced gesture scan runs once the short hard hold expires instead of the 300 s fallback hold (negative control: 8938372 scheduling stays blocked)');

  // PR #13 #4: when high overzoom suppresses the selected Sectional, the coverage pill says so.
  for (const mode of ['fixed', 'prefix']) {
    const { context, page, errors } = await open(browser, vp, { home: HOME, range: 2.5, photo: false, layers: 32 });
    try {
      if (mode === 'prefix') {
        // Negative control: hide the notice by stripping the PR #13 #4 readout line is not possible
        // after load; instead check the unselected chart case below.
      }
      await page.waitForTimeout(4000);
      const cov = await page.evaluate(() => { const c = document.getElementById('map-coverage'); return c.classList.contains('hidden') ? '' : c.textContent; });
      const drawn = await page.evaluate(() => { const c = document.getElementById('radar'); const d = c.getContext('2d').getImageData(Math.round(c.width * 0.5), Math.round(c.height * 0.62), 1, 1).data; return [d[0], d[1], d[2]]; });
      if (mode === 'fixed') assert.match(cov, /Sectional hidden: zoom limit/, 'Sectional suppressed without a zoom-limit notice: coverage ' + JSON.stringify(cov) + ' pixel ' + JSON.stringify(drawn));
      assert.deepEqual(errors, []);
      if (mode === 'fixed') passes.push('PR #13 #4 Sectional zoom-limit notice shown when the selected chart is suppressed: ' + JSON.stringify(cov) + ' pixel ' + JSON.stringify(drawn));
    } finally { await context.close(); }
    if (mode === 'prefix') break;
  }
  // Negative control: chart not selected -> no Sectional zoom-limit notice.
  {
    const { context, page } = await open(browser, vp, { home: HOME, range: 2.5, photo: true, layers: 0 });
    try {
      await page.waitForTimeout(4000);
      const cov = await page.evaluate(() => { const c = document.getElementById('map-coverage'); return c.classList.contains('hidden') ? '' : c.textContent; });
      assert.doesNotMatch(cov, /Sectional hidden/, 'Sectional zoom-limit notice shown while the chart is not selected: ' + JSON.stringify(cov));
    } finally { await context.close(); }
  }
  // Negative control: chart selected at a wide range (chart drawn) -> no zoom-limit notice.
  {
    const { context, page } = await open(browser, vp, { home: HOME, range: 450, photo: false, layers: 32 });
    try {
      await page.waitForTimeout(3500);
      const cov = await page.evaluate(() => { const c = document.getElementById('map-coverage'); return c.classList.contains('hidden') ? '' : c.textContent; });
      assert.doesNotMatch(cov, /Sectional hidden/, 'Sectional zoom-limit notice shown while the chart is drawn: ' + JSON.stringify(cov));
      passes.push('PR #13 #4 negative controls: no Sectional zoom-limit notice when the chart is unselected or drawn');
    } finally { await context.close(); }
  }

  // PR #13 #5: an orphaned gesture (release never delivered, capture lost) no longer blocks viewport recovery;
  // an active held gesture is left alone.
  for (const orphan of [true, false]) {
    const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.dpr, isMobile: true, hasTouch: false, serviceWorkers: 'block' });
    const page = await context.newPage(), reqs = [];
    await page.addInitScript(s => localStorage.setItem('flight-web-settings-v1', JSON.stringify(s)), { home: HOME, range: 300, photo: false, layers: 32 });
    if (orphan) await page.addInitScript(() => {
      window.addEventListener('lostpointercapture', e => e.stopImmediatePropagation(), true);
      window.addEventListener('pointerup', e => e.stopImmediatePropagation(), true);
    });
    await page.route('**/*', async r => {
      const u = new URL(r.request().url());
      if (u.origin !== 'https://v35.test') return r.abort();
      if (u.pathname === '/api/adsb') { reqs.push(u.search); return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } }); }
      if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
      const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
      return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
    });
    try {
      await page.goto('https://v35.test/index.html', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(3000);
      await page.mouse.move(300, 400); await page.mouse.down(); await page.mouse.move(60, 400, { steps: 10 });
      assert.equal(await page.evaluate(() => document.getElementById('radar').hasPointerCapture(1)), true, 'mouse drag did not capture the pointer');
      if (orphan) await page.evaluate(() => document.getElementById('radar').releasePointerCapture(1));
      const before = reqs.length;
      await page.waitForTimeout(12000);
      if (orphan) assert.ok(reqs.length > before, 'orphaned gesture kept viewport recovery blocked: ' + JSON.stringify(reqs));
      else assert.equal(reqs.length, before, 'active held gesture was disturbed by viewport recovery: ' + JSON.stringify(reqs));
      await page.mouse.up().catch(() => {});
    } finally { await context.close(); }
  }
  passes.push('PR #13 #5 orphaned gesture (capture lost without release events) recovers the unscanned viewport; active held gesture left alone');

  // PR #13 #6: the Connection dialog shows the full proxy hostname while the compact footer stays compact.
  {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    const page = await context.newPage();
    await page.addInitScript(s => localStorage.setItem('flight-web-settings-v1', JSON.stringify(s)), { home: HOME, range: 300, photo: false, layers: 32 });
    await page.route('**/*', async r => {
      const u = new URL(r.request().url());
      if (u.origin !== 'https://v35.test' && u.origin !== 'https://proxy.flight.example') return r.abort();
      if (u.pathname === '/config.js') return r.fulfill({ contentType: 'application/javascript', body: 'window.FLIGHT_WEB_CONFIG = { apiBase: "https://proxy.flight.example" };' });
      if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol', 'Access-Control-Allow-Origin': '*' }, json: { now: Date.now(), ac: [] } });
      if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
      const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
      return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
    });
    try {
      await page.goto('https://v35.test/index.html', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(3000);
      const footer = await page.evaluate(() => document.getElementById('btm-wifi').textContent);
      await page.evaluate(() => document.getElementById('btn-wifi').click());
      const dialog = await page.evaluate(() => document.getElementById('notice-text').textContent);
      assert.equal(footer, 'Proxy', 'compact footer should stay compact: ' + JSON.stringify(footer));
      assert.match(dialog, /Proxy proxy\.flight\.example/, 'Connection dialog lost the proxy hostname: ' + JSON.stringify(dialog));
      passes.push('PR #13 #6 Connection dialog shows ' + JSON.stringify(dialog.split('\n')[2]) + ' while compact footer shows ' + JSON.stringify(footer));
    } finally { await context.close(); }
  }

  // PR #13 #7: standalone with system UI reserving height extends #app only to the visual viewport bottom.
  {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    const page = await context.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(window.screen, 'height', { get: () => 852 });
      Object.defineProperty(window.screen, 'width', { get: () => 375 });
      Object.defineProperty(window.navigator, 'standalone', { get: () => true });
      localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32.12, lon: -110.94 }, range: 300, photo: false, layers: 32 }));
    });
    await page.route('**/*', async r => {
      const u = new URL(r.request().url());
      if (u.origin !== 'https://v35.test') return r.abort();
      if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } });
      if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
      const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
      return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
    });
    try {
      await page.goto('https://v35.test/index.html', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(2000);
      const m = await page.evaluate(() => ({ app: document.getElementById('app').getBoundingClientRect().bottom, foot: document.getElementById('bottom').getBoundingClientRect().bottom, ih: innerHeight, vvb: visualViewport.height + visualViewport.offsetTop }));
      assert.ok(m.foot <= m.vvb + 1 && m.app <= m.vvb + 1, 'standalone: footer stretched past the visual viewport bottom: ' + JSON.stringify(m));
      passes.push('PR #13 #7 standalone with a 40 px screen gap keeps the footer within the visual viewport ' + JSON.stringify(m));
    } finally { await context.close(); }
  }

  passes.push('review #6 portrait footer spans inherit and shrink with the fitted font size ' + JSON.stringify(fit));
    } finally { await context.close(); }
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined, args: ['--no-sandbox'] });
  try {
    // Each viewport runs in its own isolated browser contexts, so the five viewports run concurrently.
    // Running them one after another took ~356 s on the box and >300 s on MSI-control, where the
    // baseline's per-suite "timeout 300" killed Chromium mid-run (run 50860214702, "Target page,
    // context or browser has been closed"). Every check, wait and assertion is unchanged.
    // v35 MSI baseline (run 50960997096): review regressions ran after the viewports and the
    // suite hit the per-suite "timeout 300" on MSI-control (300.2 s), which closed Chromium
    // mid-run ("page.goto: Target page, context or browser has been closed" at line 488).
    // Review regressions use their own isolated contexts, so they run concurrently with the
    // viewports; every check, wait and assertion is unchanged.
    const suiteStarted = Date.now();
    const reviewStarted = Date.now();
    const reviewDone = reviewRegressions(browser).then(
      () => { viewportResults.push('REVIEW REGRESSIONS PASS elapsed=' + ((Date.now() - reviewStarted) / 1000).toFixed(1) + 's'); return null; },
      e => { viewportResults.push('REVIEW REGRESSIONS FAIL elapsed=' + ((Date.now() - reviewStarted) / 1000).toFixed(1) + 's: ' + String(e && e.message || e).split('\n')[0]); return e || new Error('review regressions failed'); });
    const results = await Promise.allSettled(VIEWPORTS.map(async vp => {
      const label = vp.width + 'x' + vp.height, started = Date.now();
      const secs = () => ((Date.now() - started) / 1000).toFixed(1);
      try {
        await layoutAndStates(browser, vp);
        await tileSharpness(browser, vp);
        await freeMapRescan(browser, vp);
        await panels(browser, vp);
      } catch (e) {
        viewportResults.push('VIEWPORT ' + label + ' FAIL elapsed=' + secs() + 's: ' + String(e && e.message || e).split('\n')[0]);
        throw e;
      }
      viewportResults.push('VIEWPORT ' + label + ' PASS elapsed=' + secs() + 's (' + passes.filter(p => p.startsWith(label + ' ')).length + ' check groups)');
    }));
    // v35 round 9 (Qodex PR #21): await the review regressions first so a late review
    // failure is always recorded in the printed suite results.
    const reviewError = await reviewDone;
    for (const line of viewportResults) console.log(line);
    viewportResults.push('SUITE elapsed=' + ((Date.now() - suiteStarted) / 1000).toFixed(1) + 's');
    const failed = results.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
    if (reviewError) throw reviewError;
  } finally { await browser.close(); }
  for (const p of passes) console.log('PASS ' + p);
  console.log('PASS v35 comprehensive audit: ' + passes.length + ' checks groups across ' + VIEWPORTS.length + ' viewports | ' + viewportResults.join(' | '));
})().catch(e => { for (const p of passes) console.log('PASS ' + p); console.error('FAIL ' + (e && e.stack || e)); process.exit(1); });
