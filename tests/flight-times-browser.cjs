'use strict';
/* FC-80 flight times (real Chromium, mocked APIs): scheduled departure/arrival, delay and
 * updated arrival on the selected airline flight card; SkyLink's position-verified leg
 * replaces a conflicting callsign route; times never attach to a different route; no
 * lookup until a flight is selected; no raw JSON / {} / "--" leaks; readable and unclipped
 * on iPhone portrait (375x812, 390x844), landscape (844x390, 932x430) and iPad (768x1024).
 * Run: node tests/flight-times-browser.cjs [path/to/web] */
const { chromium } = require('playwright');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../web'));

const PDX = { icao_code: 'KPDX', iata_code: 'PDX', municipality: 'Portland', region: 'OR', name: 'Portland International Airport' };
const SNA = { icao_code: 'KSNA', iata_code: 'SNA', municipality: 'Santa Ana', region: 'CA', name: 'John Wayne Orange County International Airport' };
const ROUTE_OK = { kind: 'callsign-route', airline: 'Alaska Airlines', source: 'adsbdb.com', callsign: 'ASA588', origin: PDX, destination: SNA };
const ROUTE_WRONG = { kind: 'callsign-route', airline: 'Alaska Airlines', source: 'adsbdb.com', callsign: 'ASA588',
  origin: { icao_code: 'KLAS', iata_code: 'LAS', municipality: 'Las Vegas', region: 'NV', name: 'Harry Reid International Airport' },
  destination: { icao_code: 'KSFO', iata_code: 'SFO', municipality: 'San Francisco', region: 'CA', name: 'San Francisco International Airport' } };
const TIMES = { ok: true, kind: 'flight-times', callsign: 'ASA588', flight_number: 'AS588', status: 'Departed 10:55',
  departure: PDX, arrival: SNA, local_times: true,
  scheduled_departure: '10:41', scheduled_departure_date: '28 Dec', actual_departure: '10:55', departure_delay_min: 14,
  scheduled_arrival: '13:18', scheduled_arrival_date: '28 Dec', estimated_arrival: '13:18', arrival_delay_min: 0,
  leg_check: 'position-verified', prefer_leg: true };
const LATE = Object.assign({}, TIMES, { estimated_arrival: '00:05', estimated_arrival_date: '29 Dec', arrival_delay_min: 47 });
const EARLY = Object.assign({}, TIMES, { estimated_arrival: '13:03', arrival_delay_min: -15, departure_delay_min: 0 });
const NONE = { ok: false, kind: 'flight-times' };

async function openPage(browser, viewport, opts) {
  const origin = 'https://fc80.test';
  const context = await browser.newContext({ viewport, deviceScaleFactor: viewport.width < 700 || viewport.height < 500 ? 3 : 2,
    isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const page = await context.newPage(), errors = [], hits = { times: [], route: 0 };
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 40.0, lon: -121.0 }, range: 250, photo: false })));
  const ac = [
    { hex: 'a1b2c3', flight: 'ASA588', lat: 40.0, lon: -121.0, alt_baro: 35000, gs: 440, seen: 0, seen_pos: 0, track: 170 },
    { hex: 'b2c3d4', flight: 'DAL22', lat: 40.3, lon: -121.2, alt_baro: 33000, gs: 430, seen: 0, seen_pos: 0, track: 170 },
    { hex: 'c3d4e5', flight: 'N5123Q', lat: 39.8, lon: -120.8, alt_baro: 5500, gs: 110, seen: 0, seen_pos: 0, track: 90 },
  ];
  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac } });
    if (u.pathname === '/api/route') { hits.route++; return r.fulfill({ json: opts.route }); }
    if (u.pathname === '/api/flight-times') {
      hits.times.push(u.search);
      const body = typeof opts.times === 'function' ? opts.times() : opts.times;
      return r.fulfill({ json: body });
    }
    if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
    const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
    return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
  });
  await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2000);
  return { context, page, errors, hits };
}

async function selectByFind(page, cs) {
  await page.click('#btn-find'); await page.waitForTimeout(300);
  const input = page.locator('#find input').first();
  await input.fill(cs);
  await input.press('Enter');
  await page.waitForTimeout(1800);
  return page.evaluate(() => !document.getElementById('detail-panel').classList.contains('hidden'));
}

async function cardState(page) {
  return page.evaluate(() => {
    const e = document.getElementById('detail-route'), p = document.getElementById('detail-panel');
    const r = e.getBoundingClientRect(), pr = p.getBoundingClientRect();
    const clippedY = [];
    for (const c of p.querySelectorAll('*')) {
      const cr = c.getBoundingClientRect();
      if (cr.height > 0 && (cr.bottom > pr.bottom + 1) && getComputedStyle(p).overflowY === 'hidden') clippedY.push(c.id || c.className);
    }
    return { text: e.textContent, hidden: e.classList.contains('hidden'), left: r.left, right: r.right,
      panelLeft: pr.left, panelRight: pr.right, panelBottom: pr.bottom, bottom: r.bottom,
      scrollW: e.scrollWidth, clientW: e.clientWidth, panelScrollW: p.scrollWidth, panelClientW: p.clientWidth,
      panelScrollH: p.scrollHeight, panelClientH: p.clientHeight, overflowY: getComputedStyle(p).overflowY,
      vw: window.innerWidth, vh: window.innerHeight, clippedY, panelText: p.innerText };
  });
}

