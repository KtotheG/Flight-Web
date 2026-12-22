'use strict';
/* v30: the optional Cloudflare proxy evicts expired/oldest rate-limit windows
 * instead of clearing every client's counter when the table is full. */
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const file = process.argv[2] || path.join(__dirname, '../worker.js');
const src = fs.readFileSync(file, 'utf8');
let now = 1000000;
class Clock extends Date { static now() { return now; } }
const ctx = { Date: Clock, Response, Request, Headers, URL, URLSearchParams, console, caches: {}, fetch: async () => new Response('') };
vm.createContext(ctx);
vm.runInContext(src.replace(/^export default/m, 'const __default =') + '\nthis.__allow = allow; this.__buckets = buckets; this.__API_LIMIT = API_LIMIT;', ctx);
// Fill the table with 4001 active clients, exhausting client 0's allowance.
for (let i = 0; i <= 4000; i++) for (let n = 0; n < (i === 4000 ? ctx.__API_LIMIT : 1); n++) ctx.__allow('c' + i, 'api');
assert.ok(ctx.__buckets.size <= 4001);
assert.equal(ctx.__allow('c4000', 'api'), false, 'a current exhausted client keeps its limit when other clients fill the table');
let reset = 0;
for (let i = 0; i < 4000; i++) { const b = ctx.__buckets.get('c' + i + ' api'); if (!b || b.n !== 1) reset++; }
assert.ok(reset <= 2, 'filling the table must not reset other active clients, reset ' + reset);
assert.ok(ctx.__buckets.size <= 4001, 'table stays bounded');
// Expired windows are removed before active ones.
now += 11000;
ctx.__allow('fresh', 'api');
assert.ok(ctx.__buckets.size < 10, 'expired windows are pruned, size ' + ctx.__buckets.size);
console.log('PASS v30 proxy rate-limit table evicts expired/oldest windows without resetting active clients');

// ---- v35 review regressions (Graphify + Qodex on PR #12) ----
(async () => {
  const wctx = { Date, Response, Request, Headers, URL, URLSearchParams, console, caches: { default: { match: async () => undefined, put: async () => {} } },
    fetch: async (u) => { fetched.push(String(u && u.url || u)); return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { status: 200, headers: { 'Content-Type': 'image/jpeg' } }); } };
  const fetched = [];
  vm.createContext(wctx);
  vm.runInContext(src.replace(/^export default/m, 'const __default =') + '\nthis.__worker = __default;', wctx);
  const call = (path, origin, env, method = 'GET') => wctx.__worker.fetch(new Request('https://worker.test' + path, { method, headers: origin ? { Origin: origin } : {} }), env);
  // Finding 7: configured origins with uppercase letters match the lowercase browser Origin.
  let res = await call('/healthz', 'https://airspace-personal.apps.grok.bot', { ALLOWED_ORIGINS: 'https://Airspace-Personal.apps.grok.bot/' });
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://airspace-personal.apps.grok.bot', 'uppercase configured origin');
  res = await call('/healthz', 'https://airspace-personal.apps.grok.bot', {}, 'OPTIONS');
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://airspace-personal.apps.grok.bot', 'preflight for default origin');
  // Negative control: an unlisted origin (e.g. GitHub Pages without ALLOWED_ORIGINS) gets no allow header.
  res = await call('/healthz', 'https://ktotheg.github.io', {});
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), null, 'unlisted origin stays disallowed');
  res = await call('/healthz', 'https://ktotheg.github.io', { ALLOWED_ORIGINS: 'https://airspace-personal.apps.grok.bot,https://KtotheG.github.io' });
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://ktotheg.github.io', 'configured GitHub Pages origin');
  res = await call('/healthz', 'https://evil.example', { ALLOWED_ORIGINS: 'https://Airspace-Personal.apps.grok.bot' });
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), null, 'other origins stay disallowed');
  // Finding 3: valid zoom-17 photo tiles with six-digit coordinates reach the upstream.
  for (const p of ['/tiles/eox/17/100000/131071.jpg', '/tiles/eox/17/131071/100000.jpg']) {
    fetched.length = 0;
    res = await call(p, null, {});
    assert.notEqual(res.status, 404, p + ' rejected by the route pattern');
    assert.ok(fetched.length >= 1, p + ' never reached an upstream');
  }
  res = await call('/tiles/eox/17/131072/5.jpg', null, {});
  assert.equal(res.status, 400, 'coordinate outside 2^17 stays out of range');
  console.log('PASS v35 review worker regressions: case-insensitive ALLOWED_ORIGINS, preflight, unlisted origin denied, z17 six-digit photo tiles routed');
})().catch(e => { console.error(e); process.exit(1); });

// ---- v35 Qodex round 2 worker regressions (PR #12) ----
(async () => {
  const wctx = { Date, Response, Request, Headers, URL, URLSearchParams, console, caches: { default: { match: async () => undefined, put: async () => {} } },
    fetch: async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } }) };
  vm.createContext(wctx);
  vm.runInContext(src.replace(/^export default/m, 'const __default =') + '\nthis.__worker = __default;', wctx);
  const call = (origin, env, method = 'GET') => wctx.__worker.fetch(new Request('https://worker.test/healthz', { method, headers: origin ? { Origin: origin } : {} }), env);
  // Default-port normalization: configured https://host:443 / http://host:80 match the browser Origin without the port.
  let res = await call('https://pages.example', { ALLOWED_ORIGINS: 'https://Pages.Example:443/' });
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://pages.example', 'configured :443 origin matches browser Origin');
  res = await call('http://localhost:8080', { ALLOWED_ORIGINS: 'http://localhost:8080' });
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'http://localhost:8080', 'explicit non-default port still matches');
  res = await call('http://plain.example', { ALLOWED_ORIGINS: 'http://plain.example:80' });
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'http://plain.example', 'configured :80 origin matches browser Origin');
  res = await call('https://pages.example:444', { ALLOWED_ORIGINS: 'https://pages.example:443' });
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), null, 'a different port is a different origin');
  // Wildcard / non-URL entries never open the allowlist.
  for (const cfg of ['*', '*,https://airspace-personal.apps.grok.bot', 'null', 'pages.example', 'ftp://pages.example']) {
    res = await call('https://evil.example', { ALLOWED_ORIGINS: cfg });
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), null, 'unlisted origin reflected with ALLOWED_ORIGINS=' + cfg);
    res = await call('https://evil.example', { ALLOWED_ORIGINS: cfg }, 'OPTIONS');
    assert.equal(res.headers.get('Access-Control-Allow-Origin'), null, 'unlisted preflight reflected with ALLOWED_ORIGINS=' + cfg);
  }
  res = await call('https://airspace-personal.apps.grok.bot', { ALLOWED_ORIGINS: '*,https://airspace-personal.apps.grok.bot' });
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), 'https://airspace-personal.apps.grok.bot', 'listed origin still allowed beside a wildcard entry');
  res = await call('https://evil.example', { ALLOWED_ORIGINS: '*' });
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), null, 'wildcard-only config allows nothing');
  console.log('PASS v35 Qodex round 2 worker regressions: default-port origin normalization, wildcard/non-URL entries rejected');
})().catch(e => { console.error(e); process.exit(1); });
