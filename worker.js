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

function bad(msg, status = 400) {
  return new Response(JSON.stringify({ error: msg }), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

function num(p, name, lo, hi) {
  const v = Number(p.get(name));
  if (p.get(name) === null || !Number.isFinite(v) || v < lo || v > hi) throw new Error("missing or invalid " + name);
  return v;
}

async function upstream(url, ttl, init = {}) {
  const req = new Request(url, { ...init, headers: { "User-Agent": UA, ...(init.headers || {}) } });
  const cache = caches.default;
  if (ttl) {
    const hit = await cache.match(req);
    if (hit) return hit;
  }
  const resp = await fetch(req);
  if (!resp.ok && resp.status !== 204) throw new Error("upstream HTTP " + resp.status);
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
  if (!q || q.length > 120) throw new Error("q required (max 120 chars)");
  try {
    const r = await upstream("https://nominatim.openstreetmap.org/search?" + new URLSearchParams({ q, format: "json", limit: "1" }), 86400);
    const hits = await r.json();
    if (hits.length) return { lat: +hits[0].lat, lon: +hits[0].lon, label: hits[0].display_name || q, source: "nominatim" };
  } catch (e) { /* fall through */ }
  const r2 = await upstream("https://geocoding-api.open-meteo.com/v1/search?" + new URLSearchParams({ name: q, count: "1", language: "en", format: "json" }), 86400);
  const res = (await r2.json()).results || [];
  if (res.length) {
    const x = res[0];
    return { lat: +x.latitude, lon: +x.longitude, label: [x.name, x.admin1, x.country_code].filter(Boolean).join(", "), source: "open-meteo" };
  }
  return null;
}

async function report(kind, ids) {
  if (!/^[A-Z0-9]{4}$/.test(ids)) throw new Error("ids must be a 4-character station code");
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
    } catch (e) { /* raw */ }
    return new Response(doc, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  throw new Error("type must be metar, taf, atis, asos or awos");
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
    if (z > 7 || x >= 2 ** z || y >= 2 ** z) throw new Error("tile out of range");
    return withCors(await upstream("https://tilecache.rainviewer.com" + path.slice("/tiles/rain".length), 600), "image/png");
  }
  for (const [rx, url, maxz, type] of TILES) {
    m = rx.exec(path);
    if (!m) continue;
    const [z, y, x] = m.slice(1).map(Number);
    if (z > maxz || y >= 2 ** z || x >= 2 ** z) throw new Error("tile out of range");
    return withCors(await upstream(url(z, y, x), 86400), type);
  }
  return bad("unknown tile", 404);
}

export default {
  async fetch(request) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (request.method !== "GET" && request.method !== "HEAD") return bad("method not allowed", 405);
    const url = new URL(request.url);
    const p = url.searchParams;
    const path = url.pathname;
    try {
      if (path === "/healthz") return withCors(new Response('{"ok": true}'), "application/json");
      if (path === "/api/adsb") {
        const lat = num(p, "lat", -90, 90), lon = num(p, "lon", -180, 180), dist = Math.trunc(num(p, "dist", 1, 250));
        return withCors(await upstream("https://api.adsb.lol/v2/lat/" + lat.toFixed(4) + "/lon/" + lon.toFixed(4) + "/dist/" + dist, 3), "application/json");
      }
      if (path === "/api/metar") {
        const b = (p.get("bbox") || "").split(",").map(Number);
        if (b.length !== 4 || !b.every(Number.isFinite) || !(b[0] >= -90 && b[0] < b[2] && b[2] <= 90)) throw new Error("bbox must be south,west,north,east");
        return withCors(await upstream("https://aviationweather.gov/api/data/metar?bbox=" + b.map((v) => v.toFixed(3)).join(",") + "&format=json", 120), "application/json");
      }
      if (path === "/api/weather") {
        const allowed = ["latitude", "longitude", "current", "hourly", "temperature_unit", "wind_speed_unit", "precipitation_unit", "timezone", "forecast_days", "past_days"];
        const q = new URLSearchParams();
        for (const k of allowed) if (p.has(k)) q.set(k, p.get(k));
        if (!q.has("latitude") || !q.has("longitude")) throw new Error("latitude and longitude required");
        return withCors(await upstream("https://api.open-meteo.com/v1/forecast?" + q, 300), "application/json");
      }
      if (path === "/api/weather-report") return withCors(await report((p.get("type") || "metar").toLowerCase(), (p.get("ids") || "").toUpperCase()));
      if (path === "/api/rainviewer") return withCors(await upstream("https://api.rainviewer.com/public/weather-maps.json", 120), "application/json");
      if (path === "/api/geocode") {
        const g = await geocode((p.get("q") || "").trim());
        return g ? withCors(new Response(JSON.stringify(g)), "application/json") : bad("not found", 404);
      }
      if (path.startsWith("/tiles/")) return await tile(path);
      return bad("not found", 404);
    } catch (e) {
      const msg = String(e && e.message || e);
      return bad(msg, /missing|invalid|required|must|out of range|too many/.test(msg) ? 400 : 502);
    }
  },
};
