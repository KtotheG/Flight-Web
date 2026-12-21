'use strict';
/* v34 Codex HOLD browser regressions (real Chromium):
 *  3. Follow recovery: followed UAL618 lost > 60 s, reacquired at a new position WITHOUT a callsign
 *     (stale identity), then a fresh permitted callsign UAL619 arrives with seen=0, seen_pos=5 and an
 *     unchanged position -> stale flag cleared, route lookup re-enabled and route shown.
 *  4. Zoomed free-map pinch with the canvas offset to (80,120) and Follow off: the geographic point
 *     under the pinch midpoint stays under the midpoint.
 * Run: node tests/v34-codex-hold-browser.cjs [web dir] */
const { chromium } = require('playwright');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../web'));
const origin = 'https://v34hold.test';
const passes = [];

async function followRecovery(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const page = await context.newPage(), errors = [], routeReqs = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.clock.install();
  await page.addInitScript(() => localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32.1, lon: -110.9 }, range: 1150, photo: false })));
  const feed = { phase: 'initial' };
  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    if (u.pathname === '/api/adsb') {
      let ac = [{ hex: 'a1b2c3', flight: 'UAL618', lat: 32.1, lon: -110.9, seen: 0, seen_pos: 0, r: 'N123UA' }];
      if (feed.phase === 'lost') ac = [];
      if (feed.phase === 'back') ac = [{ hex: 'a1b2c3', lat: 32.12, lon: -110.9, seen: 0, seen_pos: 0 }];
      if (feed.phase === 'call') ac = [{ hex: 'a1b2c3', flight: 'UAL619', lat: 32.12, lon: -110.9, seen: 0, seen_pos: 5 }];
      if (feed.phase === 'posonly') ac = [{ hex: 'a1b2c3', lat: 32.12, lon: -110.9, seen: 0, seen_pos: 0 }];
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
    assert.equal(await page.evaluate(() => window.FlightWeb.state().selected), 'a1b2c3', 'UAL618 selected');
    await page.click('#btn-follow');
    await page.clock.runFor(1500);
    assert.equal(await page.evaluate(() => window.FlightWeb.state().followHex), 'a1b2c3', 'following UAL618');
    feed.phase = 'lost';
    await page.clock.runFor(75000);
    feed.phase = 'back'; // t=75: reacquired without callsign
    await page.clock.runFor(6000);
    let st = await routeState();
    assert.ok(st.hidden && !/United Airlines/.test(st.text), 't=75 reacquisition without callsign keeps stale route suppressed: ' + JSON.stringify(st));
    feed.phase = 'call'; // t=80: fresh UAL619, seen=0, seen_pos=5, unchanged position
    await page.clock.runFor(6000);
    const title = await page.evaluate(() => document.getElementById('detail-title').textContent);
    assert.match(title, /UAL619/, 'title shows the fresh callsign: ' + title);
    st = await routeState();
    assert.ok(routeReqs.includes('UAL619'), 'fresh permitted callsign re-enables the route lookup: ' + JSON.stringify(routeReqs));
    assert.ok(!st.hidden && /United Airlines/.test(st.text), 'route shown after fresh callsign with unchanged position: ' + JSON.stringify(st));
    feed.phase = 'posonly';
    await page.clock.runFor(12000);
    st = await routeState();
    assert.ok(!st.hidden && /United Airlines/.test(st.text), 'later position-only rows keep the route: ' + JSON.stringify(st));
    assert.deepEqual(errors, []);
    passes.push('follow recovery: t=75 no callsign suppressed, t=80 UAL619 (seen_pos=5, same position) re-enabled route ' + JSON.stringify(routeReqs));
  } finally { await context.close(); }
}

