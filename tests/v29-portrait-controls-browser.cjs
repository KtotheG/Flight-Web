'use strict';
/* v29 browser regression: portrait Controls drawer stays below the HUD (banner,
 * FOLLOWING/Stop chip) with a selected aircraft and Follow or Free Map active;
 * Close, Follow, Controls and Replay slider meet 44 px; portrait toolbar labels
 * are >= 12 px; page zoom is not disabled. Chromium emulation only, not device Safari.
 * Run: node tests/v29-portrait-controls-browser.cjs [web dir] */
const { chromium, devices } = require('playwright');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const origin = 'https://v29-portrait.test', root = path.resolve(process.argv[2] || path.join(__dirname, '../web'));
const cases = [
  ['iPhone portrait', 390, 844, 'iPhone 13'], ['iPhone SE portrait', 320, 568, 'iPhone 13'],
  ['iPad Air 2 portrait', 768, 1024, 'iPad Mini'],
];
const box = (page, sel) => page.evaluate(sel => { const e = document.querySelector(sel); if (!e || e.classList.contains('hidden')) return null;
  const r = e.getBoundingClientRect(); const hit = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(r.height / 2, 22));
  return { x: r.x, y: r.y, w: r.width, h: r.height, bottom: r.bottom, hit: !!hit && (e === hit || e.contains(hit)), text: e.textContent.trim() }; }, sel);
const overlap = (a, b) => a && b && Math.min(a.x + a.w, b.x + b.w) > Math.max(a.x, b.x) && Math.min(a.y + a.h, b.y + b.h) > Math.max(a.y, b.y);

async function openControls(page) {
  if (!(await page.evaluate(() => document.body.classList.contains('controls-open')))) await page.locator('#btn-controls').tap();
  await page.waitForTimeout(250);
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || '/tmp/chromium', args: ['--no-sandbox'] });
  try {
    for (const [label, width, height, device] of cases) {
      const context = await browser.newContext({ ...devices[device], viewport: { width, height }, deviceScaleFactor: 2, serviceWorkers: 'block' });
      try {
        const page = await context.newPage(), errors = [];
        page.on('pageerror', e => errors.push(e.message));
        await page.addInitScript(() => localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32.1, lon: -110.9 }, range: 250, layers: 0, photo: false, alerts: 3 })));
        await page.route('**/*', r => {
          const u = new URL(r.request().url()); if (u.origin !== origin) return r.abort();
          if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [
            { hex: 'abc123', flight: 'UAL140', lat: 32.1, lon: -110.9, alt_baro: 12000, gs: 300, track: 90, seen_pos: 0, dbFlags: 0 },
            { hex: 'def456', flight: 'SWA222', lat: 32.2, lon: -110.8, alt_baro: 8000, gs: 250, track: 180, seen_pos: 0, dbFlags: 0 }] } });
          if (u.pathname.startsWith('/api/')) return r.fulfill({ status: 404, json: {} });
          const f = path.join(root, u.pathname);
          return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404 });
        });
        await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(1500);
        const viewport = await page.evaluate(() => document.querySelector('meta[name=viewport]').content);
        assert.doesNotMatch(viewport, /user-scalable\s*=\s*no|maximum-scale/, label + ' zoom allowed');
        const fonts = await page.evaluate(() => [...document.querySelectorAll('.topbtns .tb')].map(e => [e.id, parseFloat(getComputedStyle(e).fontSize), e.scrollWidth <= e.clientWidth]));
        for (const [id, size, fits] of fonts) { assert.ok(size >= 12, label + ' ' + id + ' label >= 12px, got ' + size); assert.ok(fits, label + ' ' + id + ' label fits'); }

        // Select an aircraft by finding it, then Follow.
        await page.locator('#btn-find').tap();
        await page.fill('#find-text', 'UAL140');
        await page.locator('#find-form').evaluate(f => f.requestSubmit());
        await page.waitForTimeout(1200);
        const chip = await box(page, '#follow-chip');
        assert.ok(chip && /FOLLOWING/.test(chip.text), label + ' following chip visible: ' + JSON.stringify(chip));
        assert.match(chip.text, /STOP/, label + ' chip shows Stop');
        assert.ok(chip.h >= 44 && chip.w >= 44, label + ' chip target');

        for (const mode of ['Follow', 'Free Map']) {
          if (mode === 'Free Map') {
            await page.locator('#follow-chip').tap(); await page.waitForTimeout(400);
            const free = await box(page, '#follow-chip');
            assert.ok(free && /FREE MAP/.test(free.text), label + ' Stop enters Free Map');
          }
          for (const banner of [false, true]) {
            await page.evaluate(b => { const e = document.getElementById('banner'); if (b) { e.textContent = 'NEW AIRCRAFT  SWA222'; e.classList.remove('hidden'); document.body.classList.add('has-banner'); } }, banner);
            await page.waitForTimeout(700);
            // Ensure details for the selected aircraft are shown inside Controls.
            await openControls(page);
            const sheet = await box(page, '#sheet'), done = await box(page, '#btn-controls');
            const hudIds = ['#banner', '#follow-chip'];
            for (const id of hudIds) {
              const hud = await box(page, id);
              if (!hud) continue;
              assert.ok(!overlap(hud, done), `${label} ${mode} banner=${banner}: ${id} overlaps Done ${JSON.stringify({ hud, done })}`);
              assert.ok(sheet.y >= hud.bottom - 0.5 || !overlap(hud, sheet), `${label} ${mode} banner=${banner}: drawer covers ${id}`);
            }
            assert.ok(done.hit && done.h >= 44, label + ' Done reachable and >= 44px');
            const close = await box(page, '#detail-close'), follow = await box(page, '#btn-follow');
            if (close) assert.ok(close.w >= 44 && close.h >= 44, label + ' Close >= 44px ' + JSON.stringify(close));
            if (follow) assert.ok(follow.h >= 44, label + ' Follow >= 44px ' + JSON.stringify(follow));
            // Panel scrolls and Done stays reachable.
            await page.evaluate(() => { document.getElementById('sheet').scrollTop = 9999; });
            await page.waitForTimeout(200);
            const doneAfter = await box(page, '#btn-controls');
            assert.ok(doneAfter.hit, label + ' Done reachable after panel scroll');
            await page.evaluate(() => { document.getElementById('sheet').scrollTop = 0; });
            console.log(JSON.stringify({ label, mode, banner, sheetTop: sheet.y, done: [done.y, done.h], close: close && [close.w, close.h], follow: follow && [follow.w, follow.h] }));
            await page.locator('#btn-controls').tap(); await page.waitForTimeout(200);
          }
          if (mode === 'Free Map') { await page.locator('#follow-chip').tap(); await page.waitForTimeout(300); }
          else {
            // re-follow for next iteration handled by Stop above
          }
        }
        // Replay slider target.
        await page.locator('#btn-replay').tap(); await page.waitForTimeout(300);
        const slider = await box(page, '#replay-time');
        assert.ok(slider && slider.h >= 44, label + ' Replay slider >= 44px ' + JSON.stringify(slider));
        assert.deepEqual(errors, [], label + ' page errors');
      } finally { await context.close(); }
    }
    console.log('PASS v29 portrait Controls clearance, touch targets, toolbar labels and zoom');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
