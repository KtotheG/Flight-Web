'use strict';
/* FC-82 follow scroll + mph (real Chromium, mocked APIs).
 * While a followed aircraft moves, its route position key changes and the route block is
 * hidden until the new lookup returns; the detail pane (or the portrait controls sheet that
 * holds it) shrinks, the browser clamps the scroll offset to 0, and the pane stayed at the
 * top when the route came back. This test follows an aircraft, scrolls the pane down, drives
 * several refreshes including route hidden-then-returned and flight-times updates, and asserts
 * the scroll position stays put at iPhone 390x844 and 844x390 (controls closed and open).
 * It also asserts the pane resets for a different aircraft and when the panel is reopened,
 * and that ground speed and decoded airport METAR/TAF wind show mph beside knots.
 * Run: node tests/fc82-follow-scroll-mph-browser.cjs [path/to/web] */
const { chromium } = require('playwright');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../web'));

const PDX = { icao_code: 'KPDX', iata_code: 'PDX', municipality: 'Portland', region: 'OR', name: 'Portland International Airport' };
const PSP = { icao_code: 'KPSP', iata_code: 'PSP', municipality: 'Palm Springs', region: 'CA', name: 'Palm Springs International Airport' };
const ROUTE_OK = { kind: 'callsign-route', airline: 'Alaska Airlines', source: 'adsbdb.com', callsign: 'ASA588', origin: PDX, destination: PSP };
const TIMES = { ok: true, kind: 'flight-times', callsign: 'ASA588', flight_number: 'AS588', status: 'Departed 10:55',
  departure: PDX, arrival: PSP, local_times: true,
  scheduled_departure: '10:41', scheduled_departure_date: '28 Dec', actual_departure: '10:55', departure_delay_min: 14,
  scheduled_arrival: '13:18', scheduled_arrival_date: '28 Dec', estimated_arrival: '00:05', estimated_arrival_date: '29 Dec', arrival_delay_min: 47,
  leg_check: 'position-verified', prefer_leg: true };

async function openPage(browser, viewport, controlsOpen) {
  const origin = 'https://fc82.test';
  const context = await browser.newContext({ viewport, deviceScaleFactor: 3, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const page = await context.newPage(), errors = [], state = { tick: 0, routeCalls: 0, timesCalls: 0 };
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 40.0, lon: -121.0 }, range: 250, photo: false })));
  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    if (u.pathname === '/api/adsb') {
      state.tick++;
      const ac = [
        { hex: 'a1b2c3', flight: 'ASA588', lat: 40.0 - state.tick * 0.03, lon: -121.0, alt_baro: 35000, gs: 444, seen: 0, seen_pos: 0, track: 170, r: 'N588AS' },
        { hex: 'b2c3d4', flight: 'DAL22', lat: 40.3, lon: -121.2, alt_baro: 33000, gs: 430, seen: 0, seen_pos: 0, track: 170 },
      ];
      return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac } });
    }
    if (u.pathname === '/api/route') { state.routeCalls++; await new Promise(s => setTimeout(s, 2000)); return r.fulfill({ json: ROUTE_OK }); }
    if (u.pathname === '/api/flight-times') {
      state.timesCalls++; await new Promise(s => setTimeout(s, 2000));
      const t = Object.assign({}, TIMES, { arrival_delay_min: 47 + state.timesCalls });
      return r.fulfill({ json: t });
    }
    if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
    const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
    return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
  });
  await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  if (controlsOpen) { await page.click('#btn-controls'); await page.waitForTimeout(500); }
  return { context, page, errors, state };
}

async function findFlight(page, cs) {
  await page.click('#btn-find'); await page.waitForTimeout(300);
  const input = page.locator('#find input').first();
  await input.fill(cs); await input.press('Enter');
  await page.waitForTimeout(1500);
}

function scrollState(page) {
  return page.evaluate(() => {
    const p = document.getElementById('detail-panel'), b = document.getElementById('detail-body'), s = document.getElementById('sheet');
    const route = document.getElementById('detail-route');
    return { panel: p.scrollTop, body: b.scrollTop, sheet: s ? s.scrollTop : 0,
      panelMax: p.scrollHeight - p.clientHeight, bodyMax: b.scrollHeight - b.clientHeight, sheetMax: s ? s.scrollHeight - s.clientHeight : 0,
      hidden: p.classList.contains('hidden'), routeHidden: route.classList.contains('hidden'),
      follow: FlightWeb.state().followHex, selected: FlightWeb.state().selected,
      gs: (document.getElementById('detail-body').textContent.split('\n').find(l => l.startsWith('Ground')) || '') };
  });
}

