'use strict';
/* FC-74 tap-on-airport info (client wiring): the canvas tap handler checks aircraft first, then
 * airport markers, then closes panels on an empty-map tap; the Airport Info panel renders with
 * textContent only (no innerHTML of upstream data), filters links to https, and guards leaks. */
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const app = fs.readFileSync(process.argv[2] || path.join(__dirname, '../web/app.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../web/index.html'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '../web/app.css'), 'utf8');
let checks = 0;
const up = app.indexOf("canvas.addEventListener('pointerup'");
const handler = app.slice(up, app.indexOf("canvas.addEventListener('contextmenu'", up));
const plane = handler.indexOf('if (best) { notice');
const airport = handler.indexOf('airportAtPoint(pt');
const empty = handler.indexOf('if (selectedAirport) closeAirportInfo();');
assert.ok(plane > 0 && airport > plane && empty > airport, 'aircraft hit first, then airport, then empty-map close');
checks++;
assert.match(handler, /selectedAirport = ''; \+\+airportInfoSeq; selectAircraft\(best\)/, 'aircraft tap closes airport panel');
checks++;
assert.match(app, /function airportAtPoint\(pt, touch\) \{[\s\S]*touch \? 24 : 18/, 'generous touch hit radius');
checks++;
assert.match(app, /if \(selected\) \{ selectedAirport = ''; \+\+airportInfoSeq; \}/, 'selecting aircraft clears airport selection');
checks++;
const render = app.slice(app.indexOf('function renderAirportInfo'), app.indexOf('function openAirportInfo'));
for (const s of ["'ATIS'", "'METAR'", "'TAF'", "'RUNWAYS'", "'FREQUENCIES'", "'SUPPLEMENTAL'"]) assert.ok(render.includes('airportSection(body, ' + s + ')'), 'section ' + s);
assert.ok(!/innerHTML/.test(render), 'panel never uses innerHTML');
assert.match(render, /\^https:\\\/\\\/\(www\\\.faa\\\.gov\|www\\\.airnav\\\.com\|skyvector\\\.com\)\\\//, 'links restricted to https FAA/AirNav/SkyVector');
checks += 3;
assert.match(app, /fetch\('\/api\/airport\?code=' \+ encodeURIComponent\(code\)/, 'same-origin airport request with encoded code');
checks++;
assert.match(html, /id="airport-panel"[\s\S]*id="airport-close"/, 'airport panel and close button in markup');
checks++;
assert.match(css, /\.airport-body \{[^}]*overflow-wrap: anywhere/, 'long ATIS/TAF text wraps');
checks++;
assert.match(app, /show\(\$\('airport-panel'\), aptOpen\)/, 'panel visibility follows selection');
checks++;
console.log('PASS airport info client wiring: ' + checks + ' checks');
