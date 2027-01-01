'use strict';
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const PORT = 8796;
const { spawn } = require('node:child_process');
const path = require('node:path');
const root = path.join(__dirname, '..');
const py = process.env.PYTHON || path.join(process.env.HOME, 'fc72-route/venv/bin/python');

function startServer() {
  return spawn(py, ['server.py', String(PORT)], { cwd: root, env: { ...process.env, PORT: String(PORT), FLIGHT_WEB_QUIET: '1' }, stdio: 'ignore' });
}

(async () => {
  const server = startServer();
  await new Promise(r => setTimeout(r, 1200));
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
  const viewports = [
    { width: 375, height: 812 }, { width: 390, height: 844 },
    { width: 844, height: 390 }, { width: 932, height: 430 },
    { width: 768, height: 1024 }, { width: 1024, height: 768 },
  ];
  try {
    for (const vp of viewports) {
      const context = await browser.newContext({ viewport: vp, deviceScaleFactor: 3, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
      const page = await context.newPage();
      await page.addInitScript(() => {
        localStorage.setItem('flight-web-settings-v1', JSON.stringify({ home: { lat: 32.12, lon: -110.94 }, range: 486, photo: true, layers: 0 }));
        window.__labels = [];
        const orig = CanvasRenderingContext2D.prototype.fillText;
        CanvasRenderingContext2D.prototype.fillText = function (text, x, y, ...rest) {
          if (text === 'N' || text === 'E' || text === 'S' || text === 'W') {
            const w = this.measureText(text).width;
            window.__labels.push({ text, x, y, w, cw: this.canvas.clientWidth || this.canvas.width, ch: this.canvas.clientHeight || this.canvas.height });
          }
          return orig.call(this, text, x, y, ...rest);
        };
      });
      const zooms = [];
      page.on('request', r => { const u = new URL(r.url()); if (u.pathname.startsWith('/tiles/eox/')) zooms.push(+u.pathname.split('/')[3]); });
      await page.goto('http://127.0.0.1:' + PORT + '/', { waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(5000);
      const labels = await page.evaluate(() => window.__labels.slice(-40));
      const cov = await page.evaluate(() => { const c = document.getElementById('map-coverage'); return c.classList.contains('hidden') ? '' : c.textContent; });
      const dirs = new Set(labels.map(l => l.text));
      for (const d of ['N', 'E', 'S', 'W']) assert.ok(dirs.has(d), vp.width + 'x' + vp.height + ' missing compass ' + d);
      for (const l of labels) {
        const half = l.w / 2;
        assert.ok(l.x - half >= -0.5 && l.x + half <= l.cw + 0.5, vp.width + 'x' + vp.height + ' compass ' + l.text + ' clipped horizontally ' + JSON.stringify(l));
        assert.ok(l.y >= 0 && l.y <= l.ch, vp.width + 'x' + vp.height + ' compass ' + l.text + ' clipped vertically ' + JSON.stringify(l));
      }
      if (vp.height > vp.width && vp.width <= 430) {
        assert.ok(Math.max(...zooms) >= 10, vp.width + 'x' + vp.height + ' satellite at 48.6 NM requested z' + Math.max(...zooms));
        assert.doesNotMatch(cov, /lower detail/, vp.width + 'x' + vp.height + ' false lower-detail pill: ' + cov);
      }
      console.log('PASS', vp.width + 'x' + vp.height, 'compass inside canvas, satellite z' + Math.max(...zooms), JSON.stringify(cov));
      await context.close();
    }
  } finally {
    await browser.close();
    server.kill();
  }
})().catch(e => { console.error(e); process.exit(1); });
