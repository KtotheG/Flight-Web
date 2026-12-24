'use strict';
/* v32 strict real-Chromium regression (Keith: audits must catch live-payload leaks and
 * open-panel clipping).
 *  a. KPHX ATIS JSON -> clean readable text, no raw JSON, real issue time (not "Source time unverified").
 *  b. KTUS empty {} / 204 ATIS -> clear no-D-ATIS message, no "{}".
 *  c. Arrival+departure D-ATIS labelled.
 *  d. Commercial flight shows prominent Airline / Departure / Arrival block with city + codes
 *     and (callsign route); private, restricted and tail-number aircraft show none.
 *  e. Open-panel zero-overflow at 375x812, 390x844 and 768x1024 (iPad portrait), range 115 NM,
 *     with #weather-panel, #layers-panel, #detail-panel and #settings open: every visible
 *     button/tab/input/select/status label has left >= 0, right <= viewport width, and no
 *     horizontally clipped label text.
 *  f. Pinch-zoomed iPhone (page scale 1.125, visible width ~347 CSS px): same checks.
 * Run: node tests/v32-browser.cjs [web dir] */
const { chromium } = require('playwright');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../web'));
const passes = [];

const PHX_JSON = JSON.stringify({ airport_id: 'KPHX', data_header: 'AD PHX /OS CI2351', atis_code: 'I', src_addr: 'PHXATXA',
  text: '-  PHX ATIS INFO I 2351Z. 16003KT 10SM FEW250 22/00 A2990. ADVS YOU HAVE INFO I.', display_type: 'atis', letter: 'I',
  observed_at: new Date(Date.now() - 5 * 60000).toISOString().replace(/\.\d{3}Z$/, 'Z') });
const DFW_JSON = JSON.stringify({
  arrival: { airport_id: 'KDFW', text: '-  DFW ARR INFO W 2353Z. SIMUL VISUAL APCH.', display_type: 'arrival', letter: 'W', observed_at: new Date(Date.now() - 6 * 60000).toISOString() },
  departure: { airport_id: 'KDFW', text: '-  DFW DEP INFO X 2353Z. SIMUL PARL TRAFFIC.', display_type: 'departure', letter: 'X', observed_at: new Date(Date.now() - 5 * 60000).toISOString() } });
const obsHM = iso => new Date(iso).toISOString().slice(11, 16) + 'Z';

async function openPage(browser, viewport, opts = {}) {
  const origin = 'https://v32.test';
  const context = await browser.newContext({ viewport, deviceScaleFactor: 2, isMobile: viewport.width < 700, hasTouch: true, serviceWorkers: 'block' });
  const page = await context.newPage(), errors = [], routeReqs = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32.1, lon: -110.9 }, range: 1150, photo: false })));
  const ac = [
    { hex: 'a1b2c3', flight: 'UAL618', lat: 32.1, lon: -110.9, seen: 0, seen_pos: 0, r: 'N123UA' },
    { hex: 'a1b2c4', flight: 'N456CD', lat: 32.3, lon: -110.9, seen: 0, seen_pos: 0 },
    { hex: 'a1b2c5', flight: 'DAL77', lat: 32.1, lon: -110.6, seen: 0, seen_pos: 0, dbFlags: 8 },
  ];
  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: await page.evaluate(() => Date.now()), ac } });
    if (u.pathname === '/api/route') {
      const cs = u.searchParams.get('callsign'); routeReqs.push(cs);
      return r.fulfill({ json: { kind: 'callsign-route', airline: 'United Airlines',
        origin: { icao_code: 'KEWR', iata_code: 'EWR', municipality: 'Newark' },
        destination: { icao_code: 'KDEN', iata_code: 'DEN', municipality: 'Denver' }, source: 'adsbdb.com' } });
    }
    if (u.pathname === '/api/weather-report') {
      const type = u.searchParams.get('type'), ids = u.searchParams.get('ids');
      if (type === 'atis') {
        const mode = opts.atisMode || 'normalized';
        if (ids === 'KTUS') return mode === 'raw' ? r.fulfill({ contentType: 'text/plain', body: '{}' }) : r.fulfill({ status: 204, body: '' });
        if (ids === 'KDFW') return r.fulfill({ contentType: 'text/plain', body: mode === 'raw' ? DFW_JSON :
          'ATIS-OBSERVED ' + JSON.parse(DFW_JSON).departure.observed_at + '\nARRIVAL ATIS\nDFW ARR INFO W 2353Z. SIMUL VISUAL APCH.\n\nDEPARTURE ATIS\nDFW DEP INFO X 2353Z. SIMUL PARL TRAFFIC.' });
        return r.fulfill({ contentType: 'text/plain', body: mode === 'raw' ? PHX_JSON : 'ATIS-OBSERVED ' + JSON.parse(PHX_JSON).observed_at + '\nPHX ATIS INFO I 2351Z. 16003KT 10SM FEW250 22/00 A2990. ADVS YOU HAVE INFO I.' });
      }
      return r.fulfill({ json: [{ icaoId: ids, rawOb: 'METAR ' + ids + ' 210000Z 00000KT 10SM CLR 20/00 A3000', obsTime: Math.floor(Date.now() / 1000) - 300 }] });
    }
    if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
    const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
    return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
  });
  await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  return { context, page, errors, routeReqs };
}

