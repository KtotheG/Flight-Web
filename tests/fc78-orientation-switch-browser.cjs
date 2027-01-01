'use strict';
/* FC-78: repeated iPhone portrait <-> landscape rotations must keep the top bar,
 * Controls and footer fully inside the viewport with no document scroll or stale canvas px. */
const { chromium } = require('playwright');
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const root = path.resolve(process.argv[2] || path.join(__dirname, '../web'));
const origin = 'https://fc78.test';

const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
assert.match(html, /name="viewport"[^>]*width=device-width/);
const css = fs.readFileSync(path.join(root, 'app.css'), 'utf8');
assert.match(css, /-webkit-text-size-adjust:\s*100%/, 'text-size-adjust locked');
assert.match(css, /#radar \{[^}]*max-width: max\(100vw, 100%\); max-height: max\(100vh, 100%\)/, 'stale canvas px capped to viewport');

async function measure(page) {
  return page.evaluate(() => {
    const vw = window.innerWidth, vh = window.innerHeight;
    const bad = [];
    const check = (el, name) => {
      const b = el.getBoundingClientRect();
      if (b.width <= 0 || b.height <= 0) return;
      if (b.top < -0.5 || b.left < -0.5 || b.right > vw + 0.5 || b.bottom > vh + 0.5) bad.push(name + ' ' + [b.left, b.top, b.right, b.bottom].map(Math.round).join(','));
    };
    check(document.getElementById('topbar'), 'topbar');
    document.querySelectorAll('#topbar .brand, #topbar button').forEach(e => check(e, e.id || 'brand'));
    check(document.getElementById('btn-controls'), 'controls');
    check(document.getElementById('bottom'), 'footer');
    document.querySelectorAll('#bottom span').forEach(e => check(e, e.id));
    const c = document.getElementById('radar'), app = document.getElementById('app');
    const cb = c.getBoundingClientRect(), ab = app.getBoundingClientRect();
    return { vw, vh, bad, sw: document.documentElement.scrollWidth, sh: document.documentElement.scrollHeight, sx: scrollX, sy: scrollY,
      cstyle: c.getAttribute('style') || '', canvas: [cb.left, cb.top, cb.right, cb.bottom].map(Math.round).join(','),
      app: [ab.left, ab.top, ab.right, ab.bottom].map(Math.round).join(','), meta: document.querySelector('meta[name=viewport]').content };
  });
}

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  let checks = 0;
  for (const [pw, ph] of [[390, 844], [430, 932]]) {
    const context = await browser.newContext({ viewport: { width: pw, height: ph }, deviceScaleFactor: 3, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
    const page = await context.newPage(), errors = [];
    page.on('pageerror', e => errors.push(e.message));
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
    const seq = [[pw, ph], [ph, pw], [pw, ph], [ph, pw], [pw, ph], [ph, pw], [pw, ph]];
    for (let i = 0; i < seq.length; i++) {
      const [w, h] = seq[i];
      await page.setViewportSize({ width: w, height: h });
      await page.evaluate(() => window.dispatchEvent(new Event('orientationchange')));
      // Sample early (before settle) and after the iOS settle passes.
      for (const wait of [60, 900]) {
        await page.waitForTimeout(wait);
        const m = await measure(page);
        const label = pw + 'x' + ph + ' cycle ' + i + ' ' + w + 'x' + h + ' +' + wait + 'ms ';
        assert.deepEqual(m.bad, [], label + 'clipped: ' + m.bad.join(' | '));
        assert.ok(m.sw <= m.vw, label + 'scrollWidth ' + m.sw + ' > ' + m.vw);
        assert.ok(m.sh <= m.vh, label + 'scrollHeight ' + m.sh + ' > ' + m.vh);
        assert.equal(m.sx, 0, label + 'scrollX'); assert.equal(m.sy, 0, label + 'scrollY');
        
        assert.equal(m.canvas, '0,0,' + w + ',' + h, label + 'canvas fills viewport, got ' + m.canvas);
        assert.equal(m.app, '0,0,' + w + ',' + h, label + '#app fills viewport, got ' + m.app);
        const extra = await page.evaluate(() => {
          const f = document.getElementById('bottom').getBoundingClientRect();
          const set = document.getElementById('btn-settings');
          const sb = set.getBoundingClientRect();
          return { footerBottom: f.bottom, settingsRight: sb.right, settingsClipped: set.scrollWidth > set.clientWidth + 1, settingsText: set.textContent.trim(), vh: innerHeight, vw: innerWidth };
        });
        assert.ok(Math.abs(extra.footerBottom - extra.vh) <= 1, label + 'footer flush with bottom, got ' + extra.footerBottom);
        assert.ok(extra.settingsRight <= extra.vw + 0.5, label + 'SETTINGS right ' + extra.settingsRight);
        assert.equal(extra.settingsClipped, false, label + 'SETTINGS text clipped');
        assert.match(extra.settingsText, /SETTINGS/);
        assert.doesNotMatch(m.meta, /maximum-scale/, label + 'viewport meta restored');
        checks++;
      }
    }
    assert.deepEqual(errors, [], 'page errors');
    await context.close();
  }
  await browser.close();
  console.log('fc78 orientation-switch browser: PASS (' + checks + ' viewport checks)');
})().catch(e => { console.error(e); process.exit(1); });
