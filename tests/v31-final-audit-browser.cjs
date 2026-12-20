'use strict';
/* v31 final-audit Chromium regression (Codex r4995446864): radar fallback provenance
 * must survive a full resource-timing buffer. The test records >260 resource entries
 * FIRST (buffer default is 250), then loads IEM/NOAA fallback radar tiles and checks the
 * status still reads "Radar fallback (IEM/NOAA) · observation time unverified"; when
 * RainViewer tiles return, the RainViewer frame time is shown again. Also checks the
 * blob: URLs used for header-aware radar loading are revoked (no leak).
 * Run: node tests/v31-final-audit-browser.cjs [web dir] */
const { chromium } = require('playwright');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../web'));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC', 'base64');
const FALLBACK_TEXT = 'Radar fallback (IEM/NOAA) · observation time unverified';

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || '/usr/bin/chromium', args: ['--no-sandbox'] });
  try {
    const origin = 'https://v31-final-radar.test';
    const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, deviceScaleFactor: 2, serviceWorkers: 'block' });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', e => errors.push(e.message));
    let fallback = true, framePath = '/v2/radar/aaaa0001';
    const radarRequests = [];
    await page.addInitScript(() => {
      localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32, lon: -111 }, range: 100, photo: false }));
      window.__liveBlobUrls = 0;
      const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL), live = new Set();
      URL.createObjectURL = obj => { const u = create(obj); live.add(u); window.__liveBlobUrls = live.size; return u; };
      URL.revokeObjectURL = u => { live.delete(u); window.__liveBlobUrls = live.size; return revoke(u); };
    });
    await page.route('**/*', async r => {
      const u = new URL(r.request().url());
      if (u.origin !== origin) return r.abort();
      if (u.pathname.startsWith('/fill/')) return r.fulfill({ status: 200, contentType: 'text/plain', body: 'x' });
      if (u.pathname === '/api/rainviewer') {
        const t = Math.floor(Date.now() / 1000) - 300;
        return r.fulfill({ json: { radar: { past: [{ time: t, path: framePath }] } } });
      }
      if (u.pathname.startsWith('/tiles/rain/')) {
        radarRequests.push({ url: u.pathname, fallback });
        const headers = fallback ? { 'X-Radar-Fallback': '1', 'X-Radar-Source': 'iem-nexrad-n0q', 'X-Radar-Time': 'unverified',
          'Access-Control-Expose-Headers': 'X-Radar-Fallback, X-Radar-Source, X-Radar-Time', 'Server-Timing': 'radar-fallback' } : {};
        return r.fulfill({ status: 200, contentType: 'image/png', headers, body: PNG });
      }
      if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } });
      if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
      const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
      return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
    });
    await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1500);

    // 1. Fill the resource-timing buffer with >260 entries before any radar tile loads.
    await page.evaluate(async () => {
      const jobs = [];
      for (let i = 0; i < 300; i++) jobs.push(fetch('/fill/' + i, { cache: 'no-store' }).then(r => r.text()));
      await Promise.all(jobs);
    });
    await page.waitForTimeout(300);
    const buffer = await page.evaluate(() => ({
      total: performance.getEntriesByType('resource').length,
      fills: performance.getEntriesByType('resource').filter(e => e.name.includes('/fill/')).length,
    }));
    assert.ok(buffer.total >= 250, 'resource-timing buffer is full: ' + JSON.stringify(buffer));

    // 2. Load fallback radar tiles after the buffer filled.
    await page.click('#btn-wx');
    const status = () => page.evaluate(() => document.getElementById('weather-data-status').textContent);
    let text = '';
    for (let i = 0; i < 40; i++) {
      await page.waitForTimeout(250);
      text = await status();
      if (text.includes('Radar fallback') || /Radar \d\d:\d\dZ/.test(text)) break;
    }
    await page.waitForTimeout(1500);
    text = await status();
    const radarTiming = await page.evaluate(() => performance.getEntriesByType('resource').filter(e => e.name.includes('/tiles/rain/')).length);
    assert.ok(radarRequests.some(q => q.fallback), 'fallback radar tiles requested');
    assert.equal(radarTiming, 0, 'precondition: radar tile requests are NOT recorded once the 250-entry buffer is full');
    assert.ok(text.includes(FALLBACK_TEXT), 'fallback radar labelled unverified after >250 resource entries: ' + text);
    assert.doesNotMatch(text, /Radar \d\d:\d\dZ/, 'fallback radar never shows the RainViewer frame time: ' + text);
    const liveAfterFallback = await page.evaluate(() => window.__liveBlobUrls);
    assert.equal(liveAfterFallback, 0, 'radar blob: URLs revoked after decode, live=' + liveAfterFallback);
    console.log('PASS fallback radar after full timing buffer (' + buffer.total + ' entries, ' + radarTiming + ' radar timing entries): ' + text);

    // 3. RainViewer recovers on a new frame: normal frame-time label returns.
    fallback = false; framePath = '/v2/radar/bbbb0002';
    // Reload for a fresh /api/rainviewer lookup (its client cache is 5 min); the buffer is
    // refilled below before radar is enabled again.
    const before = radarRequests.length;
    // Reload keeps things deterministic: the buffer is refilled before radar is enabled again.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1500);
    await page.evaluate(async () => {
      const jobs = [];
      for (let i = 0; i < 300; i++) jobs.push(fetch('/fill/r' + i, { cache: 'no-store' }).then(r => r.text()));
      await Promise.all(jobs);
    });
    await page.click('#btn-wx');
    for (let i = 0; i < 40; i++) {
      await page.waitForTimeout(250);
      text = await status();
      if (/Radar \d\d:\d\dZ/.test(text) || text.includes('Radar fallback')) break;
    }
    await page.waitForTimeout(1500);
    text = await status();
    assert.ok(radarRequests.slice(before).some(q => !q.fallback && q.url.includes('bbbb0002')), 'RainViewer frame tiles requested');
    assert.match(text, /Radar \d\d:\d\dZ/, 'RainViewer tiles show the RainViewer frame time: ' + text);
    assert.ok(!text.includes('observation time unverified'), 'RainViewer tiles are not marked unverified: ' + text);
    assert.equal(await page.evaluate(() => window.__liveBlobUrls), 0, 'radar blob: URLs revoked after decode');
    assert.deepEqual(errors, []);
    console.log('PASS RainViewer frame label restored: ' + text);
    await context.close();
  } finally {
    await browser.close();
  }
})().catch(err => { console.error(err); process.exit(1); });
