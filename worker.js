// Airspace Personal web — free-tier Cloudflare Worker CORS proxy.
// Same endpoints as server.py so the static PWA (e.g. on GitHub Pages) works from anywhere.
// Deploy: paste into a new Worker at dash.cloudflare.com (Workers & Pages -> Create -> Worker).
// Then set window.FLIGHT_WEB_CONFIG = { apiBase: "https://<worker>.workers.dev" } in web/config.js.
// For GitHub Pages, also add the Worker variable ALLOWED_ORIGINS listing the Pages origin, e.g.
// https://airspace-personal.apps.grok.bot,https://<your-account>.github.io (see README.md, Legacy static
// hosting setup); otherwise the browser blocks the GitHub Pages app from reading Worker responses.

const UA = "Flight-Web/1.0 (personal Airspace Personal PWA; github.com/KtotheG/Flight-Web)";
// v35: no wildcard CORS origin. Access-Control-Allow-Origin reflects the request
// Origin only when listed in ALLOWED_ORIGINS (comma-separated; default: published
// Airspace Personal origin). CORS governs browser cross-origin reads, not non-browser requests.
const DEFAULT_ALLOWED_ORIGINS = "https://airspace-personal.apps.grok.bot";
const CORS = {
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};
const warnedInvalidOrigins = new Set();
function warnInvalidOrigin(entry) {
  if (warnedInvalidOrigins.has(entry) || warnedInvalidOrigins.size >= 64) return;
  warnedInvalidOrigins.add(entry);
  console.warn("worker: ignoring invalid ALLOWED_ORIGINS entry (expected http:// or https:// origin):", entry);
}
function allowedOrigins(env) {
  const raw = env && typeof env.ALLOWED_ORIGINS === "string" && env.ALLOWED_ORIGINS.trim() ? env.ALLOWED_ORIGINS : DEFAULT_ALLOWED_ORIGINS;
  // v35 review: URL schemes and hosts are case-insensitive and browsers send a
  // lowercase Origin, so compare configured origins case-insensitively.
  // v35 Qodex round 2: normalize each entry with URL.origin (default ports such as
  // :443/:80 are dropped, matching the browser Origin) and drop wildcards or
  // entries that are not http(s) origins, so "*" can never open the allowlist.
  // v35 Graphify follow-up: fail closed on invalid/scheme-less/wildcard entries
  // and log a one-time warning per bad entry so misconfiguration is visible in logs.
  const out = [];
  for (const s of raw.split(",")) {
    const item = s.trim();
    if (!item) continue;
    if (item === "*") {
      warnInvalidOrigin(item);
      continue;
    }
    if (!/^https?:\/\/[^/?#]+\/?$/i.test(item)) {
      warnInvalidOrigin(item);
      continue;
    }
    try {
      const u = new URL(item);
      if (u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) {
        warnInvalidOrigin(item);
        continue;
      }
      if ((u.protocol === "https:" || u.protocol === "http:") && u.origin !== "null") {
        out.push(u.origin.toLowerCase());
      } else {
        warnInvalidOrigin(item);
      }
    } catch (_) {
      warnInvalidOrigin(item);
    }
  }
  return out;
}
function corsHeadersFor(request, env) {
  const origin = (request.headers.get("Origin") || "").trim();
  const originKey = origin.toLowerCase();
  const list = allowedOrigins(env);
  const h = { ...CORS };
  if (origin && list.indexOf(originKey) >= 0) h["Access-Control-Allow-Origin"] = origin;
  return h;
}
function applyCors(resp, cors) {
  const h = new Headers(resp.headers);
  h.delete("Access-Control-Allow-Origin");
  for (const k in cors) h.set(k, cors[k]);
  const vary = h.get("Vary");
  if (!vary) h.set("Vary", "Origin");
  else if (!vary.split(",").some(function (t) { var v = t.trim().toLowerCase(); return v === "origin" || v === "*"; })) h.set("Vary", vary + ", Origin");
  return new Response(resp.body, { status: resp.status, statusText: resp.statusText, headers: h });
}
const NUM = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;
const WX_KEYS = ["latitude", "longitude", "current", "hourly", "temperature_unit", "wind_speed_unit", "precipitation_unit", "timezone", "forecast_days", "past_days"];
const WX_ENUM = {
  temperature_unit: ["celsius", "fahrenheit"],
  wind_speed_unit: ["kmh", "ms", "mph", "kn"],
  precipitation_unit: ["mm", "inch"],
};
const API_LIMIT = 90;
const TILE_LIMIT = 600;
const RATE_WINDOW = 10000;
const buckets = new Map();

class ClientError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.client = true;
    this.status = status;
  }
}