async function offsetPinch(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const page = await context.newPage(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32.1, lon: -110.9 }, range: 250, photo: false })));
  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [] } });
    if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
    const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
    return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
  });
  await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1500);
  try {
    // Free Map (Follow off): pan away from Home.
    await page.mouse.move(200, 420); await page.mouse.down(); await page.mouse.move(240, 450, { steps: 6 }); await page.mouse.up();
    await page.waitForTimeout(800);
    const free = await page.evaluate(() => ({ follow: window.FlightWeb.state().followHex, chip: !document.getElementById('follow-chip').classList.contains('hidden') }));
    assert.ok(!free.follow, 'Follow off');
    // Offset the canvas to (80,120) in client coordinates.
    await page.evaluate(() => { const app = document.getElementById('app'); app.style.left = '80px'; app.style.top = '120px'; app.style.right = 'auto'; app.style.bottom = 'auto'; window.dispatchEvent(new Event('resize')); });
    await page.waitForTimeout(500);
    const rect = await page.evaluate(() => { const r = document.getElementById('radar').getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; });
    assert.ok(Math.abs(rect.left - 80) < 1 && Math.abs(rect.top - 120) < 1, 'canvas offset (80,120): ' + JSON.stringify(rect));
    const before = await page.evaluate(() => ({ view: window.FlightWeb.state().view, range: window.FlightWeb.state().S.range }));
    const mx = rect.left + rect.width / 2, my = rect.top + rect.height / 2;
    await page.evaluate(async ({ mx, my }) => {
      const c = document.getElementById('radar');
      const fire = (type, id, x, y) => c.dispatchEvent(new PointerEvent(type, { pointerId: id, pointerType: 'touch', isPrimary: id === 1, clientX: x, clientY: y, bubbles: true, button: 0 }));
      const wait = ms => new Promise(r => setTimeout(r, ms));
      fire('pointerdown', 1, mx - 40, my); fire('pointerdown', 2, mx + 40, my);
      for (const d of [50, 60, 70, 80, 90]) { fire('pointermove', 1, mx - d, my); fire('pointermove', 2, mx + d, my); await wait(40); }
      fire('pointerup', 1, mx - 90, my); fire('pointerup', 2, mx + 90, my);
    }, { mx, my });
    await page.waitForTimeout(600);
    const after = await page.evaluate(() => ({ view: window.FlightWeb.state().view, range: window.FlightWeb.state().S.range }));
    assert.ok(after.range < before.range * 0.8, 'pinch spread zoomed in: ' + before.range + ' -> ' + after.range);
    const dLat = Math.abs(after.view.lat - before.view.lat), dLon = Math.abs(after.view.lon - before.view.lon);
    assert.ok(dLat < 0.01 && dLon < 0.01, 'geographic point under the centred pinch midpoint stays put at canvas offset (80,120): ' + JSON.stringify({ before, after }));
    assert.deepEqual(errors, []);
    passes.push('offset (80,120) free-map pinch keeps midpoint anchored (range ' + before.range + ' -> ' + after.range + ', drift ' + dLat.toFixed(5) + ',' + dLon.toFixed(5) + ')');
  } finally { await context.close(); }
}

async function routeCards(browser) {
  const cases = [
    ['name-only origin', { kind: 'callsign-route', airline: 'United Airlines', origin: { name: 'San Francisco International Airport' }, destination: { icao_code: 'KDEN', iata_code: 'DEN', municipality: 'Denver' }, source: 'adsbdb.com' },
      [/Airline: United Airlines/, /Departure: San Francisco International Airport/, /Arrival: Denver \(DEN \/ KDEN\)/]],
    ['airline-only', { kind: 'callsign-route', airline: 'United Airlines', origin: null, destination: null, source: 'adsbdb.com', callsign: 'UAL618' },
      [/^Airline: United Airlines$/]],
  ];
  for (const [label, payload, wants] of cases) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.addInitScript(() => localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32.1, lon: -110.9 }, range: 1150, photo: false })));
    await page.route('**/*', async r => {
      const u = new URL(r.request().url());
      if (u.origin !== origin) return r.abort();
      if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: Date.now(), ac: [{ hex: 'a1b2c3', flight: 'UAL618', lat: 32.1, lon: -110.9, seen: 0, seen_pos: 0 }] } });
      if (u.pathname === '/api/route') return r.fulfill({ json: payload });
      if (u.pathname.startsWith('/api/') || u.pathname.startsWith('/tiles/')) return r.fulfill({ status: 404, body: '' });
      const f = path.join(root, u.pathname === '/' ? 'index.html' : u.pathname);
      return fs.existsSync(f) && fs.statSync(f).isFile() ? r.fulfill({ path: f }) : r.fulfill({ status: 404, body: '' });
    });
    await page.goto(origin + '/index.html', { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(1500);
    try {
      await page.mouse.click(195, 422);
      await page.waitForTimeout(1500);
      const st = await page.evaluate(() => { const e = document.getElementById('detail-route'); return { text: e.textContent, hidden: e.classList.contains('hidden') }; });
      assert.ok(!st.hidden && st.text.trim(), label + ' route block visible and not empty: ' + JSON.stringify(st));
      for (const w of wants) assert.match(st.text, w, label + ': ' + JSON.stringify(st));
      assert.doesNotMatch(st.text, /undefined|null|\{\}|Departure: \n|Arrival: $/);
      assert.deepEqual(errors, []);
      passes.push('route card ' + label + ': ' + JSON.stringify(st.text));
    } finally { await context.close(); }
  }
}


