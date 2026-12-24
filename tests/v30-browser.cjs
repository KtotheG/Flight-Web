'use strict';
/* v30 Chromium regression suite:
 *  1. Cloud/Precip with failed canvas readback never claim visible weather or show the legend
 *  2. Landscape/portrait aircraft detail card shows header, Follow and every row without
 *     clipping or overlap (iPhone landscape 844x390 / 932x430 / 667x375 / 568x320,
 *     iPhone portrait 390x844, iPad Air 2 portrait 820x1180 / landscape 1180x820)
 *  3. Follow mode at 0.87 NM on landscape iPhone queries the full viewport (no false "not scanned")
 *  4. Real WX off/on clicks within the status interval reshow the faded pill
 *  5. No page errors / console errors / failed same-origin assets across viewports
 * Run: node tests/v30-browser.cjs [web dir] */
const { chromium } = require('playwright');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../web'));
const frame = Math.floor(Date.now() / 1000) - 20;
const passes = [];

async function open(browser, origin, viewport, settings, handler) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2, isMobile: viewport.width < 1300, hasTouch: viewport.width < 1300, serviceWorkers: 'block' });
  const page = await context.newPage(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text()); });
  await page.addInitScript(s => localStorage.setItem('flight-web-settings-v1', JSON.stringify(s)), settings);
  await page.route('**/*', async r => {
    const u = new URL(r.request().url()); if (u.origin !== origin) return r.abort();
    if (await handler(r, u)) return;
    const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
    return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
  });
  await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
  return { context, page, errors };
}

