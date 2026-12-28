'use strict';
/* FC-77: hosted apps.grok.bot edge limiter (HTML 429) blanked satellite tiles and stalled
   the ADS-B feed on cold 152 NM landscape opens with WX on. */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const root = path.join(__dirname, '..');
const app = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
const cloud = fs.readFileSync(path.join(root, 'observed_cloud.py'), 'utf8');
const precip = fs.readFileSync(path.join(root, 'observed_precip.py'), 'utf8');

// Edge HTML 429 is detected on API/weather fetches and on hosted satellite tile fetches.
assert.match(app, /if \(r\.status === 429\) noteHostRateLimit\(r\);/);
assert.match(app, /if \(r && r\.status === 429\) noteHostRateLimit\(r\);/);
assert.match(app, /text\\\/html/);
assert.match(app, /apps\\\.grok\\\.bot\$/);
// Hosted satellite tiles load through fetch so the 429 status is visible.
assert.match(app, /hostedEdge\(\) && photoTileFetchSupported\(\)\) loadPhotoTileViaFetch/);
// New satellite tiles and weather tiles wait out the edge hold; retries do not re-trip it.
assert.match(app, /hostEdgeHeld\(now\)\)\) return null;/);
assert.match(app, /if \(hostEdgeHeld\(now\)\) \{ schedule\(hostEdgeHoldUntil - now\); return; \}/);
assert.match(app, /if \(hostEdgeHeld\(now\)\) return false;/);
// Weather tiles yield to the satellite base on the hosted edge and load 2 at a time.
assert.match(app, /hostedEdge\(\) \? 2 : 6/);
assert.match(app, /observedTilesOpenAt = Date\.now\(\) \+ 6000/);
// iOS resume recovery.
assert.match(app, /addEventListener\('pageshow'/);
assert.match(app, /releaseAbandonedTiles\(\);/);
// Relay JSON 429 quota handling is untouched.
assert.match(app, /noteAdsbQuota\(error\.retryAfter, rejectedAt\);/);
// Server render slots wait briefly instead of answering 429 immediately.
assert.match(cloud, /self\.render_slots\.acquire\(timeout=RENDER_WAIT\)/);
assert.match(precip, /self\._slots\.acquire\(timeout=2\.0\)/);
console.log('PASS fc77: hosted edge 429 hold, satellite fetch status, weather yield, resume recovery, render slot wait');
