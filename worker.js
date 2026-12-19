// Airspace Personal web — free-tier Cloudflare Worker CORS proxy.
// Same endpoints as server.py so the static PWA (e.g. on GitHub Pages) works from anywhere.
// Deploy: paste into a new Worker at dash.cloudflare.com (Workers & Pages -> Create -> Worker).
// Then set window.FLIGHT_WEB_CONFIG = { apiBase: "https://<worker>.workers.dev" } in web/config.js.

const UA = "Flight-Web/1.0 (personal Airspace Personal PWA; github.com/KtotheG/Flight-Web)";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};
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
const UPSTREAM_TIMEOUT_MS = 5000;
const MAX_UPSTREAM_BYTES = 4 * 1024 * 1024;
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
  if (buckets.size > 4000) buckets.clear();
  return bucket.n <= (kind === "tile" ? TILE_LIMIT : API_LIMIT);
}

function upstreamFail(detail, providerStatus, retryAfter) {
  const err = new Error(detail);
  err.upstream = true;
  err.providerStatus = providerStatus;
  err.retryAfter = retryAfter;
  throw err;
}

function quotaRetryAfter(raw) {
  const value = (raw || "").trim();
  if (/^\d{1,9}$/.test(value)) return String(Math.max(1, Math.min(86400, Number(value))));
  if (/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) {
    const seconds = Math.ceil((Date.parse(value) - Date.now()) / 1000);
    if (Number.isFinite(seconds)) return seconds > 0 && seconds <= 86400 ? value : String(Math.max(1, Math.min(86400, seconds)));
  }
  return "60";
}

async function limitedUpstream(req) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const error = new Error("upstream timeout");
      error.upstream = true;
      reject(error);
    }, UPSTREAM_TIMEOUT_MS);
  });
  let reading;
  const task = async () => {
    let resp;
    try { resp = await fetch(new Request(req, { signal: controller.signal })); }
    catch (e) { upstreamFail("upstream transport unavailable"); }
    if (!resp.ok && resp.status !== 204) {
      if (resp.body) void resp.body.cancel().catch(() => {});
      upstreamFail("upstream HTTP " + resp.status, resp.status, resp.headers.get("Retry-After"));
    }
    const length = resp.headers.get("Content-Length");
    if (length && Number(length) > MAX_UPSTREAM_BYTES) {
      controller.abort();
      upstreamFail("upstream response too large");
    }
    const headers = new Headers(resp.headers);
    // Fetch gives decoded bytes; let the serving edge handle transfer encoding.
    for (const name of ["Content-Length", "Content-Encoding", "Transfer-Encoding"]) headers.delete(name);
    if (!resp.body || resp.status === 204) return new Response(null, { status: resp.status, headers });
    reading = resp.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      while (true) {
        const { value, done } = await reading.read();
        if (done) break;
        size += value.byteLength;
        if (size > MAX_UPSTREAM_BYTES) {
          controller.abort();
          void reading.cancel().catch(() => {});
          upstreamFail("upstream response too large");
        }
        chunks.push(value);
      }
    } catch (e) {
      if (e && e.upstream) throw e;
      upstreamFail("upstream body unavailable");
    }
    const body = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
    return new Response(body, { status: resp.status, headers });
  };
  try { return await Promise.race([task(), timeout]); }
  finally {
    clearTimeout(timer);
    if (controller.signal.aborted && reading) void reading.cancel().catch(() => {});
  }
}

async function upstream(url, ttl, init = {}, cacheKey = null) {
  const req = new Request(url, { ...init, headers: { "User-Agent": UA, ...(init.headers || {}) } });
  // Only put GET keys. A caller can provide a namespaced GET key for a known
  // semantic response, such as the fixed, public ATIS station POST.
  const key = cacheKey || (req.method === "GET" ? req : null);
  const cache = ttl && key && typeof caches !== "undefined" ? caches.default : null;
  if (cache) {
    try {
      const hit = await cache.match(key);
      if (hit) return hit;
    } catch (e) { /* caching must not prevent a provider request */ }
  }
  const out = await limitedUpstream(req);
  out.headers.set("Cache-Control", cache ? "public, max-age=" + ttl : "no-store");
  if (cache && out.status === 200) {
    try { await cache.put(key, out.clone()); }
    catch (e) { /* caching must not prevent valid provider data from reaching the app */ }
  }
  return out;
}

function withCors(resp, type) {
  const h = new Headers(resp.headers);
  for (const k in CORS) h.set(k, CORS[k]);
  if (type) h.set("Content-Type", type);
  return new Response(resp.body, { status: resp.status, headers: h });
}