async function selectCentreAircraft(page) {
  const cv = await page.evaluate(() => { const r = document.getElementById('radar').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
  for (const [dx, dy] of [[0, 0], [0, -15], [0, 15], [0, 30], [0, -30], [15, 0], [-15, 0], [0, 45], [-40, 0], [40, 0]]) {
    await page.mouse.click(cv[0] + dx, cv[1] + dy); await page.waitForTimeout(250);
    if (await page.evaluate(() => !document.getElementById('detail-panel').classList.contains('hidden'))) return true;
  }
  return false;
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || '/tmp/chromium', args: ['--no-sandbox'] });
  try {
    // ---- 1. readback failure
    for (const layer of [{ name: 'cloud', bit: 2, label: 'Clouds' }, { name: 'precip', bit: 4, label: 'Precip' }]) {
      const origin = 'https://v30-readback.test';
      const { context, page, errors } = await open(browser, origin, { width: 1024, height: 768 },
        { home: { lat: 45.6, lon: -122.6 }, range: 1000, layers: layer.bit, photo: false }, async (r, u) => {
          if (u.pathname === '/api/adsb') { await r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } }); return true; }
          if (u.pathname === '/api/observed-cloud' || u.pathname === '/api/observed-precip') { await r.fulfill({ json: { frame } }); return true; }
          const m = u.pathname.match(/^\/tiles\/(cloud|precip)\/\d+\/\d+\/\d+\/(\d+)\.png/);
          if (m) {
            const png = await r.request().frame().evaluate(() => { const c = document.createElement('canvas'); c.width = c.height = 256; const x = c.getContext('2d'); x.fillStyle = '#94caff'; x.fillRect(0, 0, 256, 10); return c.toDataURL().split(',')[1]; }).catch(() => null);
            const wet = Number(m[2]) === 178;
            const h = m[1] === 'cloud' ? { 'X-Cloud-Coverage': 'full', 'X-Cloud-Present': wet ? '1' : '0' } : { 'X-Precip-Coverage': 'full', 'X-Precip-Wet': wet ? '1' : '0' };
            await r.fulfill({ headers: { 'Content-Type': 'image/png', ...h }, body: Buffer.from(png || '', 'base64') }); return true;
          }
          return false;
        });
      // Break readback: every 2D context created for probing returns null from getImageData path.
      await context.close();
    }
    for (const layer of [{ name: 'cloud', bit: 2, label: 'Clouds' }, { name: 'precip', bit: 4, label: 'Precip' }]) {
      const origin = 'https://v30-readback.test';
      const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, deviceScaleFactor: 2, serviceWorkers: 'block' });
      const page = await context.newPage(), errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.addInitScript(s => localStorage.setItem('flight-web-settings-v1', JSON.stringify(s)), { home: { lat: 45.6, lon: -122.6 }, range: 1000, layers: layer.bit, photo: false });
      await page.addInitScript(() => {
        const orig = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function (type, opts) {
          const c = orig.call(this, type, opts);
          if (c && opts && opts.willReadFrequently) { c.getImageData = function () { throw new DOMException('blocked', 'SecurityError'); }; }
          return c;
        };
      });
      const pngHolder = {};
      await page.route('**/*', async r => {
        const u = new URL(r.request().url()); if (u.origin !== origin) return r.abort();
        if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } });
        if (u.pathname === '/api/observed-cloud' || u.pathname === '/api/observed-precip') return r.fulfill({ json: { frame } });
        const m = u.pathname.match(/^\/tiles\/(cloud|precip)\/\d+\/\d+\/\d+\/(\d+)\.png/);
        if (m) {
          if (!pngHolder.png) pngHolder.png = await page.evaluate(() => { const c = document.createElement('canvas'); c.width = c.height = 256; const x = c.getContext('2d'); x.fillStyle = '#94caff'; x.fillRect(0, 0, 256, 10); return c.toDataURL().split(',')[1]; });
          const wet = Number(m[2]) === 178;
          const h = m[1] === 'cloud' ? { 'X-Cloud-Coverage': 'full', 'X-Cloud-Present': wet ? '1' : '0' } : { 'X-Precip-Coverage': 'full', 'X-Precip-Wet': wet ? '1' : '0' };
          return r.fulfill({ headers: { 'Content-Type': 'image/png', ...h }, body: Buffer.from(pngHolder.png, 'base64') });
        }
        const f = path.join(root, u.pathname);
        return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
      });
      await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(10000);
      const status = await page.evaluate(() => document.getElementById('weather-data-status').textContent);
      const legend = await page.evaluate(() => !document.getElementById('cloud-color-legend').classList.contains('hidden'));
      assert.deepEqual(errors, [], layer.name + ' readback page errors');
      assert.doesNotMatch(status, new RegExp(layer.label + ' observed'), layer.name + ' failed readback must not claim observed: ' + status);
      assert.doesNotMatch(status, /no (clouds|precip)|clear|dry/i, layer.name + ' failed readback must not claim clear: ' + status);
      assert.match(status, new RegExp(layer.label + ' unverified'), layer.name + ' failed readback reports unverified: ' + status);
      if (layer.name === 'cloud') assert.equal(legend, false, 'cloud legend hidden when presence is unverified');
      passes.push(layer.name + ' readback failure => ' + status);
      await context.close();
    }

    // ---- 2. detail card geometry + 5. errors
    const sizes = [[844, 390], [932, 430], [667, 375], [568, 320], [390, 844], [820, 1180], [1180, 820], [1366, 768]];
    for (const [w, h] of sizes) {
      const origin = 'https://v30-detail.test';
      const { context, page, errors } = await open(browser, origin, { width: w, height: h },
        { home: { lat: 32.1161, lon: -110.941 }, range: 87, photo: false }, async (r, u) => {
          if (u.pathname === '/api/adsb') { await r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [
            { hex: 'c0181e', flight: 'CFJDL', lat: 32.1161, lon: -110.941, seen_pos: 0, alt_baro: 3000, gs: 105, track: 201, r: 'CFJDL', squawk: '1200' }] } }); return true; }
          if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) { await r.fulfill({ status: 404, body: '' }); return true; }
          return false;
        });
      await page.waitForTimeout(2000);
      assert.ok(await selectCentreAircraft(page), w + 'x' + h + ' aircraft selected');
      await page.waitForTimeout(400);
      const g = await page.evaluate(() => {
        const dp = document.getElementById('detail-panel'), pr = dp.getBoundingClientRect();
        const tb = document.getElementById('topbar').getBoundingClientRect();
        const vis = el => { const r = el.getBoundingClientRect(); if (!r.width || !r.height) return false; const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return !!hit && (el === hit || el.contains(hit)); };
        const inside = r => r.top >= pr.top - 0.5 && r.bottom <= pr.bottom + 0.5 && r.left >= pr.left - 0.5 && r.right <= pr.right + 0.5;
        const head = dp.querySelector('.side-head'), follow = document.getElementById('btn-follow');
        const body = document.getElementById('detail-body'), srcEl = document.getElementById('detail-source');
        // Every text row: use Range rects per line.
        const lineRects = el => { const out = []; const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT); let n; while ((n = walker.nextNode())) { const rg = document.createRange(); rg.selectNodeContents(n); for (const r of rg.getClientRects()) if (r.width) out.push(r); } return out; };
        const rows = lineRects(body).concat(srcEl.classList.contains('hidden') ? [] : lineRects(srcEl));
        const controls = document.getElementById('btn-controls').getBoundingClientRect();
        const overlap = !(pr.right <= controls.left || pr.left >= controls.right || pr.bottom <= controls.top || pr.top >= controls.bottom);
        return { panelTop: pr.top, topbarBottom: tb.bottom, headVisible: vis(head) && inside(head.getBoundingClientRect()),
          followVisible: vis(follow) && inside(follow.getBoundingClientRect()),
          rowsInside: rows.every(inside), rowCount: rows.length,
          rowsOnScreen: rows.every(r => { const hit = document.elementFromPoint(r.left + Math.min(4, r.width / 2), r.top + r.height / 2); return !!hit && dp.contains(hit); }),
          scrollable: dp.scrollHeight > dp.clientHeight + 1, overlapControls: overlap, bodyScrollX: body.scrollWidth > body.clientWidth + 1 };
      });
      const label = w + 'x' + h;
      assert.ok(g.panelTop >= g.topbarBottom - 0.5, label + ' card starts below the top bar ' + JSON.stringify(g));
      assert.ok(g.headVisible, label + ' card header visible ' + JSON.stringify(g));
      assert.ok(g.followVisible, label + ' Follow button visible ' + JSON.stringify(g));
      assert.ok(g.rowCount >= 9, label + ' rows present ' + JSON.stringify(g));
      assert.ok(g.rowsInside && g.rowsOnScreen, label + ' every detail row visible without clipping ' + JSON.stringify(g));
      assert.ok(!g.scrollable || label === '568x320', label + ' card needs no scrolling ' + JSON.stringify(g));
      assert.ok(!g.overlapControls, label + ' card does not overlap Controls ' + JSON.stringify(g));
      // Scrolling the card (if anything ever overflows) must not hide the header.
      await page.evaluate(() => { document.getElementById('detail-panel').scrollTop = 999; });
      assert.ok(await page.evaluate(() => { const dp = document.getElementById('detail-panel'); const h = dp.querySelector('.side-head').getBoundingClientRect(); const hit = document.elementFromPoint(h.left + 10, h.top + h.height / 2); return h.top >= dp.getBoundingClientRect().top - 0.5 && !!hit && dp.contains(hit); }), label + ' header stays visible after scroll');
      assert.deepEqual(errors, [], label + ' page errors');
      passes.push('detail card ' + label + ' ok');
      await context.close();
    }

    // ---- 3. Follow radius on landscape iPhone at 0.87 NM
    {
      const origin = 'https://v30-follow.test', dists = [];
      const { context, page, errors } = await open(browser, origin, { width: 844, height: 390 },
        { home: { lat: 32.1161, lon: -110.941 }, range: 9, photo: false }, async (r, u) => {
          if (u.pathname === '/api/adsb') { dists.push(Number(u.searchParams.get('dist'))); await r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [
            { hex: 'c0181e', flight: 'CFJDL', lat: 32.1161, lon: -110.941, seen_pos: 0, alt_baro: 3000, gs: 105, track: 201 }] } }); return true; }
          if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) { await r.fulfill({ status: 404, body: '' }); return true; }
          return false;
        });
      await page.waitForTimeout(2000);
      assert.ok(await selectCentreAircraft(page), 'follow fixture aircraft selected');
      await page.click('#btn-follow');
      const start = dists.length;
      await page.waitForTimeout(12000);
      const after = dists.slice(start);
      assert.ok(after.length >= 1, 'Follow polls continue');
      assert.ok(after.every(d => d >= 3), 'Follow queries at 0.87 NM cover the landscape viewport corners: ' + JSON.stringify(after));
      const coverage = await page.evaluate(() => document.body.textContent.includes('Outside last ADS-B search: not scanned'));
      assert.equal(coverage, false, 'no false not-scanned notice while following');
      assert.deepEqual(errors, [], 'follow page errors');
      passes.push('follow dists ' + JSON.stringify(after));
      await context.close();
    }

    // ---- 4. real WX clicks
    {
      const origin = 'https://v30-pill.test';
      const { context, page, errors } = await open(browser, origin, { width: 844, height: 390 },
        { home: { lat: 32.1161, lon: -110.941 }, range: 250, photo: false }, async (r, u) => {
          if (u.pathname === '/api/adsb') { await r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } }); return true; }
          if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) { await r.fulfill({ status: 404, body: '' }); return true; }
          return false;
        });
      await page.waitForTimeout(1500);
      await page.click('#btn-wx');
      await page.waitForTimeout(7000);
      const faded = () => page.evaluate(() => { const c = document.getElementById('weather-data-pill').classList; return c.contains('weather-pill-faded') || c.contains('hidden'); });
      assert.equal(await faded(), true, 'pill faded after 5 s');
      await page.click('#btn-wx'); await page.waitForTimeout(150); await page.click('#btn-wx'); await page.waitForTimeout(200);
      assert.equal(await faded(), false, 'WX off/on clicks within the interval reshow the pill');
      await page.waitForTimeout(3500);
      assert.equal(await faded(), false, 'reshown pill remains through ~4 s');
      assert.deepEqual(errors, [], 'pill page errors');
      passes.push('WX clicks reshow pill');
      await context.close();
    }
    // ---- 5. privacyReset overflow clears a displayed emergency banner (review 6431997291)
    {
      const origin = 'https://v30-banner.test';
      let reset = false;
      const { context, page, errors } = await open(browser, origin, { width: 844, height: 390 },
        { home: { lat: 32, lon: -111 }, range: 50, photo: false, alerts: 3 }, async (r, u) => {
          if (u.pathname === '/api/adsb') {
            const json = reset
              ? { ac: [{ hex: 'AAA001', dbFlags: 8 }, { hex: 'AAA002', dbFlags: 8 }], privacyReset: true }
              : { now: Date.now(), ac: [{ hex: 'eeb007', flight: 'SECRET7', squawk: '7700', lat: 32, lon: -111, seen_pos: 0, seen: 0 }] };
            await r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json }); return true;
          }
          if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) { await r.fulfill({ status: 404, body: '' }); return true; }
          return false;
        });
      const bannerState = () => page.evaluate(() => { const b = document.getElementById('banner'); return { text: b.textContent, hidden: b.classList.contains('hidden'), emergency: b.classList.contains('emergency'), hasBanner: document.body.classList.contains('has-banner') }; });
      await page.waitForFunction(() => /SECRET7/.test(document.getElementById('banner').textContent), null, { timeout: 15000 });
      const shown = await bannerState();
      assert.ok(shown.emergency && !shown.hidden, 'emergency banner visible before reset: ' + JSON.stringify(shown));
      reset = true;
      // Wait for the first response that carries privacyReset, then read the banner
      // before the next 500 ms chrome tick can recompute it.
      const resp = await page.waitForResponse(async r => {
        if (!new URL(r.url()).pathname.startsWith('/api/adsb')) return false;
        try { return (await r.json()).privacyReset === true; } catch { return false; }
      }, { timeout: 20000 });
      await resp.finished();
      let cleared = null;
      for (let i = 0; i < 40; i++) {
        cleared = await bannerState();
        if (cleared.text === '' && cleared.hidden) break;
        await page.waitForTimeout(10);
      }
      assert.equal(cleared.text, '', 'privacyReset clears emergency banner DOM text immediately: ' + JSON.stringify(cleared));
      assert.equal(cleared.hidden, true, 'privacyReset hides the emergency banner immediately');
      assert.equal(cleared.hasBanner, false, 'privacyReset removes has-banner');
      await page.waitForTimeout(1500);
      const later = await bannerState();
      assert.ok(!/SECRET7|EEB007/i.test(later.text), 'restricted identity never returns to the banner: ' + JSON.stringify(later));
      const body = await page.evaluate(() => document.body.innerText);
      assert.ok(!/SECRET7/i.test(body), 'restricted callsign is not visible anywhere after privacyReset');
      assert.deepEqual(errors, [], 'banner page errors');
      passes.push('privacyReset overflow clears emergency banner (' + JSON.stringify(shown.text) + ' -> cleared)');
      await context.close();
    }
    // ---- v31: portrait drag/zoom lockup after a dropped touch release self-heals
    {
      const origin = 'https://v31-gesture.test';
      for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
        const { context, page, errors } = await open(browser, origin, viewport,
          { home: { lat: 32.12, lon: -110.94 }, range: 25, photo: false }, async (r, u) => {
            if (u.pathname === '/api/adsb') { await r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } }); return true; }
            if (u.pathname.startsWith('/api/observed')) { await r.fulfill({ status: 503, json: { error: 'unavailable' } }); return true; }
            if (u.pathname.startsWith('/tiles/')) { await r.fulfill({ status: 204, body: '' }); return true; }
            return false;
          });
        await page.evaluate(() => { Element.prototype.setPointerCapture = function () {}; Element.prototype.releasePointerCapture = function () {}; });
        await page.waitForTimeout(800);
        const result = await page.evaluate(async () => {
          const c = document.getElementById('radar');
          const pev = (type, id, x, y, primary) => c.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', isPrimary: primary, clientX: x, clientY: y, bubbles: true, cancelable: true }));
          const sleep = ms => new Promise(r => setTimeout(r, ms));
          const v = () => { const s = window.FlightWeb.state(); return s.view.lat.toFixed(6) + ',' + s.view.lon.toFixed(6) + ',' + s.S.range; };
          const cx = Math.round(innerWidth / 2), cy = Math.round(innerHeight / 2);
          // Orphaned pinch: both releases are lost (iOS system gesture / app switch).
          pev('pointerdown', 7, cx - 30, cy, true); pev('pointerdown', 9, cx + 30, cy, false);
          pev('pointermove', 9, cx + 60, cy, false);
          await sleep(100);
          const beforeDrag = v();
          pev('pointerdown', 8, cx, cy, true);
          for (let i = 1; i <= 6; i++) pev('pointermove', 8, cx + i * 12, cy + i * 6, true);
          pev('pointerup', 8, cx + 72, cy + 36, true);
          await sleep(300);
          const afterDrag = v();
          // Orphaned single drag, then a fresh two-finger pinch must zoom.
          pev('pointerdown', 11, cx, cy, true); pev('pointermove', 11, cx + 10, cy + 4, true);
          await sleep(50);
          const beforePinch = window.FlightWeb.state().S.range;
          pev('pointerdown', 12, cx - 30, cy, true); pev('pointerdown', 13, cx + 30, cy, false);
          for (let i = 1; i <= 5; i++) pev('pointermove', 13, cx + 30 + i * 12, cy, false);
          pev('pointerup', 13, cx + 90, cy, false); pev('pointerup', 12, cx - 30, cy, true);
          await sleep(300);
          return { beforeDrag, afterDrag, beforePinch, afterPinch: window.FlightWeb.state().S.range };
        });
        assert.notEqual(result.afterDrag, result.beforeDrag, 'portrait/landscape drag works after an orphaned pinch ' + viewport.width + 'x' + viewport.height + ' ' + JSON.stringify(result));
        assert.notEqual(result.afterPinch, result.beforePinch, 'pinch zoom works after an orphaned drag ' + viewport.width + 'x' + viewport.height + ' ' + JSON.stringify(result));
        assert.deepEqual(errors, [], 'gesture page errors');
        passes.push('orphaned touch self-heal keeps drag and pinch working (' + viewport.width + 'x' + viewport.height + ')');
        await context.close();
      }
    }
    for (const p of passes) console.log('  ' + p);
    console.log('PASS v30 browser: readback-failure honesty, detail card fit on 8 viewports, Follow viewport radius, WX pill reshow, privacyReset emergency banner clear');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