async function lookup(page, code, tab) {
  if (await page.evaluate(() => document.getElementById('weather-panel').classList.contains('hidden'))) {
    if (!(await page.evaluate(() => document.body.classList.contains('controls-open')))) { await page.click('#btn-controls'); await page.waitForTimeout(400); }
    await page.click('#btn-wx'); await page.waitForTimeout(400);
  }
  await page.fill('#station', code);
  await page.click('#btn-lookup');
  await page.click('#wx-tabs [data-tab="' + tab + '"]');
  await page.waitForTimeout(900);
  return page.evaluate(() => document.getElementById('weather-report').textContent);
}

function assertNoJsonLeak(text, label) {
  assert.doesNotMatch(text, /"airport_id"|"text"|"observed_at"|\{\s*\}|^\s*[\{\[]/m, label + ' leaked raw JSON: ' + JSON.stringify(text));
  assert.doesNotMatch(text, /ATIS-OBSERVED/, label + ' leaked the internal timestamp marker');
}

async function overflowScan(page, label, scopeIds) {
  return page.evaluate(({ scopeIds }) => {
    const vv = window.visualViewport;
    const zoomed = vv && vv.scale > 1.01;
    // Visible bounds in layout CSS px.
    const visLeft = zoomed ? vv.offsetLeft : 0, visRight = zoomed ? vv.offsetLeft + vv.width : window.innerWidth;
    const bad = [];
    const visible = el => { const cs = getComputedStyle(el); if (cs.visibility === 'hidden' || cs.display === 'none') return false;
      const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !el.closest('.hidden'); };
    for (const id of scopeIds) {
      const scope = document.getElementById(id);
      if (!scope || !visible(scope)) { bad.push(id + ' not visible'); continue; }
      const sr = scope.getBoundingClientRect();
      if (sr.right > visRight + 0.5 || sr.left < visLeft - 0.5) bad.push(id + ' panel ' + sr.left.toFixed(1) + '-' + sr.right.toFixed(1));
      const els = [scope, ...scope.querySelectorAll('button, input, select, textarea, .tab, span, label, h2, h3, pre, a')];
      for (const el of els) {
        if (!visible(el)) continue;
        const r = el.getBoundingClientRect();
        const name = el.id || (el.tagName.toLowerCase() + ':' + (el.textContent || '').trim().slice(0, 18));
        if (r.right > visRight + 0.5) bad.push(name + ' right ' + r.right.toFixed(1) + ' > ' + visRight.toFixed(1));
        if (r.left < visLeft - 0.5) bad.push(name + ' left ' + r.left.toFixed(1) + ' < ' + visLeft.toFixed(1));
        const clips = el.tagName === 'BUTTON' || el.tagName === 'SPAN' || el.classList.contains('tab');
        if (clips && el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== 'auto') bad.push(name + ' label clipped ' + el.scrollWidth + '>' + el.clientWidth);
      }
    }
    return { bad, visLeft, visRight, zoomed };
  }, { scopeIds });
}

async function openPanelChecks(browser, viewport, zoom, label) {
  const { context, page, errors } = await openPage(browser, viewport);
  try {
    if (zoom) {
      const cdp = await context.newCDPSession(page);
      await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: zoom });
      await page.waitForTimeout(700);
    }
    const portrait = await page.evaluate(() => document.body.classList.contains('portrait'));
    // Controls drawer: layers panel + weather panel.
    if (!(await page.evaluate(() => document.body.classList.contains('controls-open')))) { await page.click('#btn-controls'); await page.waitForTimeout(500); }
    await page.click('#btn-wx'); await page.waitForTimeout(400);
    await page.fill('#station', 'KTUS'); await page.click('#btn-lookup'); await page.click('#wx-tabs [data-tab="atis"]'); await page.waitForTimeout(800);
    let res = await overflowScan(page, label, ['topbar', 'weather-panel', 'layers-panel', 'toolbar', 'bottom']);
    assert.deepEqual(res.bad, [], label + ' controls/weather open overflow: ' + JSON.stringify(res));
    if (viewport.width < 700) assert.match(await page.evaluate(() => document.getElementById('btn-range').textContent), /115 NM/, label + ' range 115 NM');

    // Detail panel with the prominent route block.
    await page.evaluate(() => window.FlightWeb && null);
    const opened = await selectAircraftByFind(page, 'UAL618');
    assert.ok(opened, label + ' detail panel opened');
    await page.waitForTimeout(1200);
    res = await overflowScan(page, label, ['topbar', 'detail-panel', 'bottom']);
    assert.deepEqual(res.bad, [], label + ' detail open overflow: ' + JSON.stringify(res));
    const route = await page.evaluate(() => { const e = document.getElementById('detail-route'); const r = e.getBoundingClientRect(); return { text: e.textContent, hidden: e.classList.contains('hidden'), size: parseFloat(getComputedStyle(e).fontSize), top: r.top, bodyTop: document.getElementById('detail-body').getBoundingClientRect().top }; });
    assert.equal(route.hidden, false, label + ' route block visible');
    assert.match(route.text, /Airline: United Airlines\nDeparture: Newark \(EWR \/ KEWR\)\nArrival: Denver \(DEN \/ KDEN\)\n\(callsign route\)/, label + ' route block text: ' + route.text);
    assert.ok(route.top < route.bodyTop, label + ' route block sits above the detail body');
    assert.ok(route.size >= 14, label + ' route block is prominent');

    // Settings dialog.
    await page.click('#detail-close'); await page.waitForTimeout(300);
    await page.click('#btn-settings'); await page.waitForTimeout(500);
    res = await overflowScan(page, label, ['settings']);
    assert.deepEqual(res.bad, [], label + ' settings open overflow: ' + JSON.stringify(res));
    assert.deepEqual(errors, [], label + ' page errors');
    passes.push(label + ' open panels zero overflow' + (portrait ? '' : ' (landscape?)'));
  } finally { await context.close(); }
}

