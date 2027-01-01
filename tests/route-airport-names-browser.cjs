'use strict';
/* Airport K-designator translation (real Chromium): the aircraft detail Departure/Arrival
 * block shows city, state and airport name for enriched routes, bare K codes only when the
 * server could not translate, no raw JSON / {} leaks, and the longer labels do not overflow
 * or clip on iPhone portrait (375x812, 390x844), iPhone landscape (844x390, 932x430) or iPad
 * (768x1024, 1024x768).
 * Run: node tests/route-airport-names-browser.cjs [path/to/web] */
const { chromium } = require('playwright');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../web'));

const ENRICHED = { kind: 'callsign-route', airline: 'American Airlines', source: 'hexdb.io', callsign: 'AAL618',
  origin: { icao_code: 'KSDL', municipality: 'Scottsdale', region: 'AZ', name: 'Scottsdale Airport' },
  destination: { icao_code: 'KPHX', iata_code: 'PHX', municipality: 'Phoenix', region: 'AZ', name: 'Phoenix Sky Harbor International Airport' } };
const LONG = { kind: 'callsign-route', airline: 'Delta Air Lines', source: 'adsbdb.com',
  origin: { icao_code: 'KDFW', iata_code: 'DFW', municipality: 'Dallas-Fort Worth', region: 'TX', name: 'Dallas Fort Worth International Airport' },
  destination: { icao_code: 'KMSP', iata_code: 'MSP', municipality: 'Minneapolis', region: 'MN', name: 'Minneapolis-Saint Paul International Airport' } };
const BARE = { kind: 'callsign-route', airline: 'Alaska Airlines', source: 'hexdb.io',
  origin: { icao_code: 'KTUS' }, destination: { icao_code: 'KSEA' } };

async function openPage(browser, viewport, routeBody) {
  const origin = 'https://fc73.test';
  const context = await browser.newContext({ viewport, deviceScaleFactor: viewport.width < 700 || viewport.height < 500 ? 3 : 2,
    isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const page = await context.newPage(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32.1, lon: -110.9 }, range: 250, photo: false })));
  const ac = [{ hex: 'a1b2c3', flight: 'AAL618', lat: 32.1, lon: -110.9, seen: 0, seen_pos: 0, track: 315 }];
  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac } });
    if (u.pathname === '/api/route') return r.fulfill({ json: routeBody });
    if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
    const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
    return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
  });
  await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  return { context, page, errors };
}

async function selectByFind(page, cs) {
  await page.click('#btn-find'); await page.waitForTimeout(300);
  const input = page.locator('#find input').first();
  await input.fill(cs);
  await input.press('Enter');
  await page.waitForTimeout(1500);
  return page.evaluate(() => !document.getElementById('detail-panel').classList.contains('hidden'));
}

async function routeState(page) {
  return page.evaluate(() => {
    const e = document.getElementById('detail-route'), p = document.getElementById('detail-panel');
    const r = e.getBoundingClientRect(), pr = p.getBoundingClientRect();
    return { text: e.textContent, hidden: e.classList.contains('hidden'), left: r.left, right: r.right, top: r.top, bottom: r.bottom,
      panelLeft: pr.left, panelRight: pr.right, scrollW: e.scrollWidth, clientW: e.clientWidth,
      panelScrollW: p.scrollWidth, panelClientW: p.clientWidth, vw: window.innerWidth, vh: window.innerHeight,
      font: parseFloat(getComputedStyle(e).fontSize) };
  });
}

