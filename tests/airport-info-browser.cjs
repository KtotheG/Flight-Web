'use strict';
/* FC-74 tap-on-airport info (real Chromium): tapping an airport marker opens the Airport Info
 * panel with ATIS, METAR, TAF, runways, frequencies and supplemental info; major (KTUS/KPHX) and
 * smaller (KRYN/KSDL) fields render cleanly with no raw JSON / {} / undefined leaks; aircraft taps
 * keep priority; close / switch / empty-map dismissal works; zero overflow or clipping on iPhone
 * portrait (375x812, 390x844), iPhone landscape (844x390, 932x430) and iPad (768x1024, 1024x768).
 * Also checks the live server's /api/airport when FC74_LIVE=1.
 * Run: node tests/airport-info-browser.cjs [path/to/web] */
const { chromium } = require('playwright');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const { spawn } = require('node:child_process');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../web'));
const repo = path.resolve(__dirname, '..');

const now = () => Math.floor(Date.now() / 1000);
const STATIONS = [
  { icaoId: 'KTUS', lat: 32.1150, lon: -110.9381, fltCat: 'VFR' },
  { icaoId: 'KRYN', lat: 32.1422, lon: -111.1750, fltCat: 'VFR' },
  { icaoId: 'KPHX', lat: 33.4353, lon: -112.0059, fltCat: 'VFR' },
  { icaoId: 'KSDL', lat: 33.6229, lon: -111.9110, fltCat: 'MVFR' },
];
function info(code) {
  const base = {
    KTUS: { name: 'Tucson International Airport', city: 'Tucson', iata: 'TUS', elevation_ft: 2643, lat: 32.115, lon: -110.93805,
      atis: { available: true, text: 'ATIS-OBSERVED 2026-12-26T19:31:15Z\nTUS ATIS INFO B 1853Z. 00000KT 10SM CLR 14/M08 A3032.', source: 'ATIS Relay (FAA D-ATIS)' },
      taf: { available: true, periods: ['2618Z-2619Z: wind 160 deg at 6 kt, visibility 6+ SM, Clear', 'FM 2619Z-2705Z: wind 060 deg at 5 kt, visibility 6+ SM, Clear'], raw: 'TAF KTUS 261723Z 2618/2718 16006KT P6SM SKC FM261900 06005KT P6SM SKC' },
      runways: [{ id: '04/22', length_ft: 7000, width_ft: 150, surface: 'Asphalt', lighted: true, closed: false }, { id: '12/30', length_ft: 10996, width_ft: 150, surface: 'Asphalt', lighted: true, closed: false }],
      frequencies: [{ type: 'ATIS', mhz: '123.8', note: '' }, { type: 'Tower', mhz: '118.3', note: '' }, { type: 'Ground', mhz: '124.4', note: '' }, { type: 'Approach/Departure', mhz: '119.4', note: 'APP/DEP' }],
      supplemental: [{ label: 'Type', value: 'Large airport' }, { label: 'Tower', value: 'Control tower' }, { label: 'Beacon', value: 'Lighted beacon' }] },
    KPHX: { name: 'Phoenix Sky Harbor International Airport', city: 'Phoenix', iata: 'PHX', elevation_ft: 1135, lat: 33.4353, lon: -112.0059,
      atis: { available: true, text: 'PHX ATIS INFO H 1851Z. 05011KT 10SM CLR 17/M09 A3031. SIMUL APCHS TO PARL RWYS IN USE. DEPARTING RWY 7L.', source: 'ATIS Relay (FAA D-ATIS)' },
      taf: { available: true, periods: ['2618Z-2700Z: wind 090 deg at 5 kt, visibility 6+ SM, Clear'], raw: 'TAF KPHX 261720Z 2618/2724 09005KT P6SM SKC' },
      runways: [{ id: '07L/25R', length_ft: 10300, width_ft: 150, surface: 'Asphalt', lighted: true, closed: false }, { id: '08/26', length_ft: 11489, width_ft: 150, surface: 'Concrete', lighted: true, closed: false }],
      frequencies: [{ type: 'ATIS', mhz: '127.575', note: '' }, { type: 'Tower', mhz: '118.7', note: 'RWAY 08-26' }, { type: 'Ground', mhz: '119.75', note: 'NORTH' }],
      supplemental: [{ label: 'Type', value: 'Large airport' }, { label: 'Ownership', value: 'Public' }] },
    KRYN: { name: 'Ryan Field', city: 'Tucson', iata: '', elevation_ft: 2417, lat: 32.1422, lon: -111.175,
      atis: { available: false, note: 'KRYN does not publish FAA Digital ATIS (D-ATIS). Listen on AWOS 133.35 MHz.' },
      taf: { available: false, note: 'KRYN does not publish a TAF.' },
      runways: [{ id: '06L/24R', length_ft: 4900, width_ft: 75, surface: 'Asphalt', lighted: false, closed: false }, { id: '06R/24L', length_ft: 5500, width_ft: 75, surface: 'Asphalt', lighted: true, closed: false }],
      frequencies: [{ type: 'AWOS', mhz: '133.35', note: 'AWOS 3' }, { type: 'Tower', mhz: '125.8', note: '' }, { type: 'CTAF', mhz: '125.8', note: '' }],
      supplemental: [{ label: 'Type', value: 'Small airport' }] },
    KSDL: { name: 'Scottsdale Airport', city: 'Scottsdale', iata: 'SCF', elevation_ft: 1510, lat: 33.6229, lon: -111.911,
      atis: { available: false, note: 'KSDL does not publish FAA Digital ATIS (D-ATIS). Listen on ATIS 118.6 MHz.' },
      taf: { available: true, periods: ['2618Z-2718Z: wind Variable at 3 kt, visibility 6+ SM, Clear'], raw: 'TAF KSDL 261720Z 2618/2718 VRB03KT P6SM SKC' },
      runways: [{ id: '03/21', length_ft: 8249, width_ft: 100, surface: 'Asphalt', lighted: true, closed: false }],
      frequencies: [{ type: 'ATIS', mhz: '118.6', note: '' }, { type: 'Tower', mhz: '119.9', note: '' }],
      supplemental: [] },
  }[code];
  if (!base) return null;
  return Object.assign({ code, icao: code, region: 'AZ', country: 'US', faa: '',
    metar: { available: true, category: code === 'KSDL' ? 'MVFR' : 'VFR', wind: 'Calm', visibility: '10+ SM', sky: 'Clear', ceiling_ft: null,
      temperature: '14 C / 58 F', dewpoint: '-8 C / 17 F', altimeter: '30.32 inHg', observed: now(), raw: 'METAR ' + code + ' 261853Z 00000KT 10SM CLR 14/M08 A3032' },
    links: [{ label: 'FAA Chart Supplement (d-CS)', url: 'https://www.faa.gov/air_traffic/flight_info/aeronav/digital_products/dafd/' },
      { label: 'AirNav', url: 'https://www.airnav.com/airport/' + code }, { label: 'SkyVector', url: 'https://skyvector.com/airport/' + code },
      { label: 'Evil', url: 'javascript:alert(1)' }],
    sources: 'OurAirports (public domain), AviationWeather.gov, NOAA, ATIS Relay' }, base);
}