async function scrollDown(page) {
  await page.evaluate(() => {
    for (const id of ['detail-panel', 'detail-body', 'sheet']) { const e = document.getElementById(id); if (e) e.scrollTop = 99999; }
  });
  await page.waitForTimeout(300);
}

function scrolledAmount(st) { return Math.max(st.panel, st.body, st.sheet); }

async function followScrollCase(browser, viewport, controlsOpen) {
  const label = viewport.width + 'x' + viewport.height + (controlsOpen ? ' controls-open' : ' controls-closed');
  const { context, page, errors, state } = await openPage(browser, viewport, controlsOpen);
  await findFlight(page, 'ASA588');
  let st = await scrollState(page);
  assert.equal(st.hidden, false, label + ' detail panel open');
  assert.equal(st.follow, 'a1b2c3', label + ' following ASA588');
  await page.waitForTimeout(3000);
  await scrollDown(page);
  const before = await scrollState(page);
  assert.ok(scrolledAmount(before) > 20, label + ' pane can be scrolled down: ' + JSON.stringify(before));
  assert.match(before.gs, /^Ground speed 444 kt \(511 mph\)$/, label + ' ground speed shows mph beside knots: ' + before.gs);
  await page.evaluate(() => {
    const route = document.getElementById('detail-route');
    window.__routeSeq = [route.classList.contains('hidden') ? 'h' : 's'];
    new MutationObserver(() => { const v = route.classList.contains('hidden') ? 'h' : 's'; const q = window.__routeSeq; if (q[q.length - 1] !== v) q.push(v); })
      .observe(route, { attributes: true, attributeFilter: ['class'] });
  });
  const timesBefore = state.timesCalls;
  for (let i = 0; i < 7; i++) {
    await page.waitForTimeout(2500);
    st = await scrollState(page);
    for (const k of ['panel', 'body', 'sheet']) {
      assert.ok(Math.abs(st[k] - before[k]) <= 1, label + ' refresh ' + i + ' keeps ' + k + ' scroll ' + before[k] + ' -> ' + st[k] + ' ' + JSON.stringify(st));
    }
  }
  const seq = (await page.evaluate(() => window.__routeSeq)).join('');
  assert.match(seq, /shs/, label + ' route block was hidden and returned during refreshes: ' + seq);
  assert.ok(state.routeCalls >= 2, label + ' route re-looked-up as the position key changed: ' + state.routeCalls);
  assert.deepEqual(errors, [], label + ' no page errors');
  await context.close();
  console.log('ok follow scroll', label, 'scrolled', scrolledAmount(before), 'route calls', state.routeCalls, 'times calls', state.timesCalls - timesBefore);
}

async function resetCases(browser, viewport) {
  const label = viewport.width + 'x' + viewport.height;
  const { context, page, errors } = await openPage(browser, viewport, false);
  await findFlight(page, 'ASA588');
  await page.waitForTimeout(3000);
  await scrollDown(page);
  let st = await scrollState(page);
  assert.ok(scrolledAmount(st) > 20, label + ' scrolled before switching aircraft');
  // Different aircraft: the pane starts at the top.
  await findFlight(page, 'DAL22');
  await page.waitForTimeout(2500);
  st = await scrollState(page);
  assert.equal(st.selected, 'b2c3d4', label + ' DAL22 selected');
  assert.equal(scrolledAmount(st), 0, label + ' different aircraft resets scroll: ' + JSON.stringify(st));
  // Scroll DAL22, close, reopen the same aircraft: starts at the top again.
  await page.waitForTimeout(2000);
  await scrollDown(page);
  st = await scrollState(page);
  const scrolledDal = scrolledAmount(st);
  await page.click('#detail-close'); await page.waitForTimeout(500);
  st = await scrollState(page);
  assert.equal(st.hidden, true, label + ' detail closed');
  await findFlight(page, 'DAL22');
  await page.waitForTimeout(2500);
  st = await scrollState(page);
  assert.equal(st.hidden, false, label + ' detail reopened');
  assert.equal(st.selected, 'b2c3d4', label + ' same aircraft reopened');
  if (scrolledDal > 20) assert.equal(scrolledAmount(st), 0, label + ' reopened panel starts at top: ' + JSON.stringify(st));
  assert.deepEqual(errors, [], label + ' no page errors');
  await context.close();
  console.log('ok reset', label, 'dal scrolled', scrolledDal);
}

