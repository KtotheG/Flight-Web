'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = process.argv[2] || path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'web/app.js'), 'utf8');
const start = src.indexOf("$('btn-wifi').addEventListener('click'");
const end = src.indexOf("$('notice-close').addEventListener", start);
assert.ok(start >= 0 && end > start);
function dialog(overrides) {
  const notice = {};
  const nodes = {'btn-wifi': {addEventListener(type, handler) { assert.equal(type, 'click'); handler(); }},
    'btm-wifi': {textContent: 'fixture network'}, 'notice-text': notice};
  vm.runInNewContext(src.slice(start, end), {
    $: id => nodes[id], show() {}, feedOk: true,
    navigator: {onLine: true}, Date: {now: () => 100000}, lastUpdate: 99000, lastSourceLagMs: 0, ...overrides,
  });
  return notice.textContent.split('\n').find(line => line.startsWith('Aircraft feed: '));
}
assert.equal(dialog({provider:'airplanes.live'}), 'Aircraft feed: airplanes.live via proxy');
assert.equal(dialog({provider:'adsb.lol'}), 'Aircraft feed: adsb.lol via proxy');
assert.equal(dialog({provider:''}), 'Aircraft feed: responding (provider unverified)');
assert.equal(dialog({provider:'unverified.example'}), 'Aircraft feed: responding (provider unverified)');
assert.equal(dialog({provider:'airplanes.live', feedOk:false}), 'Aircraft feed: unavailable');
assert.equal(dialog({provider:'airplanes.live', lastUpdate:30000}), 'Aircraft feed: stale');
assert.equal(dialog({provider:'airplanes.live', lastUpdate:99000, lastSourceLagMs:61000}), 'Aircraft feed: stale');
assert.equal(dialog({provider:'airplanes.live', navigator:{onLine:false}}), 'Aircraft feed: unavailable');
for (const file of ['README.md', 'web/index.html']) {
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  assert.doesNotMatch(text, /automatically\s+if\s+the\s+(?:live\s+)?aircraft\s+feed/i);
}
console.log('PASS Connection provider, offline, lag and documentation');