const VIEWPORTS = [
  [{ width: 375, height: 812 }, 'iPhone portrait 375x812'],
  [{ width: 390, height: 844 }, 'iPhone portrait 390x844'],
  [{ width: 844, height: 390 }, 'iPhone landscape 844x390'],
  [{ width: 932, height: 430 }, 'iPhone landscape 932x430'],
  [{ width: 768, height: 1024 }, 'iPad portrait 768x1024'],
  [{ width: 1024, height: 768 }, 'iPad landscape 1024x768'],
];

async function openPage(browser, viewport, home, aircraft) {
  const origin = 'https://fc74.test';
  const context = await browser.newContext({ viewport, deviceScaleFactor: viewport.width < 700 || viewport.height < 500 ? 3 : 2,
    isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const page = await context.newPage(), errors = [], airportCalls = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(h => localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: h, range: 250, photo: false, layers: 16 })), home);
  const ac = aircraft || [];
  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac } });
    if (u.pathname === '/api/metar') return r.fulfill({ json: STATIONS.map(s => Object.assign({ obsTime: now(), sourceAt: now() * 1000 }, s)) });
    if (u.pathname === '/api/airport') {
      const code = u.searchParams.get('code'); airportCalls.push(code);
      const body = info(code);
      return body ? r.fulfill({ json: body }) : r.fulfill({ status: 404, json: { error: 'airport unknown' } });
    }
    if (u.pathname === '/api/route') return r.fulfill({ status: 404, json: { error: 'route unknown' } });
    if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
    const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
    return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
  });
  await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(2500);
  return { context, page, errors, airportCalls };
}