async function mphAirportChecks(browser) {
  const origin = 'https://fc82.test';
  const now = () => Math.floor(Date.now() / 1000);
  const raw = 'METAR KTUS 010053Z 25012G25KT 10SM CLR 14/M08 A3032';
  const tafRaw = 'TAF KTUS 010000Z 0100/0200 16006KT P6SM SKC';
  for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }, { width: 375, height: 812 }, { width: 768, height: 1024 }]) {
    const label = 'airport mph ' + viewport.width + 'x' + viewport.height;
    const context = await browser.newContext({ viewport, deviceScaleFactor: 3, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32.1150, lon: -110.9381 }, range: 250, photo: false, layers: 16 })));
    await page.route('**/*', async r => {
      const u = new URL(r.request().url());
      if (u.origin !== origin) return r.abort();
      if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } });
      if (u.pathname === '/api/metar') return r.fulfill({ json: [{ icaoId: 'KTUS', lat: 32.1150, lon: -110.9381, fltCat: 'VFR', obsTime: now(), sourceAt: now() * 1000 }] });
      if (u.pathname === '/api/airport') return r.fulfill({ json: {
        code: 'KTUS', icao: 'KTUS', name: 'Tucson International Airport', city: 'Tucson', region: 'AZ', country: 'US', faa: '', iata: 'TUS', elevation_ft: 2643, lat: 32.115, lon: -110.93805,
        atis: { available: true, text: 'TUS ATIS INFO B 1853Z. 25012G25KT 10SM CLR.', source: 'ATIS Relay (FAA D-ATIS)' },
        metar: { available: true, category: 'VFR', wind: '250 deg at 12 kt, gusting 25 kt', visibility: '10 SM', sky: 'Clear', ceiling_ft: null,
          temperature: '14 C / 58 F', dewpoint: '-8 C / 17 F', altimeter: '30.32 inHg', observed: now(), raw },
        taf: { available: true, periods: ['0100Z-0200Z: wind 160 deg at 6 kt, visibility 6+ SM, Clear', 'FM 0200Z: wind Variable at 3 kt, gusting 35 kt'], raw: tafRaw },
        runways: [], frequencies: [], supplemental: [], links: [], sources: 'test' } });
      if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
      const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
      return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
    });
    await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(2500);
    const canvas = await page.locator('#radar').boundingBox();
    await page.touchscreen.tap(canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
    await page.waitForTimeout(1500);
    const st = await page.evaluate(() => {
      const p = document.getElementById('airport-panel'), b = document.getElementById('airport-body');
      const r = p.getBoundingClientRect();
      const clipped = Array.from(b.querySelectorAll('*')).filter(e => { const q = e.getBoundingClientRect(); return q.width > 0 && (q.right > r.right + 1 || q.left < r.left - 1); }).map(e => e.textContent.slice(0, 40));
      return { hidden: p.classList.contains('hidden'), text: b.innerText, clipped, scrollW: p.scrollWidth, clientW: p.clientWidth };
    });
    assert.equal(st.hidden, false, label + ' airport panel opens');
    assert.match(st.text, /250 deg at 12 kt \(14 mph\), gusting 25 kt \(29 mph\)/, label + ' METAR wind shows mph: ' + st.text);
    assert.match(st.text, /wind 160 deg at 6 kt \(7 mph\)/, label + ' TAF wind shows mph');
    assert.match(st.text, /wind Variable at 3 kt \(3 mph\), gusting 35 kt \(40 mph\)/, label + ' TAF gust shows mph');
    assert.ok(st.text.includes(raw), label + ' raw METAR text untouched');
    assert.ok(st.text.includes(tafRaw), label + ' raw TAF text untouched');
    assert.doesNotMatch(st.text, /mph\)\s*\(/, label + ' mph not applied twice');
    assert.deepEqual(st.clipped, [], label + ' no clipped airport text');
    assert.ok(st.scrollW <= st.clientW + 1, label + ' airport panel no horizontal overflow');
    assert.deepEqual(errors, [], label + ' no page errors');
    await context.close();
    console.log('ok', label);
  }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || '/usr/bin/chromium', args: ['--no-sandbox'] });
  try {
    await mphAirportChecks(browser);
    for (const vp of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
      await followScrollCase(browser, vp, false);
      await followScrollCase(browser, vp, true);
      await resetCases(browser, vp);
    }
  } finally { await browser.close(); }
  console.log('fc82 follow scroll + mph browser regression passed');
})().catch(e => { console.error(e); process.exit(1); });