function bad(msg, status = 400) {
  return new Response(JSON.stringify({ error: msg }), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

function publicError(status) {
  const msg = status === 429 ? "too many requests" : status === 502 ? "upstream unavailable" : status === 404 ? "not found" : "internal error";
  return bad(msg, status);
}

function only(p, allowed) {
  for (const k of p.keys()) {
    if (allowed.indexOf(k) < 0 || p.getAll(k).length !== 1) throw new ClientError("unexpected parameter");
  }
}

function strictNum(raw, lo, hi, name) {
  if (raw === null || !NUM.test(raw)) throw new ClientError("missing or invalid " + name);
  const v = Number(raw);
  if (!Number.isFinite(v) || v < lo || v > hi) throw new ClientError(name + " out of range");
  return v;
}

function coordList(raw, limit) {
  const parts = (raw || "").split(",");
  if (!raw || parts.length > 110) throw new ClientError(parts.length > 110 ? "too many points" : "invalid coordinate");
  return parts.map((part) => {
    if (!NUM.test(part)) throw new ClientError("invalid coordinate");
    const f = Number(part);
    if (!Number.isFinite(f) || Math.abs(f) > limit) throw new ClientError("coordinate out of range");
    return f;
  });
}

function clientIp(request) {
  const cf = request.headers.get("cf-connecting-ip") || "";
  if (/^[0-9A-Fa-f:.]+$/.test(cf) && cf.length <= 64) return cf;
  const last = (request.headers.get("x-forwarded-for") || "").split(",").pop().trim();
  if (/^[0-9A-Fa-f:.]+$/.test(last) && last.length <= 64) return last;
  return "unknown";
}

function allow(ip, kind) {
  const now = Date.now();
  const key = ip + " " + kind;
  let bucket = buckets.get(key);
  if (!bucket || now - bucket.t0 >= RATE_WINDOW) {
    bucket = { t0: now, n: 0 };
    buckets.set(key, bucket);
  }
  bucket.n += 1;
  if (buckets.size > 4000) {
    // v30: drop only expired windows first, then the oldest windows, instead of
    // resetting every client's counter when the table is full.
    for (const [k, b] of buckets) {
      if (k !== key && now - b.t0 >= RATE_WINDOW) buckets.delete(k);
    }
    for (const k of buckets.keys()) {
      if (buckets.size <= 4000) break;
      if (k !== key) buckets.delete(k);
    }
  }
  return bucket.n <= (kind === "tile" ? TILE_LIMIT : API_LIMIT);
}

function upstreamFail(detail) {
  const err = new Error(detail);
  err.upstream = true;
  throw err;
}

async function upstream(url, ttl, init = {}) {
  const req = new Request(url, { ...init, headers: { "User-Agent": UA, ...(init.headers || {}) } });
  const cache = caches.default;
  if (ttl) {
    const hit = await cache.match(req);
    if (hit) return hit;
  }
  const resp = await fetch(req);
  if (!resp.ok && resp.status !== 204) upstreamFail("upstream HTTP " + resp.status);
  const out = new Response(resp.body, resp);
  out.headers.set("Cache-Control", ttl ? "public, max-age=" + ttl : "no-store");
  if (ttl && resp.status === 200) await cache.put(req, out.clone());
  return out;
}

function withCors(resp, type) {
  const h = new Headers(resp.headers);
  for (const k in CORS) h.set(k, CORS[k]);
  if (type) h.set("Content-Type", type);
  return new Response(resp.body, { status: resp.status, headers: h });
}

async function geocode(q) {
  if (!q || q.length > 120 || /[\u0000-\u001f<>{}\\|`^]/.test(q)) throw new ClientError("q required (max 120 chars)");
  try {
    const r = await upstream("https://nominatim.openstreetmap.org/search?" + new URLSearchParams({ q, format: "json", limit: "1" }), 86400);
    const hits = await r.json();
    if (hits.length) return { lat: +hits[0].lat, lon: +hits[0].lon, label: hits[0].display_name || q, source: "nominatim" };
  } catch (e) {
    if (e && e.client) throw e;
  }
  const r2 = await upstream("https://geocoding-api.open-meteo.com/v1/search?" + new URLSearchParams({ name: q, count: "1", language: "en", format: "json" }), 86400);
  const res = (await r2.json()).results || [];
  if (res.length) {
    const x = res[0];
    return { lat: +x.latitude, lon: +x.longitude, label: [x.name, x.admin1, x.country_code].filter(Boolean).join(", "), source: "open-meteo" };
  }
  return null;
}

async function report(kind, ids) {
  if (!/^[A-Z0-9]{4}$/.test(ids)) throw new ClientError("ids must be a 4-character station code");
  if (kind === "metar" || kind === "taf") return upstream("https://aviationweather.gov/api/data/" + kind + "?ids=" + ids + "&format=json", 120);
  if (kind === "asos" || kind === "awos") {
    const q = new URLSearchParams({ station: ids.startsWith("K") ? ids.slice(1) : ids, data: "metar", hours: "3", tz: "UTC",
      format: "onlycomma", latlon: "no", missing: "M", trace: "T", direct: "no", report_type: "3" });
    const txt = await (await upstream("https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py?" + q, 300)).text();
    const lines = txt.split("\n").slice(1).filter((l) => l.trim()).slice(-6).map((l) => l.split(",").slice(2).join(","));
    return new Response(lines.join("\n"), { headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  if (kind === "atis") {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_datis", arguments: { icao: ids } } });
    const txt = await (await upstream("https://atisrelay.com/mcp", 120, { method: "POST", body,
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" } })).text();
    let doc = txt;
    for (const line of txt.split("\n")) if (line.startsWith("data:")) doc = line.slice(5).trim();
    try {
      const j = JSON.parse(doc);
      const t = ((j.result && j.result.content) || []).map((c) => c.text || "").join("\n");
      if (t) doc = t;
    } catch (e) { /* raw report text */ }
    return new Response(doc, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  throw new ClientError("type must be metar, taf, atis, asos or awos");
}

function wxVars(raw, name) {
  const parts = (raw || "").split(",");
  if (!raw || parts.length < 1 || parts.length > 16 || parts.some((part) => !/^[a-z0-9_]{1,48}$/.test(part))) throw new ClientError("invalid " + name);
  return parts.join(",");
}

const TILES = [
  [/^\/tiles\/eox\/(\d{1,2})\/(\d{1,6})\/(\d{1,6})\.jpg$/, (z, y, x) => "https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/" + z + "/" + y + "/" + x, 19, "image/jpeg"],
  [/^\/tiles\/lights\/(\d{1,2})\/(\d{1,5})\/(\d{1,5})\.png$/, (z, y, x) => "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/2016-01-01/GoogleMapsCompatible_Level8/" + z + "/" + y + "/" + x + ".png", 8, "image/png"],
  [/^\/tiles\/sectional\/(\d{1,2})\/(\d{1,5})\/(\d{1,5})$/, (z, y, x) => "https://tiles.arcgis.com/tiles/ssFJjBXIUyZDrSYZ/arcgis/rest/services/VFR_Sectional/MapServer/tile/" + z + "/" + y + "/" + x, 12, null],
];
const RAIN = /^\/tiles\/rain\/v2\/radar\/[0-9a-f]{6,32}\/256\/(\d)\/(\d{1,3})\/(\d{1,3})\/2\/1_1\.png$/;

async function tile(path) {
  let m = RAIN.exec(path);
  if (m) {
    const [z, x, y] = m.slice(1).map(Number);
    if (z > 7 || x >= 2 ** z || y >= 2 ** z) throw new ClientError("tile out of range");
    return withCors(await upstream("https://tilecache.rainviewer.com" + path.slice("/tiles/rain".length), 600), "image/png");
  }
  for (const [rx, url, maxz, type] of TILES) {
    m = rx.exec(path);
    if (!m) continue;
    const [z, y, x] = m.slice(1).map(Number);
    if (z > maxz || y >= 2 ** z || x >= 2 ** z) throw new ClientError("tile out of range");
    return withCors(await upstream(url(z, y, x), 86400), type);
  }
  return bad("unknown tile", 404);
}

async function aircraft(p) {
  only(p, ["lat", "lon", "dist"]);
  const lat = strictNum(p.get("lat"), -90, 90, "lat");
  const lon = strictNum(p.get("lon"), -180, 180, "lon");
  if (!/^\d{1,3}$/.test(p.get("dist") || "")) throw new ClientError("missing or invalid dist");
  const dist = Number(p.get("dist"));
  if (dist < 1 || dist > 250) throw new ClientError("dist out of range");
  return withCors(await upstream("https://api.adsb.lol/v2/lat/" + lat.toFixed(4) + "/lon/" + lon.toFixed(4) + "/dist/" + dist, 3), "application/json");
}

async function weather(p) {
  only(p, WX_KEYS);
  if (p.get("latitude") === null || p.get("longitude") === null) throw new ClientError("latitude and longitude required");
  const lats = coordList(p.get("latitude"), 90);
  const lons = coordList(p.get("longitude"), 180);
  if (lats.length !== lons.length) throw new ClientError("latitude and longitude count mismatch");
  const q = new URLSearchParams();
  q.set("latitude", lats.map((v) => v.toFixed(4)).join(","));
  q.set("longitude", lons.map((v) => v.toFixed(4)).join(","));
  for (const name of ["current", "hourly"]) if (p.has(name)) q.set(name, wxVars(p.get(name), name));
  for (const name in WX_ENUM) {
    if (!p.has(name)) continue;
    if (WX_ENUM[name].indexOf(p.get(name)) < 0) throw new ClientError("invalid " + name);
    q.set(name, p.get(name));
  }
  if (p.has("timezone")) {
    if (!/^[A-Za-z0-9+\-]{1,32}(?:\/[A-Za-z0-9+\-_]{1,32}){0,2}$/.test(p.get("timezone"))) throw new ClientError("invalid timezone");
    q.set("timezone", p.get("timezone"));
  }
  if (p.has("forecast_days")) {
    if (!/^\d{1,2}$/.test(p.get("forecast_days")) || Number(p.get("forecast_days")) < 1 || Number(p.get("forecast_days")) > 16) throw new ClientError("invalid forecast_days");
    q.set("forecast_days", p.get("forecast_days"));
  }
  if (p.has("past_days")) {
    if (!/^\d{1,2}$/.test(p.get("past_days")) || Number(p.get("past_days")) > 92) throw new ClientError("invalid past_days");
    q.set("past_days", p.get("past_days"));
  }
  return withCors(await upstream("https://api.open-meteo.com/v1/forecast?" + q, 300), "application/json");
}

const ELEV_CACHE = new Map();
async function elevation(p) {
  only(p, ["lat", "lon"]);
  const lat = strictNum(p.get("lat"), -90, 90, "lat"), lon = strictNum(p.get("lon"), -180, 180, "lon");
  const key = lat.toFixed(2) + "," + lon.toFixed(2);
  const json = (b) => withCors(new Response(b, { headers: { "Cache-Control": "no-store" } }), "application/json");
  if (ELEV_CACHE.has(key)) return json(ELEV_CACHE.get(key));
  try {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 3000);
    let data;
    try {
      const r = await fetch("https://api.open-meteo.com/v1/elevation?latitude=" + lat.toFixed(4) + "&longitude=" + lon.toFixed(4),
        { headers: { "User-Agent": UA }, signal: ctl.signal });
      if (!r.ok) throw new Error("upstream HTTP " + r.status);
      data = await r.json();
    } finally { clearTimeout(timer); }
    const m = data && Array.isArray(data.elevation) ? data.elevation[0] : null;
    if (typeof m !== "number" || !Number.isFinite(m)) throw new Error("bad elevation");
    const body = JSON.stringify({ ok: true, elev_ft: Math.round(m * 3.28084) });
    ELEV_CACHE.set(key, body);
    if (ELEV_CACHE.size > 500) ELEV_CACHE.delete(ELEV_CACHE.keys().next().value);
    return json(body);
  } catch (_) {
    return json('{"ok":false}');
  }
}

async function handleRequest(request) {
    if (request.method !== "GET" && request.method !== "HEAD") return bad("method not allowed", 405);
    const url = new URL(request.url);
    const p = url.searchParams;
    const path = url.pathname;
    try {
      if (path === "/healthz") return withCors(new Response('{"ok": true}'), "application/json");
      const proxied = path.startsWith("/api/") || path.startsWith("/tiles/");
      if (proxied) {
        if (path.length > 512 || url.search.length > 4097) return bad("bad request", 400);
        if (!allow(clientIp(request), path.startsWith("/tiles/") ? "tile" : "api")) return publicError(429);
      }
      if (path === "/api/adsb" || path === "/api/aircraft") return await aircraft(p);
      if (path === "/api/metar") {
        only(p, ["bbox"]);
        const raw = (p.get("bbox") || "").split(",");
        if (raw.length !== 4 || raw.some((x) => !NUM.test(x))) throw new ClientError("bbox must be south,west,north,east");
        const b = raw.map(Number);
        if (!(b[0] >= -90 && b[0] < b[2] && b[2] <= 90 && b[1] >= -180 && b[1] <= 180 && b[3] >= -180 && b[3] <= 180)) throw new ClientError("bbox out of range");
        return withCors(await upstream("https://aviationweather.gov/api/data/metar?bbox=" + b.map((v) => v.toFixed(3)).join(",") + "&format=json", 120), "application/json");
      }
      if (path === "/api/weather") return await weather(p);
      if (path === "/api/weather-report") {
        only(p, ["type", "ids"]);
        return withCors(await report((p.get("type") || "metar").toLowerCase(), (p.get("ids") || "").toUpperCase()));
      }
      if (path === "/api/rainviewer") {
        only(p, []);
        return withCors(await upstream("https://api.rainviewer.com/public/weather-maps.json", 120), "application/json");
      }
      if (path === "/api/geocode") {
        only(p, ["q"]);
        const g = await geocode((p.get("q") || "").trim());
        return g ? withCors(new Response(JSON.stringify(g)), "application/json") : bad("not found", 404);
      }
      if (path === "/api/elevation") return await elevation(p);
      if (path.startsWith("/tiles/")) {
        // Photo tiles accept only the imagery cache-bust marker (?v=esri1), as server.py does.
        if (url.search && !(path.startsWith("/tiles/eox/") && url.search === "?v=esri1")) throw new ClientError("unexpected parameter");
        return await tile(path);
      }
      return bad("not found", 404);
    } catch (e) {
      if (e && e.client) {
        const msg = String(e.message || "bad request");
        if (msg.indexOf("\n") < 0 && msg.length <= 160) return bad(msg, e.status || 400);
      }
      console.error("flight-web", e && e.message ? e.message : e);
      if (e && e.upstream) return publicError(502);
      return publicError(500);
    }
  }

export default {
  async fetch(request, env) {
    const cors = corsHeadersFor(request, env || {});
    if (request.method === "OPTIONS") {
      const h = { ...cors, "Vary": "Origin" };
      return new Response(null, { status: 204, headers: h });
    }
    return applyCors(await handleRequest(request), cors);
  },
};