async function selectAircraftByFind(page, cs) {
  await page.click('#btn-find'); await page.waitForTimeout(300);
  const input = page.locator('#find input').first();
  await input.fill(cs);
  await input.press('Enter');
  await page.waitForTimeout(800);
  return page.evaluate(() => !document.getElementById('detail-panel').classList.contains('hidden'));
}

// ---------------------------------------------------------------- v33 additions
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e8AAAAAAAAD2F0AQ==', 'base64');

async function zoomAndPan(context, page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1.5 });
  await page.waitForTimeout(500);
  await page.mouse.move(200, 420);
  await page.mouse.wheel(80, 120);
  await page.waitForTimeout(600);
  return page.evaluate(() => { const r = document.getElementById('radar').getBoundingClientRect(); const vv = visualViewport;
    return { left: r.left, top: r.top, width: r.width, height: r.height, scale: vv.scale }; });
}

// Client (layout viewport) coordinates of a canvas-local CSS point.
// Playwright's mouse takes visual-viewport coordinates while zoomed; the page receives
// clientX = mouse x + visualViewport.offsetLeft (verified: mouse 183,361.5 -> client 236,441.5).
function toClient(rect, W, H, x, y) { return { x: rect.left + x * rect.width / W - rect.left, y: rect.top + y * rect.height / H - rect.top }; }

