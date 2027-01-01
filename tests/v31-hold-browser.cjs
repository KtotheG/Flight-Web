'use strict';
/* v31 HOLD Chromium regressions (Codex comment 7894898848 + audit lows):
 *  UI (#3, #4, #5): privacyReset applied before any /api/route lookup; an unpositioned
 *     dbFlags 8 aircraft row is a detection; PIA123 gets a route lookup, PIA does not.
 *  Relay over HTTP from Chromium (#1, #2, #6, #7) against the local server with stubbed upstreams.
 * Run: node tests/v31-hold-browser.cjs [web dir] */
const { chromium } = require('playwright');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { spawn } = require('node:child_process');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../web'));
const passes = [];

async function open(browser, origin, handler) {
  const context = await browser.newContext({ viewport: { width: 1024, height: 768 }, serviceWorkers: 'block' });
  const page = await context.newPage(), errors = [], routes = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', r => { if (new URL(r.url()).pathname === '/api/route') routes.push(r.url()); });
  await page.addInitScript(() => localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32, lon: -111 }, range: 50, photo: false })));
  await page.route('**/*', async r => {
    const u = new URL(r.request().url()); if (u.origin !== origin) return r.abort();
    if (await handler(r, u)) return;
    const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
    return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
  });
  await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
  return { context, page, errors, routes };
}
async function selectCentreAircraft(page) {
  const cv = await page.evaluate(() => { const r = document.getElementById('radar').getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
  for (const [dx, dy] of [[0, 0], [0, -15], [0, 15], [0, 30], [0, -30], [15, 0], [-15, 0], [0, 45], [-40, 0], [40, 0]]) {
    await page.mouse.click(cv[0] + dx, cv[1] + dy); await page.waitForTimeout(250);
    if (await page.evaluate(() => !document.getElementById('detail-panel').classList.contains('hidden'))) return true;
  }
  return false;
}
const text = (page, id) => page.evaluate(i => document.getElementById(i).textContent, id);

function startServer() {
  return new Promise((resolve, reject) => {
    const py = process.env.PYTHON || path.join(__dirname, '../../.venv-tests/bin/python');
    const child = spawn(fs.existsSync(py) ? py : 'python3', [path.join(__dirname, 'v31_hold_server_helper.py')], { cwd: path.join(__dirname, '..') });
    let out = '';
    child.stdout.on('data', d => { out += d; if (out.includes('\n')) resolve({ child, port: Number(out.split('\n')[0]) }); });
    child.on('error', reject);
    setTimeout(() => reject(new Error('helper server did not start')), 15000);
  });
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || '/tmp/chromium', args: ['--no-sandbox'] });
  try {
    // ---- #3 route lookup must not start before privacyReset
    {
      const origin = 'https://v31-hold-reset.test';
      let phase = 0;
      const { context, page, errors, routes } = await open(browser, origin, async (r, u) => {
        if (u.pathname === '/api/route') { await r.fulfill({ status: 404, json: { error: 'route unknown' } }); return true; }
        if (u.pathname === '/api/adsb') {
          const headers = { 'X-Flight-Aircraft-Source': phase ? 'adsb.fi' : 'adsb.lol' };
          if (!phase) { await r.fulfill({ headers, json: { now: Date.now(), ac: [{ hex: 'abc777', lat: 32, lon: -111, seen_pos: 0, seen: 0 }] } }); return true; }
          const ac = [{ hex: 'abc777', flight: 'UAL2157', lat: 32, lon: -111, seen_pos: 0, seen: 0 }];
          for (let i = 0; i < 512; i++) ac.push({ hex: (0x200000 + i).toString(16), dbFlags: 8 });
          await r.fulfill({ headers, json: { now: Date.now(), privacyReset: true, ac } }); return true;
        }
        return false;
      });
      await page.waitForTimeout(1500);
      assert.ok(await selectCentreAircraft(page), 'selected the callsign-less aircraft');
      assert.equal(routes.length, 0, 'no route lookup without a callsign');
      phase = 1;
      await page.waitForTimeout(7000);
      const title = await text(page, 'detail-title'), detail = (await text(page, 'detail-body')) + (await text(page, 'detail-source'));
      assert.equal(routes.length, 0, 'privacyReset overflow must prevent the route lookup, saw ' + JSON.stringify(routes));
      assert.doesNotMatch(title + detail, /UAL2157/, 'reset display must not show the new callsign: ' + title + ' ' + detail);
      assert.match(title + detail, /Identity withheld/i, 'display cleared to withheld identity: ' + title);
      assert.deepEqual(errors, []);
      await context.close();
      passes.push('#3 privacyReset before route lookup (0 route requests, display withheld)');
    }

    // ---- #4 unpositioned dbFlags 8 real row vs compacted notice
    for (const [row, want, label] of [
      [{ hex: 'aaa001', seen: 0, dbFlags: 8 }, 'No current aircraft shown', 'unpositioned dbFlags 8 aircraft'],
      [{ hex: 'AAA002', dbFlags: 8 }, 'No aircraft detected in this search', 'compacted notice']]) {
      const origin = 'https://v31-hold-empty-' + (row.seen === 0 ? 'row' : 'notice') + '.test';
      const { context, page, errors } = await open(browser, origin, async (r, u) => {
        if (u.pathname === '/api/adsb') { await r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [row] } }); return true; }
        return false;
      });
      await page.waitForTimeout(2000);
      const t = await text(page, 'traffic');
      assert.equal(t, want, label + ': ' + t);
      assert.deepEqual(errors, []);
      await context.close();
      passes.push('#4 ' + label + ' => ' + t);
    }

    // ---- #5 PIA123 route lookup allowed
    {
      const origin = 'https://v31-hold-pia.test';
      const { context, page, errors, routes } = await open(browser, origin, async (r, u) => {
        if (u.pathname === '/api/route') { await r.fulfill({ json: { kind: 'callsign-route', airline: 'Pakistan International Airlines', origin: { icao_code: 'OPKC' }, destination: { icao_code: 'OMDB' } } }); return true; }
        if (u.pathname === '/api/adsb') { await r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [{ hex: '760abc', flight: 'PIA123', lat: 32, lon: -111, seen_pos: 0, seen: 0 }] } }); return true; }
        return false;
      });
      await page.waitForTimeout(1500);
      assert.ok(await selectCentreAircraft(page), 'selected PIA123');
      await page.waitForTimeout(800);
      assert.equal(routes.length, 1, 'PIA123 must trigger one route lookup');
      assert.match(routes[0], /callsign=PIA123/);
      assert.deepEqual(errors, []);
      await context.close();
      passes.push('#5 PIA123 route lookup issued');
    }

    // ---- relay checks over HTTP from Chromium
    const { child, port } = await startServer();
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      const base = 'http://127.0.0.1:' + port;
      await page.goto(base + '/healthz');
      const get = p => page.evaluate(async u => { const r = await fetch(u); const b = await r.arrayBuffer(); return { status: r.status, retry: r.headers.get('Retry-After'), type: r.headers.get('Content-Type'), b64: btoa(String.fromCharCode(...new Uint8Array(b))) }; }, base + p);
      const body = res => Buffer.from(res.b64, 'base64');
      for (const d of [61, 62]) {
        const res = await get('/api/adsb?lat=32&lon=-111&dist=' + d);
        const rows = JSON.parse(body(res).toString()).ac;
        assert.equal(rows.length, 1);
        assert.ok((rows[0].dbFlags & 13) || rows[0].flight === 'PRIVATE' || /masked/.test(rows[0].type || ''), 'dist ' + d + ' notice lost marker: ' + JSON.stringify(rows));
      }
      passes.push('#1 restricted notice keeps marker in both leg orders');
      let res = await get('/api/adsb?lat=32&lon=-111&dist=63');
      assert.equal(res.status, 429); assert.equal(res.retry, '44');
      res = await get('/api/adsb?lat=32&lon=-111&dist=64');
      assert.equal(res.status, 200); assert.equal(res.retry, null, 'secondary quota hold omitted on healthy tertiary success');
      passes.push('#2 tertiary 429 keeps Retry-After; healthy tertiary success omits secondary Retry-After');
      res = await get('/tiles/eox/9/1/0.jpg');
      assert.equal(res.status, 200);
      const px = await page.evaluate(async b64 => { const img = new Image(); img.src = 'data:image/jpeg;base64,' + b64; await img.decode(); const c = document.createElement('canvas'); c.width = img.width; c.height = img.height; const g = c.getContext('2d'); g.drawImage(img, 0, 0); return [img.width, ...g.getImageData(128, 128, 1, 1).data]; }, res.b64);
      assert.equal(px[0], 256);
      assert.ok(px[1] < 60 && px[2] > 190, 'z9 y1 x0 must be the bottom-left quadrant, got ' + px);
      passes.push('#6 Blue Marble z9 cropped to child quadrant');
      for (const [cs, ok] of [['N123AB', false], ['PIA123', true], ['UAL2157', true]]) {
        res = await get('/api/route?callsign=' + cs);
        if (ok) assert.notEqual(res.status, 400, cs + ' must pass validation');
        else assert.equal(res.status, 400, cs + ' must be rejected');
      }
      passes.push('#7 N123AB rejected 400; PIA123/UAL2157 accepted');
      await context.close();
    } finally { child.kill(); }
  } finally { await browser.close(); }
  console.log('PASS v31 HOLD browser regressions: ' + passes.join('; '));
})().catch(e => { console.error(e); process.exitCode = 1; });