async function panelState(page) {
  return page.evaluate(() => {
    const p = document.getElementById('airport-panel'), b = document.getElementById('airport-body');
    const r = p.getBoundingClientRect();
    const close = document.getElementById('airport-close').getBoundingClientRect();
    const links = Array.from(b.querySelectorAll('a')).map(a => a.getAttribute('href'));
    const secs = Array.from(b.querySelectorAll('.airport-section')).map(s => s.querySelector('.airport-h').textContent);
    const clipped = Array.from(b.querySelectorAll('*')).filter(e => {
      const q = e.getBoundingClientRect();
      return q.width > 0 && (q.right > r.right + 1 || q.left < r.left - 1);
    }).map(e => e.className + ':' + e.textContent.slice(0, 30));
    return { hidden: p.classList.contains('hidden'), text: b.innerText, title: document.getElementById('airport-title').textContent,
      left: r.left, right: r.right, top: r.top, bottom: r.bottom, vw: innerWidth, vh: innerHeight,
      scrollW: p.scrollWidth, clientW: p.clientWidth, bodyScrollW: b.scrollWidth, bodyClientW: b.clientWidth,
      close: { left: close.left, right: close.right, top: close.top, bottom: close.bottom, w: close.width, h: close.height },
      detailHidden: document.getElementById('detail-panel').classList.contains('hidden'),
      links, secs, clipped, docScrollW: document.documentElement.scrollWidth };
  });
}