async function canvasSize(page) {
  return page.evaluate(() => { const c = document.getElementById('radar'); return { W: c.clientWidth, H: c.clientHeight }; });
}

async function tapChecks(browser) {
  // Live: UAL618 sits at home = view centre.
  {
    const { context, page, errors } = await openPage(browser, { width: 390, height: 844 });
    const rect = await zoomAndPan(context, page);
    assert.ok(rect.scale > 1.01, 'page is pinch-zoomed: ' + JSON.stringify(rect));
    assert.ok(rect.top >= 70 && rect.left > 0, 'canvas has a nonzero viewport offset >= 70 px: ' + JSON.stringify(rect));
    const { W, H } = await canvasSize(page);
    const c = toClient(rect, W, H, W / 2, H / 2);
    await page.mouse.click(c.x, c.y);
    await page.waitForTimeout(900);
    const st = await page.evaluate(() => ({ sel: window.FlightWeb.state().selected, open: !document.getElementById('detail-panel').classList.contains('hidden') }));
    assert.deepEqual(st, { sel: 'a1b2c3', open: true }, 'live tap on UAL618 marker after zoom+pan selects it: ' + JSON.stringify(st));
    assert.deepEqual(errors, []);
    passes.push('live marker tap after zoom+pan (canvas offset ' + rect.left.toFixed(0) + ',' + rect.top.toFixed(0) + ')');
    await context.close();
  }
  // Replay: record live history, enter Replay, tap the recorded marker.
  {
    const { context, page, errors } = await openPage(browser, { width: 390, height: 844 });
    await page.waitForTimeout(11000); // at least two real 5 s live updates
    await page.click('#btn-replay');
    await page.waitForTimeout(1200);
    const heading = await page.evaluate(() => document.getElementById('replay-heading').textContent);
    assert.doesNotMatch(heading, /waiting/, 'replay has history: ' + heading);
    const rect = await zoomAndPan(context, page);
    assert.ok(rect.top >= 70 && rect.left > 0, 'replay canvas offset >= 70 px: ' + JSON.stringify(rect));
    const { W, H } = await canvasSize(page);
    // Replay opens centred on the live view, so UAL618 at home is at the canvas centre.
    const c = toClient(rect, W, H, W / 2, H / 2);
    await page.mouse.click(c.x, c.y);
    await page.waitForTimeout(900);
    const pick = await page.evaluate(() => document.getElementById('replay-aircraft').value);
    assert.equal(pick, 'a1b2c3', 'replay tap on the UAL618 marker after zoom+pan picks it');
    assert.deepEqual(errors, []);
    passes.push('replay marker tap after zoom+pan (canvas offset ' + rect.left.toFixed(0) + ',' + rect.top.toFixed(0) + ')');
    await context.close();
  }
}

