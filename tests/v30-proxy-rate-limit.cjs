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