function checkPanel(st, code, label) {
  assert.equal(st.hidden, false, label + ' airport panel visible');
  assert.equal(st.title, 'AIRPORT  /  ' + code, label + ' title ' + st.title);
  for (const s of ['ATIS', 'METAR', 'TAF', 'RUNWAYS', 'FREQUENCIES', 'SUPPLEMENTAL']) assert.ok(st.secs.includes(s), label + ' section ' + s + ' present: ' + st.secs);
  assert.doesNotMatch(st.text, /undefined|\bnull\b|\{\}|\[object|\[\]|"[a-z_]+":/i, label + ' no leaks: ' + st.text);
  assert.ok(st.left >= -0.5 && st.right <= st.vw + 0.5, label + ' panel inside viewport horizontally ' + JSON.stringify([st.left, st.right, st.vw]));
  assert.ok(st.top >= -0.5 && st.bottom <= st.vh + 0.5, label + ' panel inside viewport vertically ' + JSON.stringify([st.top, st.bottom, st.vh]));
  assert.ok(st.scrollW <= st.clientW + 1 && st.bodyScrollW <= st.bodyClientW + 1, label + ' no horizontal overflow ' + st.scrollW + '/' + st.clientW);
  assert.ok(st.docScrollW <= st.vw + 1, label + ' page no horizontal overflow');
  assert.deepEqual(st.clipped, [], label + ' no clipped content ' + JSON.stringify(st.clipped));
  assert.ok(st.close.w >= 40 && st.close.h >= 30, label + ' close button sized ' + JSON.stringify(st.close));
  assert.ok(st.close.left >= st.left - 0.5 && st.close.right <= st.right + 0.5 && st.close.top >= st.top - 0.5 && st.close.bottom <= st.bottom + 0.5,
    label + ' close button inside panel ' + JSON.stringify(st.close));
  assert.ok(st.links.length >= 2 && st.links.every(h => /^https:\/\//.test(h)), label + ' safe links only ' + JSON.stringify(st.links));
}

async function tapCanvas(page, x, y) {
  await page.touchscreen.tap(x, y);
  await page.waitForTimeout(900);
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || '/usr/bin/chromium', args: ['--no-sandbox'] });
  let checks = 0;
  try {
    for (const [vp, label] of VIEWPORTS) {
      // Tucson view: KTUS at center, KRYN about 13 NM west.
      const { context, page, errors, airportCalls } = await openPage(browser, vp, { lat: 32.1150, lon: -110.9381 });
      try {
        const canvas = await page.locator('#radar').boundingBox();
        assert.ok(canvas, label + ' canvas');
        await tapCanvas(page, canvas.x + canvas.width / 2, canvas.y + canvas.height / 2);
        let st = await panelState(page);
        checkPanel(st, 'KTUS', label + ' KTUS');
        assert.match(st.text, /Tucson International Airport/);
        assert.match(st.text, /Tucson, AZ/);
        assert.match(st.text, /TUS ATIS INFO B/);
        assert.match(st.text, /VFR/);
        assert.match(st.text, /METAR KTUS/);
        assert.match(st.text, /TAF KTUS/);
        assert.match(st.text, /10,996 x 150 ft/);
        assert.match(st.text, /118\.3 MHz/);
        assert.match(st.text, /Control tower/);
        assert.match(st.text, /NM from map center/);
        checks++;
        console.log('PASS ' + label + ' KTUS tap opens Airport Info (' + Math.round(st.left) + '-' + Math.round(st.right) + ' of ' + st.vw + ')');
        // Close button dismisses.
        await page.tap('#airport-close');
        await page.waitForTimeout(300);
        st = await panelState(page);
        assert.equal(st.hidden, true, label + ' close button hides airport panel');
        checks++;
        // Smaller field KRYN: project by tapping relative offset. Use generous search: scan taps around expected spot.
        const opened = await tapAirportByScan(page, canvas, 'KRYN');
        assert.ok(opened, label + ' KRYN tap opens panel');
        st = await panelState(page);
        checkPanel(st, 'KRYN', label + ' KRYN');
        assert.match(st.text, /Ryan Field/);
        assert.match(st.text, /does not publish FAA Digital ATIS \(D-ATIS\)\. Listen on AWOS 133\.35 MHz\./);
        assert.match(st.text, /KRYN does not publish a TAF\./);
        assert.match(st.text, /AWOS/);
        checks++;
        console.log('PASS ' + label + ' KRYN (no D-ATIS / no TAF) renders clean fallback notes');
        // Empty map tap closes the airport panel.
        const ex = canvas.x + canvas.width * 0.5, ey = canvas.y + canvas.height * 0.30;
        await tapCanvas(page, ex, ey);
        st = await panelState(page);
        assert.equal(st.hidden, true, label + ' empty map tap closes airport panel');
        checks++;
        assert.deepEqual(errors, [], label + ' page errors');
      } finally { await context.close(); }
    }
    // Phoenix view: KPHX and KSDL, plus aircraft priority and switching.
    for (const [vp, label] of [VIEWPORTS[1], VIEWPORTS[2], VIEWPORTS[5]]) {
      const plane = { hex: 'a1b2c3', flight: 'AAL618', lat: 33.4353, lon: -112.0059, seen: 0, seen_pos: 0, track: 90 };
      const plane2 = { hex: 'b2c3d4', flight: 'SWA42', lat: 33.4353 + 0.30, lon: -112.0059, seen: 0, seen_pos: 0, track: 90 };
      const { context, page, errors } = await openPage(browser, vp, { lat: 33.4353, lon: -112.0059 }, [plane, plane2]);
      try {
        const canvas = await page.locator('#radar').boundingBox();
        const cx = canvas.x + canvas.width / 2, cy = canvas.y + canvas.height / 2;
        await tapCanvas(page, cx, cy);
        let st = await panelState(page);
        assert.equal(st.hidden, true, label + ' aircraft on top of KPHX wins the tap');
        assert.equal(st.detailHidden, false, label + ' aircraft detail opens instead');
        checks++;
        // Tap KSDL: when the aircraft panel covers that marker (landscape side panel), close the
        // aircraft panel first; otherwise the airport tap itself must replace the aircraft panel.
        const kp = await airportPoint(page, canvas, 'KSDL', { lat: 33.4353, lon: -112.0059 });
        const covered = await page.evaluate(([x, y]) => { const e = document.elementFromPoint(x, y); return !e || e.id !== 'radar'; }, kp);
        if (covered) {
          await page.tap('#detail-close');
          await page.waitForTimeout(300);
          assert.equal((await panelState(page)).detailHidden, true, label + ' aircraft close button works');
        }
        assert.ok(await tapAirportByScan(page, canvas, 'KSDL'), label + ' KSDL opens');
        if (!covered) assert.equal((await panelState(page)).detailHidden, true, label + ' aircraft panel closed when airport opens');
        st = await panelState(page);
        checkPanel(st, 'KSDL', label + ' KSDL');
        assert.match(st.text, /Scottsdale Airport/);
        assert.match(st.text, /Listen on ATIS 118\.6 MHz/);
        assert.match(st.text, /MVFR/);
        checks++;
        // Tap another aircraft (north of KPHX, clear of the portrait bottom sheet): aircraft panel replaces airport panel.
        const ppn = Math.min(canvas.width, canvas.height) * (canvas.height >= canvas.width ? 0.40 : 0.415) / 25;
        const k = 40075016.686 / 1852 * Math.cos(33.4353 * Math.PI / 180);
        const my = lat => { const r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2; };
        const py = canvas.y + canvas.height / 2 + (my(plane2.lat) - my(33.4353)) * ppn * k;
        await tapCanvas(page, cx, py);
        st = await panelState(page);
        assert.equal(st.hidden, true, label + ' aircraft tap closes airport panel');
        assert.equal(st.detailHidden, false, label + ' aircraft panel shown after aircraft tap');
        checks++;
        assert.deepEqual(errors, [], label + ' page errors');
        console.log('PASS ' + label + ' aircraft priority + switching between aircraft and KSDL panels');
      } finally { await context.close(); }
    }
  } finally { await browser.close(); }
  console.log('PASS airport info browser: ' + checks + ' checks');
})().catch(e => { console.error(e); process.exitCode = 1; });