function checkBounds(st, label) {
  assert.equal(st.hidden, false, label + ' route block visible');
  assert.ok(st.left >= -0.5 && st.right <= st.vw + 0.5, label + ' route block inside viewport: ' + JSON.stringify(st));
  assert.ok(st.left >= st.panelLeft - 0.5 && st.right <= st.panelRight + 0.5, label + ' route block inside detail panel: ' + JSON.stringify(st));
  assert.ok(st.scrollW <= st.clientW + 1, label + ' route text not clipped horizontally: ' + st.scrollW + '>' + st.clientW);
  assert.ok(st.panelScrollW <= st.panelClientW + 1, label + ' detail panel no horizontal overflow');
  assert.ok(st.panelRight <= st.vw + 0.5 && st.panelLeft >= -0.5, label + ' detail panel inside viewport');
  assert.doesNotMatch(st.text, /undefined|null|\{\}|\[object/, label + ' no leaks: ' + st.text);
}

const VIEWPORTS = [
  [{ width: 375, height: 812 }, 'iPhone portrait 375x812'],
  [{ width: 390, height: 844 }, 'iPhone portrait 390x844'],
  [{ width: 844, height: 390 }, 'iPhone landscape 844x390'],
  [{ width: 932, height: 430 }, 'iPhone landscape 932x430'],
  [{ width: 768, height: 1024 }, 'iPad portrait 768x1024'],
  [{ width: 1024, height: 768 }, 'iPad landscape 1024x768'],
];

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || '/usr/bin/chromium', args: ['--no-sandbox'] });
  let checks = 0;
  try {
    for (const [vp, label] of VIEWPORTS) {
      {
        const { context, page, errors } = await openPage(browser, vp, ENRICHED);
        try {
          assert.ok(await selectByFind(page, 'AAL618'), label + ' detail opened');
          const st = await routeState(page);
          assert.equal(st.text, 'Airline: American Airlines\nDeparture: Scottsdale, AZ \u2014 Scottsdale Airport (KSDL)\nArrival: Phoenix, AZ \u2014 Phoenix Sky Harbor International Airport (PHX / KPHX)\n(callsign route)', label + ' enriched text: ' + JSON.stringify(st.text));
          assert.doesNotMatch(st.text, /^(Departure|Arrival): K[A-Z]{3}$/m, label + ' no bare K designator');
          checkBounds(st, label + ' enriched');
          assert.deepEqual(errors, [], label + ' page errors');
          checks++;
          console.log('PASS ' + label + ' enriched: ' + JSON.stringify(st.text));
        } finally { await context.close(); }
      }
      {
        const { context, page, errors } = await openPage(browser, vp, LONG);
        try {
          assert.ok(await selectByFind(page, 'AAL618'), label + ' detail opened (long)');
          const st = await routeState(page);
          assert.match(st.text, /Departure: Dallas-Fort Worth, TX \u2014 Dallas Fort Worth International Airport \(DFW \/ KDFW\)/, label + ' long departure: ' + st.text);
          assert.match(st.text, /Arrival: Minneapolis, MN \u2014 Minneapolis-Saint Paul International Airport \(MSP \/ KMSP\)/, label + ' long arrival: ' + st.text);
          checkBounds(st, label + ' long names');
          assert.deepEqual(errors, [], label + ' page errors');
          checks++;
          console.log('PASS ' + label + ' long names fit (route ' + Math.round(st.left) + '-' + Math.round(st.right) + ' of ' + st.vw + ', scroll ' + st.scrollW + '/' + st.clientW + ')');
        } finally { await context.close(); }
      }
    }
    {
      const { context, page, errors } = await openPage(browser, { width: 390, height: 844 }, BARE);
      try {
        assert.ok(await selectByFind(page, 'AAL618'), 'bare detail opened');
        const st = await routeState(page);
        assert.equal(st.text, 'Airline: Alaska Airlines\nDeparture: KTUS\nArrival: KSEA\n(callsign route)', 'untranslatable codes still shown as codes: ' + st.text);
        checkBounds(st, 'bare');
        assert.deepEqual(errors, []);
        checks++;
        console.log('PASS unknown code fallback unchanged');
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log('PASS route airport names browser: ' + checks + ' checks');
})().catch(e => { console.error(e); process.exitCode = 1; });
