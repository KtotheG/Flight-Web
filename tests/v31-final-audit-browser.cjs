'use strict';
/* v31 final-audit Chromium regression (Codex r4995446864): radar fallback provenance
 * must survive a full resource-timing buffer. The test records >260 resource entries
 * FIRST (buffer default is 250), then loads IEM/NOAA fallback radar tiles and checks the
 * status still reads "Radar fallback (IEM/NOAA) · observation time unverified"; when
 * RainViewer tiles return, the RainViewer frame time is shown again. Also checks the
 * blob: URLs used for header-aware radar loading are revoked (no leak).
 * Also checks, against a REAL local HTTP server (Playwright route fulfilment bypasses the
 * HTTP cache), that reloading a page whose IEM/NOAA fallback radar tiles (max-age=90) are
 * cached issues 0 extra server hits for those tiles and still labels them unverified from
 * the cached X-Radar-* headers.
 * Run: node tests/v31-final-audit-browser.cjs [web dir] */
const { chromium } = require('playwright');
const http = require('node:http');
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

// 4. Reload with cached fallback radar tiles: real HTTP server, browser HTTP cache honoured.
{
  const hits = [];
  const types = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json',
    '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon' };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const send = (status, type, body, headers = {}) => {
      res.writeHead(status, Object.assign({ 'Content-Type': type, 'Content-Length': body.length }, headers));
      res.end(body);
    };
    if (u.pathname === '/api/rainviewer') {
      const t = Math.floor(Date.now() / 1000) - 300;
      return send(200, 'application/json', Buffer.from(JSON.stringify({ radar: { past: [{ time: t, path: '/v2/radar/cccc0003' }] } })), { 'Cache-Control': 'no-store' });
    }
    if (u.pathname.startsWith('/tiles/rain/')) {
      hits.push(u.pathname);
      return send(200, 'image/png', PNG, { 'Cache-Control': 'public, max-age=90', 'X-Radar-Fallback': '1',
        'X-Radar-Source': 'iem-nexrad-n0q', 'X-Radar-Time': 'unverified', 'Server-Timing': 'radar-fallback' });
    }
    if (u.pathname === '/api/adsb') return send(200, 'application/json', Buffer.from(JSON.stringify({ now: Date.now(), ac: [] })), { 'X-Flight-Aircraft-Source': 'adsb.lol', 'Cache-Control': 'no-store' });
    if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return send(404, 'text/plain', Buffer.alloc(0), { 'Cache-Control': 'no-store' });
    const rel = u.pathname === '/' ? 'index.html' : decodeURIComponent(u.pathname).replace(/^\/+/, '');
    const f = path.join(root, rel);
    if (!f.startsWith(root) || !fs.existsSync(f) || !fs.statSync(f).isFile()) return send(404, 'text/plain', Buffer.alloc(0));
    return send(200, types[path.extname(f)] || 'application/octet-stream', fs.readFileSync(f), { 'Cache-Control': 'no-store' });
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const base = 'http://127.0.0.1:' + server.address().port;
  const ctx2 = await browser.newContext({ viewport: { width: 1024, height: 768 }, deviceScaleFactor: 2, serviceWorkers: 'block' });
  try {
    const p2 = await ctx2.newPage(), errs2 = [];
    p2.on('pageerror', e => errs2.push(e.message));
    await p2.addInitScript(() => {
      if (!localStorage.getItem('flight-web-settings-v1')) localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32, lon: -111 }, range: 100, photo: false }));
    });
    const status2 = () => p2.evaluate(() => document.getElementById('weather-data-status').textContent);
    const settle = async () => {
      for (let i = 0; i < 40; i++) {
        await p2.waitForTimeout(250);
        const txt = await status2();
        if (txt.includes('Radar fallback') || /Radar \d\d:\d\dZ/.test(txt)) break;
      }
      let last = -1, stable = 0;
      for (let i = 0; i < 40 && stable < 6; i++) {
        await p2.waitForTimeout(250);
        if (hits.length === last) stable++; else { stable = 0; last = hits.length; }
      }
      return status2();
    };
    await p2.goto(base + '/index.html', { waitUntil: 'domcontentloaded' });
    await p2.waitForTimeout(1500);
    await p2.click('#btn-wx');
    const first = await settle();
    const firstHits = hits.length, firstUrls = new Set(hits).size;
    assert.ok(firstHits > 0, 'fallback radar tiles fetched from the real server on first load');
    assert.ok(first.includes(FALLBACK_TEXT), 'fallback radar labelled unverified on first load: ' + first);

    await p2.reload({ waitUntil: 'domcontentloaded' });
    await p2.waitForTimeout(1500);
    await p2.click('#btn-wx'); // the radar toggle is not persisted across reloads
    const second = await settle();
    const extra = hits.length - firstHits;
    assert.equal(extra, 0, 'reload with cached fallback radar tiles (max-age=90) issues 0 extra server hits, got ' + extra +
      ' (first load ' + firstHits + ' hits / ' + firstUrls + ' tiles)');
    assert.ok(second.includes(FALLBACK_TEXT), 'cached fallback radar tiles still labelled unverified from cached X-Radar-* headers: ' + second);
    assert.doesNotMatch(second, /Radar \d\d:\d\dZ/, 'cached fallback radar never shows the RainViewer frame time: ' + second);
    assert.deepEqual(errs2, []);
    console.log('PASS reload uses cached fallback radar tiles: first load ' + firstHits + ' server hits, reload ' + extra + ' extra hits; ' + second);
  } finally {
    await ctx2.close();
    await new Promise(ok => server.close(ok));
  }
}
    await context.close();
  } finally {
    await browser.close();
  }
})().catch(err => { console.error(err); process.exit(1); });