async function airportPoint(page, canvas, code, home) {
  // Same projection as web/app.js project(): view centred on home, radius = S.range/10 NM.
  const s = STATIONS.find(x => x.icaoId === code);
  const portrait = canvas.height >= canvas.width;
  const ppn = Math.min(canvas.width, canvas.height) * (portrait ? 0.40 : 0.415) / 25;
  const mercY = lat => { const r = lat * Math.PI / 180; return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2; };
  const k = 40075016.686 / 1852 * Math.cos(home.lat * Math.PI / 180);
  const x = canvas.width / 2 + (s.lon - home.lon) / 360 * ppn * k;
  const y = canvas.height / 2 + (mercY(s.lat) - mercY(home.lat)) * ppn * k;
  return [canvas.x + x, canvas.y + y];
}
async function tapAirportByScan(page, canvas, code) {
  const home = code === 'KSDL' ? { lat: 33.4353, lon: -112.0059 } : { lat: 32.1150, lon: -110.9381 };
  const [x, y] = await airportPoint(page, canvas, code, home);
  for (const [dx, dy] of [[0, 0], [0, -19], [6, 0], [-6, 0], [0, 6], [0, -6]]) {
    await page.touchscreen.tap(x + dx, y + dy);
    await page.waitForTimeout(500);
    const t = await page.evaluate(() => {
      const p = document.getElementById('airport-panel');
      return p.classList.contains('hidden') ? '' : document.getElementById('airport-title').textContent;
    });
    if (t === 'AIRPORT  /  ' + code) return true;
  }
  return false;
}