async function geocode(q, cityPostalOnly) {
  if (!q || q.length > 120 || /[\u0000-\u001f<>{}\\|`^]/.test(q)) throw new ClientError("q required (max 120 chars)");
  if (cityPostalOnly) {
    // Public Cloudflare host has no application-wide Nominatim usage gate.
    // Open-Meteo accepts city names and postal codes, not street addresses.
    if (!/^\d{5}(?:-\d{4})?$/.test(q) && /\d/.test(q)) {
      throw new ClientError("street address unavailable; use city, ZIP, GPS or coordinates", 422);
    }
  } else {
    try {
      const r = await upstream("https://nominatim.openstreetmap.org/search?" + new URLSearchParams({ q, format: "json", limit: "1" }), 86400);
      const hits = await r.json();
      if (hits.length) return { lat: +hits[0].lat, lon: +hits[0].lon, label: hits[0].display_name || q, source: "nominatim" };
    } catch (e) {
      if (e && e.client) throw e;
    }
  }
  const r2 = await upstream("https://geocoding-api.open-meteo.com/v1/search?" + new URLSearchParams({ name: q, count: "1", language: "en", format: "json" }), 86400);
  const res = (await r2.json()).results || [];
  if (res.length) {
    const x = res[0];
    return { lat: +x.latitude, lon: +x.longitude, label: [x.name, x.admin1, x.country_code].filter(Boolean).join(", "), source: "open-meteo" };
  }
  return null;
}

async function report(kind, ids, origin) {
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
    const atisKey = new Request(new URL("/__flight_private_cache/atis/v1/" + ids, origin));
    const txt = await (await upstream("https://atisrelay.com/mcp", 120, { method: "POST", body,
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" } }, atisKey)).text();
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
  [/^\/tiles\/eox\/(\d{1,2})\/(\d{1,5})\/(\d{1,5})\.jpg$/, (z, y, x) => "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/" + z + "/" + y + "/" + x + ".jpg", 19, "image/jpeg"],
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

async function aircraft(p, canonicalOnly) {
  only(p, ["lat", "lon", "dist"]);
  const lat = strictNum(p.get("lat"), -90, 90, "lat");
  const lon = strictNum(p.get("lon"), -180, 180, "lon");
  if (!/^\d{1,3}$/.test(p.get("dist") || "")) throw new ClientError("missing or invalid dist");
  const dist = Number(p.get("dist"));
  if (dist < 1 || dist > 250) throw new ClientError("dist out of range");
  if (canonicalOnly) {
    const endpoint = "https://api.adsb.lol/v2/point/" + lat.toFixed(4) + "/" + lon.toFixed(4) + "/" + dist;
    try {
      return withCors(await upstream(endpoint, 3), "application/json");
    } catch (e) {
      if (!e || !e.upstream) throw e;
      const category = e.providerStatus ? (e.providerStatus === 429 ? "quota" : "http") :
        e.message === "upstream timeout" ? "timeout" :
        e.message === "upstream transport unavailable" ? "transport" : "response";
      // Health diagnostics are intentionally limited to provider, category and status.
      console.warn("flight-web adsb.lol", category, e.providerStatus || 0);
      if (e.providerStatus === 429) {
        return Response.json({ error: "too many requests" }, {
          status: 429,
          headers: { "Cache-Control": "no-store", "Retry-After": quotaRetryAfter(e.retryAfter) }
        });
      }
      return publicError(502);
    }
  }
  try {
    return withCors(await upstream("https://api.adsb.lol/v2/lat/" + lat.toFixed(4) + "/lon/" + lon.toFixed(4) + "/dist/" + dist, 3), "application/json");
  } catch (e) {
    if (!e || !e.upstream) throw e;
  }
  // Match server.py: retry the same bounded request through the existing alternate provider.
  return withCors(await upstream("https://api.airplanes.live/v2/point/" + lat.toFixed(4) + "/" + lon.toFixed(4) + "/" + dist, 3), "application/json");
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

export default {
  async fetch(request, options = {}) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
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
      if (path === "/api/adsb" || path === "/api/aircraft") return await aircraft(p, options.adsbCanonicalOnly === true);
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
        return withCors(await report((p.get("type") || "metar").toLowerCase(), (p.get("ids") || "").toUpperCase(), url.origin));
      }
      if (path === "/api/rainviewer") {
        only(p, []);
        return withCors(await upstream("https://api.rainviewer.com/public/weather-maps.json", 120), "application/json");
      }
      if (path === "/api/geocode") {
        only(p, ["q"]);
        const g = await geocode((p.get("q") || "").trim(), options.cityPostalOnly === true);
        return g ? withCors(new Response(JSON.stringify(g)), "application/json") : bad("not found", 404);
      }
      if (path.startsWith("/tiles/")) {
        if (url.search) throw new ClientError("unexpected parameter");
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
  },
};
