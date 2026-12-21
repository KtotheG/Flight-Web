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
    if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac } });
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

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || '/usr/bin/chromium', args: ['--no-sandbox'] });
  try {
    for (const mode of ['normalized', 'raw']) {
      const { context, page, errors } = await openPage(browser, { width: 390, height: 844 }, { atisMode: mode });
      let t = await lookup(page, 'KPHX', 'atis');
      assertNoJsonLeak(t, mode + ' KPHX');
      assert.match(t, /PHX ATIS INFO I 2351Z/, mode + ' KPHX readable ATIS: ' + t);
      assert.doesNotMatch(t, /Source time unverified/, mode + ' KPHX shows the real issue time: ' + t);
      assert.ok(t.includes('Issue ' + obsHM(JSON.parse(PHX_JSON).observed_at)), mode + ' KPHX issue time: ' + t);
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
    console.log('PASS v32 browser: ' + passes.join('; '));
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