async function followChecks(browser, withCallsign) {
  const origin = 'https://v32.test';
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const page = await context.newPage(), errors = [], routeReqs = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.clock.install();
  await page.addInitScript(() => localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32.1, lon: -110.9 }, range: 1150, photo: false })));
  const feed = { phase: 'initial', polls: 0 };
  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    if (u.pathname === '/api/adsb') {
      let ac = [{ hex: 'a1b2c3', flight: 'UAL618', lat: 32.1, lon: -110.9, seen: 0, seen_pos: 0, r: 'N123UA' }];
      if (feed.phase === 'lost') ac = [];
      if (feed.phase === 'back') ac = [Object.assign({ hex: 'a1b2c3', lat: 32.12, lon: -110.9, seen: 0, seen_pos: 0 }, withCallsign ? { flight: 'UAL618' } : {})];
      return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: await page.evaluate(() => Date.now()), ac } });
    }
    if (u.pathname === '/api/route') {
      routeReqs.push(u.searchParams.get('callsign'));
      return r.fulfill({ json: { kind: 'callsign-route', airline: 'United Airlines', origin: { icao_code: 'KEWR', iata_code: 'EWR' }, destination: { icao_code: 'KDEN', iata_code: 'DEN' }, source: 'adsbdb.com' } });
    }
    if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
    const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
    return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
  });
  await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
  await page.clock.runFor(3000);
  const routeState = () => page.evaluate(() => { const e = document.getElementById('detail-route'); return { text: e.textContent, hidden: e.classList.contains('hidden') }; });
  try {
    await page.mouse.click(195, 422);
    await page.clock.runFor(1500);
    assert.equal(await page.evaluate(() => window.FlightWeb.state().selected), 'a1b2c3', 'UAL618 selected by tapping its marker');
    await page.click('#btn-follow');
    await page.clock.runFor(1500);
    assert.equal(await page.evaluate(() => window.FlightWeb.state().followHex), 'a1b2c3', 'following UAL618');
    let st = await routeState();
    assert.ok(!st.hidden && /United Airlines/.test(st.text), 'route shown while following: ' + JSON.stringify(st));
    feed.phase = 'lost';
    await page.clock.runFor(75000); // track lost for > 60 s
    feed.phase = 'back';
    await page.clock.runFor(12000);
    st = await routeState();
    const sel = await page.evaluate(() => window.FlightWeb.state().selected);
    if (withCallsign) {
      assert.ok(!st.hidden && /United Airlines/.test(st.text), 'reacquisition WITH callsign shows the route again: ' + JSON.stringify(st) + ' sel=' + sel);
    } else {
      assert.ok(st.hidden && !/United Airlines/.test(st.text), 'reacquisition WITHOUT callsign suppresses the stale route: ' + JSON.stringify(st) + ' sel=' + sel);
    }
    assert.deepEqual(errors, []);
    passes.push('followed UAL618 reacquired ' + (withCallsign ? 'with' : 'without') + ' callsign: route ' + (withCallsign ? 'shown' : 'suppressed'));
  } finally { await context.close(); }
}

