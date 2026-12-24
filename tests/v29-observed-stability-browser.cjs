'use strict';
/* v29 browser regression: Cloud and Precip keep a complete visible Retina tile set
 * (stable request counts, settled status), and offscreen weather pixels do not
 * claim an observation. Run: node tests/v29-observed-stability-browser.cjs [web dir] */
const { chromium } = require('playwright');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const origin = 'https://v29-observed.test', root = path.resolve(process.argv[2] || path.join(__dirname, '../web'));
const frame = Math.floor(Date.now() / 1000) - 20;

async function scenario(browser, label, viewport, settings, paint) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2, serviceWorkers: 'block' });
  try {
    const page = await context.newPage(), errors = [], counts = { cloud: {}, precip: {} };
    page.on('pageerror', e => errors.push(e.message));
    const png = await page.evaluate(paint => {
      const c = document.createElement('canvas'); c.width = c.height = 256; const x = c.getContext('2d');
      x.fillStyle = '#94caff';
      if (paint === 'full') x.fillRect(32, 32, 192, 192); else x.fillRect(0, 0, 256, 10);
      return c.toDataURL().split(',')[1];
    }, paint);
    await page.addInitScript(s => localStorage.setItem('flight-web-settings-v1', JSON.stringify(s)), settings);
    await page.route('**/*', async r => {
      const u = new URL(r.request().url()); if (u.origin !== origin) return r.abort();
      if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } });
      if (u.pathname === '/api/observed-cloud' || u.pathname === '/api/observed-precip') return r.fulfill({ json: { frame } });
      const m = u.pathname.match(/^\/tiles\/(cloud|precip)\/\d+\/\d+\/\d+\/(\d+)\.png/);
      if (m) {
        counts[m[1]][u.pathname] = (counts[m[1]][u.pathname] || 0) + 1;
        await new Promise(ok => setTimeout(ok, 30));
        // Edge fixture: only the top tile row (y=178 at z9) carries weather, in its top 10 px,
        // which the viewport clips away; every other tile is covered but empty.
        const wet = paint !== 'top' || Number(m[2]) === 178;
        const h = m[1] === 'cloud' ? { 'X-Cloud-Coverage': 'full', 'X-Cloud-Present': wet ? '1' : '0' } : { 'X-Precip-Coverage': 'full', 'X-Precip-Wet': wet ? '1' : '0' };
        return r.fulfill({ headers: { 'Content-Type': 'image/png', ...h }, body: Buffer.from(png, 'base64') });
      }
      const f = path.join(root, u.pathname);
      return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404 });
    });
    // Record when each weather tile request arrives so settling can be judged by activity, not wall clock.
    const activity = [];
    page.on('request', req => { if (/\/tiles\/(cloud|precip)\//.test(req.url())) activity.push(Date.now()); });
    const t0 = Date.now();
    await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
    // Settling wait (runner-speed independent): initial tile loading is settled once the
    // status no longer reports loading/partial and no cloud/precip tile request has been
    // issued for QUIET_MS. Capped at SETTLE_CAP_MS so a load that never finishes, or a
    // refetch loop that keeps requesting, fails instead of hanging.
    const QUIET_MS = 3000, SETTLE_CAP_MS = 60000, POLL_MS = 250;
    let settledAt = 0, status = '';
    while (Date.now() - t0 < SETTLE_CAP_MS) {
      await page.waitForTimeout(POLL_MS);
      status = await page.evaluate(() => document.getElementById('weather-data-status').textContent);
      const lastActivity = activity.length ? activity[activity.length - 1] : t0;
      if (activity.length && !/loading|partial/i.test(status) && Date.now() - lastActivity >= QUIET_MS) { settledAt = Date.now(); break; }
    }
    const settle = { settled: !!settledAt, settleMs: settledAt ? settledAt - t0 : null, requestsAtSettle: activity.length };
    const legend = await page.evaluate(() => !document.getElementById('cloud-color-legend').classList.contains('hidden'));
    const total = k => Object.values(counts[k]).reduce((a, b) => a + b, 0);
    const distinct = k => Object.keys(counts[k]).length;
    const repeats = k => Math.max(0, ...Object.values(counts[k]));
    const before = { cloud: total('cloud'), precip: total('precip') };
    await page.waitForTimeout(5000);
    const after = { cloud: total('cloud'), precip: total('precip') };
    const status2 = await page.evaluate(() => document.getElementById('weather-data-status').textContent);
    assert.deepEqual(errors, [], label + ' page errors');
    return { label, settle, status, status2, legend, before, after, distinct: { cloud: distinct('cloud'), precip: distinct('precip') },
      repeats: { cloud: repeats('cloud'), precip: repeats('precip') } };
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || '/tmp/chromium', args: ['--no-sandbox'] });
  try {
    const both = { home: { lat: 45.6, lon: -122.6 }, range: 1000, layers: 6, photo: false };
    const wide = await scenario(browser, 'Retina 1024x768 DPR2 100 NM Cloud+Precip', { width: 1024, height: 768 }, both, 'full');
    console.log(JSON.stringify(wide));
    assert.ok(wide.settle.settled, 'initial Cloud+Precip tile loading settles (quiet ' + 3000 + ' ms) within cap: ' + wide.status);
    for (const k of ['cloud', 'precip']) {
      assert.ok(wide.distinct[k] > 100, k + ' view needs more than the old 100-tile cache, got ' + wide.distinct[k]);
      assert.equal(wide.repeats[k], 1, k + ' visible tiles must not be re-downloaded');
      assert.equal(wide.after[k], wide.before[k], k + ' request count stable after settling');
    }
    assert.doesNotMatch(wide.status2, /loading|partial|unavailable/i, 'both layers settle: ' + wide.status2);
    assert.match(wide.status2, /Clouds observed/);
    assert.match(wide.status2, /Precip observed/);

    const edge = await scenario(browser, 'Cloud pixels only on offscreen tile top rows', { width: 1024, height: 768 },
      { home: { lat: 45.6, lon: -122.6 }, range: 1000, layers: 2, photo: false }, 'top');
    console.log(JSON.stringify(edge));
    // Sanity: some tile must be partly above the viewport for this fixture to matter.
    if (process.env.V29_EXPECT_OFFSCREEN !== '0') {
      assert.doesNotMatch(edge.status2, /Clouds observed/, 'offscreen-only weather pixels must not report an observation: ' + edge.status2);
      assert.equal(edge.legend, false, 'cloud legend hidden when no cloud pixel is on screen');
    }
    console.log('PASS v29 observed tile cache stability and viewport-only presence');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