function checkBounds(st, label) {
  assert.equal(st.hidden, false, label + ' block visible');
  assert.ok(st.left >= -0.5 && st.right <= st.vw + 0.5, label + ' block inside viewport: ' + JSON.stringify(st));
  assert.ok(st.left >= st.panelLeft - 0.5 && st.right <= st.panelRight + 0.5, label + ' block inside detail panel');
  assert.ok(st.scrollW <= st.clientW + 1, label + ' text not clipped horizontally: ' + st.scrollW + '>' + st.clientW);
  assert.ok(st.panelScrollW <= st.panelClientW + 1, label + ' detail panel no horizontal overflow');
  assert.ok(st.panelRight <= st.vw + 0.5 && st.panelLeft >= -0.5, label + ' detail panel inside viewport');
  assert.deepEqual(st.clippedY, [], label + ' nothing clipped below panel: ' + st.clippedY);
  assert.doesNotMatch(st.panelText, /undefined|null|\{\}|\[object|--/, label + ' no leaks: ' + st.panelText);
}

const VIEWPORTS = [
  [{ width: 375, height: 812 }, 'iPhone portrait 375x812'],
  [{ width: 390, height: 844 }, 'iPhone portrait 390x844'],
  [{ width: 844, height: 390 }, 'iPhone landscape 844x390'],
  [{ width: 932, height: 430 }, 'iPhone landscape 932x430'],
  [{ width: 768, height: 1024 }, 'iPad portrait 768x1024'],
];

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || '/usr/bin/chromium', args: ['--no-sandbox'] });
  let checks = 0;
  try {
    for (const [vp, label] of VIEWPORTS) {
      // 1. On-time arrival, late departure, position-verified leg.
      {
        const { context, page, errors, hits } = await openPage(browser, vp, { route: ROUTE_OK, times: LATE });
        try {
          assert.equal(hits.times.length, 0, label + ' no flight-times lookup before a flight is selected');
          assert.ok(await selectByFind(page, 'ASA588'), label + ' detail opened');
          const st = await cardState(page);
          assert.match(st.text, /Departure: Portland, OR/, label + ' departure: ' + st.text);
          assert.match(st.text, /Arrival: Santa Ana, CA/, label + ' arrival: ' + st.text);
          assert.match(st.text, /Scheduled departure: 10:41 PDX/, label + ' sched dep: ' + st.text);
          assert.match(st.text, /Departure 14 min late: 10:55/, label + ' dep delay: ' + st.text);
          assert.match(st.text, /Scheduled arrival: 13:18 SNA/, label + ' sched arr: ' + st.text);
          assert.match(st.text, /Arrival delay: 47 min/, label + ' arr delay: ' + st.text);
          assert.match(st.text, /Updated arrival: 00:05 \(29 Dec\) SNA/, label + ' updated arrival across midnight: ' + st.text);
          assert.match(st.text, /Times are local airport times/, label + ' local label');
          assert.doesNotMatch(st.text, /\(callsign route\)/, label + ' verified leg not labelled callsign route');
          assert.ok(hits.times.length >= 1 && hits.times.every(s => /callsign=ASA588/.test(s) && /lat=/.test(s)), label + ' lookup carries callsign + position: ' + hits.times);
          checkBounds(st, label + ' late');
          assert.deepEqual(errors, [], label + ' page errors');
          checks++;
          console.log('PASS ' + label + ' late arrival: ' + JSON.stringify(st.text));
        } finally { await context.close(); }
      }
      // 2. Conflicting callsign route, SkyLink leg position-verified -> SkyLink leg preferred.
      {
        const { context, page, errors } = await openPage(browser, vp, { route: ROUTE_WRONG, times: EARLY });
        try {
          assert.ok(await selectByFind(page, 'ASA588'), label + ' detail opened (conflict)');
          const st = await cardState(page);
          assert.doesNotMatch(st.text, /Las Vegas|San Francisco/, label + ' conflicting route replaced: ' + st.text);
          assert.match(st.text, /Departure: Portland, OR/, label + ' SkyLink departure preferred: ' + st.text);
          assert.match(st.text, /Arrival: Santa Ana, CA/, label + ' SkyLink arrival preferred: ' + st.text);
          assert.match(st.text, /Arriving early: 15 min/, label + ' early: ' + st.text);
          assert.match(st.text, /Updated arrival: 13:03 SNA/, label + ' updated early: ' + st.text);
          assert.doesNotMatch(st.text, /Departure \d+ min/, label + ' on-time departure not cluttered: ' + st.text);
          checkBounds(st, label + ' conflict');
          assert.deepEqual(errors, [], label + ' page errors');
          checks++;
          console.log('PASS ' + label + ' conflicting route replaced by verified SkyLink leg');
        } finally { await context.close(); }
      }
    }
    // 3. Conflicting route and SkyLink leg NOT verified -> times omitted, route kept.
    {
      const { context, page, errors } = await openPage(browser, { width: 390, height: 844 },
        { route: ROUTE_WRONG, times: Object.assign({}, LATE, { leg_check: 'unverified', prefer_leg: false }) });
      try {
        assert.ok(await selectByFind(page, 'ASA588'), 'unverified detail opened');
        const st = await cardState(page);
        assert.match(st.text, /Las Vegas/, 'unverified keeps route: ' + st.text);
        assert.doesNotMatch(st.text, /Scheduled|delay|Updated arrival/, 'times not attached to a different route: ' + st.text);
        checks++;
        console.log('PASS unverified conflicting leg omits times');
      } finally { await context.close(); }
    }
    // 4. No data -> card unchanged, no leaks.
    {
      const { context, page, errors } = await openPage(browser, { width: 375, height: 812 }, { route: ROUTE_OK, times: NONE });
      try {
        assert.ok(await selectByFind(page, 'ASA588'), 'no-data detail opened');
        const st = await cardState(page);
        assert.match(st.text, /\(callsign route\)/, 'no data keeps callsign route: ' + st.text);
        assert.doesNotMatch(st.text, /Scheduled|local airport/, 'no data omits times: ' + st.text);
        checkBounds(st, 'no data');
        assert.deepEqual(errors, []);
        checks++;
        console.log('PASS no data omits times');
      } finally { await context.close(); }
    }
    // 5. Private aircraft selection never triggers a flight-times lookup.
    {
      const { context, page, hits } = await openPage(browser, { width: 390, height: 844 }, { route: ROUTE_OK, times: TIMES });
      try {
        await selectByFind(page, 'N5123Q');
        assert.equal(hits.times.length, 0, 'no lookup for a non-airline aircraft');
        checks++;
        console.log('PASS non-airline aircraft not looked up');
      } finally { await context.close(); }
    }
    // 6. Unverified SkyLink leg and no route on the card -> SkyLink airports and times stay hidden.
    {
      const { context, page, errors, hits } = await openPage(browser, { width: 390, height: 844 },
        { route: null, times: Object.assign({}, LATE, { leg_check: 'unverified', prefer_leg: false }) });
      try {
        assert.ok(await selectByFind(page, 'ASA588'), 'no-route detail opened');
        const st = await cardState(page);
        assert.doesNotMatch(st.text, /Scheduled|delay|Updated arrival|Portland|Santa Ana|local airport/,
          'unverified leg with no route shows no SkyLink times: ' + st.text);
        assert.ok(hits.times.length >= 1 && hits.times.every(s => /callsign=ASA588/.test(s) && /lat=/.test(s) && /lon=/.test(s) && /track=/.test(s)),
          'lookup carries lat, lon and track: ' + hits.times);
        assert.equal(st.text, '', 'no route and unverified times leave the route block empty: ' + st.text);
        assert.deepEqual(errors, []);
        checks++;
        console.log('PASS unverified leg with no route omits SkyLink times');
      } finally { await context.close(); }
    }
    // 7. Unverified SkyLink leg matching a route that was not position-verified -> times hidden.
    {
      const { context, page, errors } = await openPage(browser, { width: 375, height: 812 },
        { route: ROUTE_OK, times: Object.assign({}, LATE, { leg_check: 'unverified', prefer_leg: false }) });
      try {
        assert.ok(await selectByFind(page, 'ASA588'), 'unchecked matching route detail opened');
        const st = await cardState(page);
        assert.match(st.text, /Portland/, 'matching unchecked route stays: ' + st.text);
        assert.doesNotMatch(st.text, /Scheduled|delay|Updated arrival|local airport/,
          'times omitted when the matching route was not position-verified: ' + st.text);
        checks++;
        console.log('PASS unverified leg matching an unchecked route omits times');
      } finally { await context.close(); }
    }
    // 8. Unverified SkyLink leg matching a position-verified route -> times shown on that route.
    {
      const { context, page, errors } = await openPage(browser, { width: 375, height: 812 },
        { route: Object.assign({}, ROUTE_OK, { route_check: 'position-verified' }),
          times: Object.assign({}, LATE, { leg_check: 'unverified', prefer_leg: false }) });
      try {
        assert.ok(await selectByFind(page, 'ASA588'), 'verified matching route detail opened');
        const st = await cardState(page);
        assert.match(st.text, /Departure: Portland, OR/, 'verified matching route kept: ' + st.text);
        assert.match(st.text, /Scheduled departure: 10:41 PDX/, 'times shown on verified matching route: ' + st.text);
        assert.match(st.text, /Arrival delay: 47 min/, 'delay shown on verified matching route: ' + st.text);
        assert.match(st.text, /Times are local airport times/, 'local label');
        checkBounds(st, 'verified matching route');
        assert.deepEqual(errors, []);
        checks++;
        console.log('PASS unverified leg matching a position-verified route shows times');
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log('PASS flight times browser: ' + checks + ' checks');
})().catch(e => { console.error(e); process.exitCode = 1; });