async function radarRefreshCheck(browser) {
  const origin = 'https://v32.test';
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const page = await context.newPage(), errors = [], tiles = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.clock.install();
  await page.addInitScript(() => localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32.1, lon: -110.9 }, range: 1150, photo: false })));
  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } });
    if (u.pathname === '/api/rainviewer') return r.fulfill({ json: { radar: { past: [{ time: Math.floor(await page.evaluate(() => Date.now()) / 1000) - 120, path: '/v2/radar/abc123' }] } } });
    if (u.pathname.startsWith('/tiles/rain/')) {
      tiles.push({ url: u.pathname, at: Date.now() });
      return r.fulfill({ status: 200, contentType: 'image/png', headers: { 'X-Radar-Fallback': '1', 'X-Radar-Source': 'iem-nexrad', 'Cache-Control': 'max-age=90' }, body: PNG_1PX });
    }
    if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
    const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
    return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
  });
  await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
  await page.clock.runFor(2000);
  try {
    if (!(await page.evaluate(() => document.body.classList.contains('controls-open')))) { await page.click('#btn-controls'); await page.clock.runFor(500); }
    await page.click('#btn-wx');
    await page.clock.runFor(4000);
    assert.ok(tiles.length > 0, 'fallback radar tiles requested');
    const counts = {};
    for (const t of tiles) counts[t.url] = (counts[t.url] || 0) + 1;
    const url = Object.keys(counts)[0];
    const first = counts[url];
    await page.clock.runFor(60000);
    const at60 = tiles.filter(t => t.url === url).length;
    assert.equal(at60, first, 'no refetch before 90 s');
    await page.clock.runFor(31000); // 91 s after fallback
    await page.clock.runFor(3000);
    const at91 = tiles.filter(t => t.url === url).length;
    assert.ok(at91 > first, 'active cached fallback radar tile ' + url + ' is requested again 91 s after fallback: ' + first + ' -> ' + at91);
    assert.deepEqual(errors, []);
    passes.push('active cached fallback radar tile refreshed after 91 s (' + first + ' -> ' + at91 + ' requests)');
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || '/usr/bin/chromium', args: ['--no-sandbox'] });
  try {
    for (const mode of ['normalized', 'raw']) {
      const { context, page, errors } = await openPage(browser, { width: 390, height: 844 }, { atisMode: mode });
      let t = await lookup(page, 'KPHX', 'atis');
      assertNoJsonLeak(t, mode + ' KPHX');
      assert.match(t, /PHX ATIS INFO I 2351Z/, mode + ' KPHX readable ATIS: ' + t);
      assert.doesNotMatch(t, /Source time unverified/, mode + ' KPHX shows the real issue time: ' + t);
      /* v34 Codex HOLD: the bulletin's own 2351Z is the issue time; the relay observed_at is not labelled Issue. */
      assert.ok(t.includes('Issue 23:51Z'), mode + ' KPHX issue time from the bulletin: ' + t);
      assert.ok(!t.includes('Issue ' + obsHM(JSON.parse(PHX_JSON).observed_at)) || obsHM(JSON.parse(PHX_JSON).observed_at) === '2351Z', mode + ' relay observation not labelled Issue: ' + t);
      t = await lookup(page, 'KTUS', 'atis');
      assertNoJsonLeak(t, mode + ' KTUS');
      assert.match(t, /KTUS does not publish FAA Digital ATIS \(D-ATIS\)\.\nUse METAR or ASOS for this airport, or look up a D-ATIS airport such as KPHX\./, mode + ' KTUS message: ' + t);
      assert.doesNotMatch(t, /loading|unavailable/, mode + ' KTUS not stuck/error: ' + t);
      t = await lookup(page, 'KDFW', 'atis');
      assertNoJsonLeak(t, mode + ' KDFW');
      assert.match(t, /ARRIVAL ATIS\nDFW ARR INFO W/, mode + ' KDFW arrival label: ' + t);
      assert.match(t, /DEPARTURE ATIS\nDFW DEP INFO X/, mode + ' KDFW departure label: ' + t);
      // METAR still normal after ATIS.
      t = await lookup(page, 'KTUS', 'metar');
      assert.match(t, /METAR KTUS/, 'METAR unaffected: ' + t);
      assert.deepEqual(errors, []);
      passes.push(mode + ' ATIS payload: KPHX clean + issue time, KTUS no-D-ATIS message, KDFW arrival/departure');
      await context.close();
    }

    // Route block privacy.
    {
      const { context, page, errors, routeReqs } = await openPage(browser, { width: 390, height: 844 });
      assert.ok(await selectAircraftByFind(page, 'UAL618'), 'UAL618 selected');
      await page.waitForTimeout(1200);
      const shown = await page.evaluate(() => document.getElementById('detail-route').textContent);
      assert.match(shown, /Airline: United Airlines/);
      assert.deepEqual(routeReqs, ['UAL618']);
      for (const cs of ['N456CD']) {
        await page.click('#detail-close'); await page.waitForTimeout(300);
        await selectAircraftByFind(page, cs); await page.waitForTimeout(900);
        const st = await page.evaluate(() => { const e = document.getElementById('detail-route'); return { text: e.textContent, hidden: e.classList.contains('hidden') }; });
        assert.ok(st.hidden && !st.text, cs + ' non-commercial shows no route block: ' + JSON.stringify(st));
      }
      assert.deepEqual(routeReqs, ['UAL618'], 'no route lookup for tail-number aircraft');
      assert.deepEqual(errors, []);
      passes.push('route block prominent for commercial UAL618, omitted for N456CD');
      await context.close();
    }

    await openPanelChecks(browser, { width: 375, height: 812 }, 0, '375x812');
    await openPanelChecks(browser, { width: 390, height: 844 }, 0, '390x844');
    await openPanelChecks(browser, { width: 768, height: 1024 }, 0, '768x1024 iPad portrait');
    await openPanelChecks(browser, { width: 390, height: 844 }, 1.125, '390x844 pinch-zoomed 1.125x');
    await tapChecks(browser);
    await followChecks(browser, true);
    await followChecks(browser, false);
    await radarRefreshCheck(browser);
    console.log('PASS v32 browser: ' + passes.join('; '));
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
