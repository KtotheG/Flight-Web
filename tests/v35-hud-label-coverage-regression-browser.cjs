
'use strict';
/* Regression for MSI candidate CI run 51010641680 (Flight-Web da04e92): at 932x430 after a touch
 * pinch + pan, callsign label SWA3010 overlapped the floating HUD pill #map-coverage.
 * Root cause: frame() updated the HUD (updateDynamicText -> updateCoverageReadout) AFTER
 * drawAircraft() had placed labels, so when the pill text grew ("(loading)" -> "(unavailable)")
 * the label placed against the narrower pill stayed under the wider pill until the next frame.
 * This test records, inside the page, the label/HUD geometry right after every #map-coverage
 * DOM change (MutationObserver runs before paint) and after every animation frame, and fails on
 * any aircraft label intersecting a visible floating HUD control.
 * Usage: node tests/v35-hud-label-coverage-regression-browser.cjs [web dir] */
const { chromium } = require('playwright');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../web'));
const HOME = { lat: 32.12, lon: -110.94 };
const VIEWPORTS = [{ width: 932, height: 430, dpr: 3 }];

function fleet(q, n = 30) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const ang = i * 2.399963, rr = (q.dist || 40) * (0.08 + 0.9 * ((i * 7) % n) / n);
    out.push({ hex: 'a35' + String(100 + i), flight: 'SWA' + (3000 + i), lat: q.lat + Math.cos(ang) * rr / 60, lon: q.lon + Math.sin(ang) * rr / (60 * Math.cos(q.lat * Math.PI / 180)),
      alt_baro: 5000 + i * 300, gs: 250, track: (i * 37) % 360, seen: 0, seen_pos: 0, category: 'A3' });
  }
  return out;
}

/* Installed before app scripts: logs every HUD/label collision as it is painted. */
function installRecorder() {
  const rec = { samples: 0, changes: [], bad: [], frames: 0 };
  window.__hudRec = rec;
  const ids = ['follow-chip', 'btn-controls', 'btn-rain', 'banner', 'map-coverage', 'weather-data-pill', 'replay-panel'];
  const check = (why) => {
    if (!window.FlightWeb || !window.FlightWeb.labels) return;
    rec.samples++;
    const vis = el => !!el && !el.classList.contains('hidden') && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0 && getComputedStyle(el).visibility !== 'hidden';
    const hud = ids.map(id => document.getElementById(id)).filter(vis).map(e => { const b = e.getBoundingClientRect(); return { id: e.id, l: b.left, t: b.top, r: b.right, b: b.bottom }; });
    const cov = document.getElementById('map-coverage');
    for (const l of window.FlightWeb.labels()) for (const h of hud) {
      if (l.x < h.r - 0.5 && l.x + l.w > h.l + 0.5 && l.y < h.b - 0.5 && l.y + l.h > h.t + 0.5)
        rec.bad.push({ why, label: l.text, hud: h.id, labelRect: [l.x, l.y, l.w, l.h].map(v => +v.toFixed(1)), hudRect: [h.l, h.t, h.r, h.b].map(v => +v.toFixed(1)), coverage: cov.classList.contains('hidden') ? '' : cov.textContent, t: Math.round(performance.now()) });
    }
  };
  const start = () => {
    const cov = document.getElementById('map-coverage');
    let last = null;
    new MutationObserver(() => {
      const key = (cov.classList.contains('hidden') ? 'H' : 'V') + '|' + cov.textContent + '|' + JSON.stringify(cov.getBoundingClientRect());
      if (key !== last) { last = key; rec.changes.push(key); }
      check('map-coverage mutation');
    }).observe(cov, { attributes: true, childList: true, characterData: true, subtree: true });
    const hudRoot = document.getElementById('live-hud');
    new MutationObserver(() => check('live-hud mutation')).observe(hudRoot, { attributes: true, childList: true, characterData: true, subtree: true });
    const tick = () => { rec.frames++; check('animation frame'); requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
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

(async () => {
  const launch = { headless: true };
  if (process.env.CHROMIUM_EXECUTABLE) launch.executablePath = process.env.CHROMIUM_EXECUTABLE;
  const browser = await chromium.launch(launch);
  const passes = [];
  try {
    for (const vp of VIEWPORTS) {
      const label = vp.width + 'x' + vp.height;
      const origin = 'https://v35hud.test';
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height }, deviceScaleFactor: vp.dpr, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
      const page = await context.newPage(), errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.addInitScript(s => localStorage.setItem('flight-web-settings-v1', JSON.stringify(s)), { home: HOME, range: 459, photo: false, layers: 32 });
      await page.addInitScript(installRecorder);
      await page.route('**/*', async r => {
        const u = new URL(r.request().url());
        if (u.origin !== origin) return r.abort();
        if (u.pathname === '/api/adsb') {
          const q = { lat: +u.searchParams.get('lat'), lon: +u.searchParams.get('lon'), dist: +u.searchParams.get('dist') };
          return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: fleet(q, 30) } });
        }
        /* Satellite tiles unavailable: the coverage pill alternates "(loading)"/"(unavailable)" and changes width. */
        if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
        const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
        return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
      });
      await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(2500);
      // Same gesture sequence as the v35 comprehensive audit layoutAndStates().
      await touchPinch(page, vp.width / 2, vp.height / 2, 60, 150);
      await page.waitForTimeout(1200);
      await pan(page, vp.width / 2, vp.height / 2, -40, 30);
      await page.waitForTimeout(6000);
      const rec = await page.evaluate(() => window.__hudRec);
      const cov = await page.evaluate(() => { const c = document.getElementById('map-coverage'); return { hidden: c.classList.contains('hidden'), text: c.textContent }; });
      const labels = await page.evaluate(() => window.FlightWeb.labels().length);
      assert.deepEqual(errors, [], label + ' page errors: ' + errors.join(' | '));
      assert.ok(rec.frames > 100, label + ' recorder saw too few frames: ' + rec.frames);
      assert.ok(rec.changes.some(c => /^V\|/.test(c)), label + ' map-coverage HUD pill was never visible during the run');
      assert.ok(labels > 0, label + ' aircraft labels must still be placed');
      assert.deepEqual(rec.bad, [], label + ' after pinch+pan aircraft labels overlapped floating HUD controls: ' + JSON.stringify(rec.bad.slice(0, 5)));
      passes.push(label + ' pinch+pan: ' + rec.samples + ' HUD/label samples over ' + rec.frames + ' frames, ' + rec.changes.length + ' map-coverage changes + ' + labels + ' labels placed, pill "' + cov.text + '", 0 overlaps');
      await context.close();
    }
  } finally { await browser.close(); }
  console.log('PASS v35 HUD label exclusion regression: ' + passes.join('; '));
})().catch(e => { console.error(e); process.exit(1); });
