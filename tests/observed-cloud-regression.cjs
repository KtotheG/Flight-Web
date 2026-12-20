'use strict';
const assert = require('node:assert/strict'), fs = require('node:fs');
const source = fs.readFileSync('web/app.js','utf8'), html=fs.readFileSync('web/index.html','utf8');
assert.doesNotMatch(source, /cur\.cloud_cover|typeof c\.cloud|cloud_cover&/, 'Cloud must not use forecast circles');
assert.match(source,/\/api\/observed-cloud/);
assert.match(html,/aria-label="Observed cloud cover"/);