async function nonFollowRecovery(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const page = await context.newPage(), errors = [], routeReqs = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.clock.install();
  await page.addInitScript(() => localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32.1, lon: -110.9 }, range: 1150, photo: false })));
  const feed = { phase: 'initial' };
  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    if (u.pathname === '/api/adsb') {
      let ac = [{ hex: 'a1b2c3', flight: 'UAL618', lat: 32.1, lon: -110.9, seen: 0, seen_pos: 0, r: 'N123UA' }];
      if (feed.phase === 'lost') ac = [];
      if (feed.phase === 'back') ac = [{ hex: 'a1b2c3', lat: 32.12, lon: -110.9, seen: 0, seen_pos: 0 }];
      if (feed.phase === 'call') ac = [{ hex: 'a1b2c3', flight: 'UAL619', lat: 32.12, lon: -110.9, seen: 0, seen_pos: 5 }];
      if (feed.phase === 'posonly') ac = [{ hex: 'a1b2c3', lat: 32.12, lon: -110.9, seen: 0, seen_pos: 0 }];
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
    await page.click('#btn-follow');
    await page.clock.runFor(1500);
    assert.equal(await page.evaluate(() => window.FlightWeb.state().followHex), 'a1b2c3', 'following UAL618');
    feed.phase = 'lost';
    await page.clock.runFor(75000);
    feed.phase = 'back';
    await page.clock.runFor(6000); // reacquired without callsign
    let st = await routeState();
    assert.ok(st.hidden && !/United Airlines/.test(st.text), 'reacquisition without callsign keeps stale route suppressed: ' + JSON.stringify(st));
    // Stop following right after the callsign-less reacquisition.
    await page.click('#btn-follow');
    await page.clock.runFor(500);
    assert.equal(await page.evaluate(() => window.FlightWeb.state().followHex), '', 'Follow stopped');
    feed.phase = 'call'; // UAL619 five seconds later, seen=0, seen_pos=5, unchanged position
    await page.clock.runFor(6000);
    const title = await page.evaluate(() => document.getElementById('detail-title').textContent);
    assert.match(title, /UAL619/, 'title shows the fresh callsign with Follow off: ' + title);
    st = await routeState();
    assert.ok(routeReqs.includes('UAL619'), 'fresh permitted callsign re-enables route lookup with Follow off: ' + JSON.stringify(routeReqs));
    assert.ok(!st.hidden && /United Airlines/.test(st.text), 'route shown after fresh callsign with Follow off: ' + JSON.stringify(st));
    feed.phase = 'posonly';
    await page.clock.runFor(12000);
    st = await routeState();
    assert.ok(!st.hidden && /United Airlines/.test(st.text), 'later position-only rows keep the route: ' + JSON.stringify(st));
    assert.deepEqual(errors, []);
    passes.push('non-follow recovery: Follow stopped after callsign-less reacquisition, UAL619 (seen_pos=5) re-enabled route ' + JSON.stringify(routeReqs));
  } finally { await context.close(); }
}

async function partialRouteTtl(browser) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  const page = await context.newPage(), errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.clock.install();
  await page.addInitScript(() => localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32.1, lon: -110.9 }, range: 1150, photo: false })));
  const route = { full: false, calls: 0 };
  await page.route('**/*', async r => {
    const u = new URL(r.request().url());
    if (u.origin !== origin) return r.abort();
    if (u.pathname === '/api/adsb') return r.fulfill({ headers: { 'X-Flight-Aircraft-Source': 'adsb.lol' }, json: { now: await page.evaluate(() => Date.now()), ac: [{ hex: 'a1b2c3', flight: 'UAL618', lat: 32.1, lon: -110.9, seen: 0, seen_pos: 0 }] } });
    if (u.pathname === '/api/route') {
      route.calls++;
      // Airline-only 200 while the alternate provider timed out; full endpoints once it recovers.
      return r.fulfill({ json: route.full
        ? { kind: 'callsign-route', airline: 'United Airlines', origin: { icao_code: 'KEWR', iata_code: 'EWR' }, destination: { icao_code: 'KDEN', iata_code: 'DEN' }, source: 'adsbdb.com' }
        : { kind: 'callsign-route', airline: 'United Airlines', origin: null, destination: null, source: 'adsbdb.com', callsign: 'UAL618' } });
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
    await page.clock.runFor(3000);
    let st = await routeState();
    assert.ok(!st.hidden && /Airline: United Airlines/.test(st.text) && !/Departure/.test(st.text), 'airline-only partial route shown: ' + JSON.stringify(st));
    const c1 = route.calls;
    await page.clock.runFor(30000);
    assert.equal(route.calls, c1, 'partial route not re-requested before its 60 s TTL');
    route.full = true; // alternate provider recovered
    await page.clock.runFor(40000);
    assert.ok(route.calls > c1, 'partial route re-requested after TTL: ' + c1 + ' -> ' + route.calls);
    st = await routeState();
    assert.ok(!st.hidden && /Departure: /.test(st.text) && /Arrival: /.test(st.text) && /DEN/.test(st.text), 'full endpoints picked up after partial TTL: ' + JSON.stringify(st));
    const c2 = route.calls;
    await page.clock.runFor(90000);
    assert.equal(route.calls, c2, 'complete route stays cached (no further refresh)');
    assert.deepEqual(errors, []);
    passes.push('partial route cache TTL: airline-only held <60 s (' + c1 + ' calls), refreshed after TTL (' + route.calls + ' calls), full EWR->DEN shown, complete route cached');
  } finally { await context.close(); }
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE || undefined, args: ['--no-sandbox'] });
  try {
    await followRecovery(browser);
    await offsetPinch(browser);
    await routeCards(browser);
    await nonFollowRecovery(browser);
    await partialRouteTtl(browser);
    console.log('PASS v34 Codex HOLD browser: ' + passes.join('; '));
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
