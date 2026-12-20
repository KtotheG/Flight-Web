#!/usr/bin/env python3
"""Airspace Personal web: static PWA server + tiny same-origin CORS proxy.

Python 3 standard library only. Serves ./web and proxies the free, no-key data
sources used by the app so Safari never hits cross-origin (CORS) restrictions:

  /api/adsb?lat=&lon=&dist=          api.adsb.lol live aircraft
  /api/aircraft?lat=&lon=&dist=      same live aircraft feed
  /api/metar?bbox=s,w,n,e            aviationweather.gov METAR stations (JSON)
  /api/weather?latitude=..&...       api.open-meteo.com forecast grid
  /api/weather-report?type=&ids=     METAR / TAF / ASOS / AWOS / ATIS text
  /api/rainviewer                    api.rainviewer.com weather-maps.json
  /api/geocode?q=                    Nominatim, Open-Meteo geocoding fallback
  /tiles/eox/{z}/{y}/{x}.jpg         Sentinel-2 cloudless photo (EOX)
  /tiles/lights/{z}/{y}/{x}.png      NASA GIBS VIIRS Black Marble night lights
  /tiles/sectional/{z}/{y}/{x}       FAA VFR Sectional (ArcGIS, same as the 7B)
  /tiles/rain/v2/radar/{hash}/256/{z}/{x}/{y}/2/1_1.png   RainViewer radar
  /healthz                           {"ok": true}
"""
import hashlib
import json
import math
import os
import re
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
WEB_ROOT = os.path.join(HERE, "web")
# App shell. Container builds stamp every file with the same 2018 mtime, so
# If-Modified-Since must not produce a 304. Freshness is the content hash.
SHELL_FILES = {
    "/": "index.html",
    "/index.html": "index.html",
    "/app.js": "app.js",
    "/app.css": "app.css",
    "/config.js": "config.js",
    "/sw.js": "sw.js",
    "/manifest.json": "manifest.json",
}
SHELL_NO_STORE = {"/", "/index.html", "/sw.js"}
USER_AGENT = "Flight-Web/1.0 (personal Airspace Personal PWA; github.com/KtotheG/Flight-Web)"
TIMEOUT = 20
MAX_BYTES = 8 * 1024 * 1024
# One iPad panning the map stays under these. Enough to stop an open proxy loop.
API_LIMIT = 90
TILE_LIMIT = 600
RATE_WINDOW = 10.0
MAX_INFLIGHT = 64
_NUM = re.compile(r"^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$")

_cache = {}
_cache_lock = threading.Lock()
_nominatim_lock = threading.Lock()
_nominatim_last = [0.0]
_buckets = {}
_bucket_lock = threading.Lock()
_inflight = 0
_inflight_lock = threading.Lock()


class Bad(Exception):
    def __init__(self, message, status=400, detail=None, retry_after=None):
        super().__init__(message)
        self.status = status
        self.detail = detail or message
        self.retry_after = retry_after


def _log(detail):
    sys.stderr.write("flight-web: %s\n" % detail)
    sys.stderr.flush()


def _only(params, allowed):
    if any(k not in allowed for k in params):
        raise Bad("unexpected parameter")
    for vals in params.values():
        if len(vals) != 1:
            raise Bad("unexpected parameter")


def _client_ip(handler):
    """Visitor address. Behind a proxy, the last X-Forwarded-For hop is the one the proxy added."""
    peer = handler.client_address[0] if handler.client_address else ""
    xff = handler.headers.get("X-Forwarded-For", "")
    if xff:
        last = xff.split(",")[-1].strip()
        if re.fullmatch(r"[0-9A-Fa-f:.]+", last) and len(last) <= 64:
            return last
    return peer or "unknown"


def _allow(ip, kind):
    limit = TILE_LIMIT if kind == "tile" else API_LIMIT
    now = time.time()
    with _bucket_lock:
        bucket = _buckets.get((ip, kind))
        if not bucket or now - bucket[0] >= RATE_WINDOW:
            bucket = [now, 0]
            _buckets[(ip, kind)] = bucket
        bucket[1] += 1
        if len(_buckets) > 4000:
            _buckets.clear()
            _buckets[(ip, kind)] = bucket
        return bucket[1] <= limit


def _num(params, name, lo, hi):
    try:
        raw = params[name][0]
    except (KeyError, IndexError):
        raise Bad("missing or invalid " + name)
    if not _NUM.fullmatch(raw):
        raise Bad("missing or invalid " + name)
    v = float(raw)
    if not math.isfinite(v) or v < lo or v > hi:
        raise Bad(name + " out of range")
    return v


def _coord_list(raw, limit):
    parts = raw.split(",")
    if not parts or len(parts) > 110:
        raise Bad("too many points" if len(parts) > 110 else "invalid coordinate")
    out = []
    for part in parts:
        if not _NUM.fullmatch(part):
            raise Bad("invalid coordinate")
        f = float(part)
        if not math.isfinite(f) or abs(f) > limit:
            raise Bad("coordinate out of range")
        out.append(f)
    return out


def _acquire():
    global _inflight
    with _inflight_lock:
        if _inflight >= MAX_INFLIGHT:
            return False
        _inflight += 1
        return True


def _release():
    global _inflight
    with _inflight_lock:
        _inflight -= 1


def fetch(url, ttl=0, data=None, headers=None, max_bytes=MAX_BYTES, honor_quota=False):
    """GET (or POST if data) with a small in-memory TTL cache. Returns (status, ctype, body)."""
    key = url if data is None else url + "|" + data.decode("utf-8", "replace")
    now = time.time()
    if ttl:
        with _cache_lock:
            hit = _cache.get(key)
            if hit and hit[0] > now:
                return hit[1]
    if not _acquire():
        raise Bad("too many requests", 429, "inflight cap")
    h = {"User-Agent": USER_AGENT, "Accept": "*/*"}
    if headers:
        h.update(headers)
    req = urllib.request.Request(url, data=data, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            body = resp.read(max_bytes + 1)
            if len(body) > max_bytes:
                raise Bad("upstream unavailable", 502, "upstream response too large")
            result = (resp.status, resp.headers.get("Content-Type", "application/octet-stream"), body)
    except urllib.error.HTTPError as e:
        if e.code == 429 and honor_quota:
            retry = (e.headers.get("Retry-After", "") if e.headers else "").strip()
            if not re.fullmatch(r"(?:[0-9]{1,9}|[A-Z][a-z]{2}, [0-9]{2} [A-Z][a-z]{2} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT)", retry):
                retry = "60"
            raise Bad("too many requests", 429, "aircraft provider quota", retry) from None
        if e.code == 204:
            result = (204, "application/json", b"")
        else:
            raise Bad("upstream unavailable", 502, "upstream HTTP %d" % e.code)
    except (urllib.error.URLError, OSError):
        raise Bad("upstream unavailable", 502, "upstream unreachable")
    finally:
        _release()
    if ttl and result[0] == 200:
        with _cache_lock:
            if len(_cache) > 3000:
                _cache.clear()
            _cache[key] = (now + ttl, result)
    return result


# ---------------------------------------------------------------- API routes
def api_adsb(p):
    _only(p, {"lat", "lon", "dist"})
    lat, lon = _num(p, "lat", -90, 90), _num(p, "lon", -180, 180)
    dist_raw = p["dist"][0]
    if not re.fullmatch(r"\d{1,3}", dist_raw):
        raise Bad("missing or invalid dist")
    dist = int(dist_raw)
    if dist < 1 or dist > 250:
        raise Bad("dist out of range")
    primary = "https://api.adsb.lol/v2/lat/%.4f/lon/%.4f/dist/%d" % (lat, lon, dist)
    try:
        return fetch(primary, ttl=3, honor_quota=True)
    except Bad as e:
        if e.status != 502:
            raise
    return fetch("https://api.airplanes.live/v2/point/%.4f/%.4f/%d" % (lat, lon, dist), ttl=3, honor_quota=True)


def api_metar(p):
    _only(p, {"bbox"})
    try:
        raw = p["bbox"][0].split(",")
    except (KeyError, IndexError):
        raise Bad("bbox must be south,west,north,east")
    if len(raw) != 4 or any(not _NUM.fullmatch(x) for x in raw):
        raise Bad("bbox must be south,west,north,east")
    s, w, n, e = (float(x) for x in raw)
    if not (-90 <= s < n <= 90 and -180 <= w <= 180 and -180 <= e <= 180):
        raise Bad("bbox out of range")
    url = "https://aviationweather.gov/api/data/metar?bbox=%.3f,%.3f,%.3f,%.3f&format=json" % (s, w, n, e)
    return fetch(url, ttl=120)


_WX_KEYS = {"latitude", "longitude", "current", "hourly", "temperature_unit", "wind_speed_unit",
            "precipitation_unit", "timezone", "forecast_days", "past_days"}
_WX_ENUM = {
    "temperature_unit": {"celsius", "fahrenheit"},
    "wind_speed_unit": {"kmh", "ms", "mph", "kn"},
    "precipitation_unit": {"mm", "inch"},
}
_WX_VAR = re.compile(r"[a-z0-9_]{1,48}")
_TZ = re.compile(r"[A-Za-z0-9+\-]{1,32}(?:/[A-Za-z0-9+\-_]{1,32}){0,2}")


def _wx_vars(raw, name):
    parts = raw.split(",")
    if not 1 <= len(parts) <= 16 or any(not _WX_VAR.fullmatch(part) for part in parts):
        raise Bad("invalid " + name)
    return ",".join(parts)


def api_weather(p):
    _only(p, _WX_KEYS)
    if "latitude" not in p or "longitude" not in p:
        raise Bad("latitude and longitude required")
    lats = _coord_list(p["latitude"][0], 90)
    lons = _coord_list(p["longitude"][0], 180)
    if len(lats) != len(lons):
        raise Bad("latitude and longitude count mismatch")
    q = {"latitude": ",".join("%.4f" % v for v in lats), "longitude": ",".join("%.4f" % v for v in lons)}
    for name in ("current", "hourly"):
        if name in p:
            q[name] = _wx_vars(p[name][0], name)
    for name, allowed in _WX_ENUM.items():
        if name in p:
            if p[name][0] not in allowed:
                raise Bad("invalid " + name)
            q[name] = p[name][0]
    if "timezone" in p:
        if not _TZ.fullmatch(p["timezone"][0]):
            raise Bad("invalid timezone")
        q["timezone"] = p["timezone"][0]
    if "forecast_days" in p:
        raw = p["forecast_days"][0]
        if not re.fullmatch(r"\d{1,2}", raw) or not 1 <= int(raw) <= 16:
            raise Bad("invalid forecast_days")
        q["forecast_days"] = raw
    if "past_days" in p:
        raw = p["past_days"][0]
        if not re.fullmatch(r"\d{1,2}", raw) or not 0 <= int(raw) <= 92:
            raise Bad("invalid past_days")
        q["past_days"] = raw
    return fetch("https://api.open-meteo.com/v1/forecast?" + urllib.parse.urlencode(q), ttl=300)


def _station(p):
    try:
        ids = p["ids"][0].upper()
    except (KeyError, IndexError):
        raise Bad("ids must be a 4-character station code")
    if not re.fullmatch(r"[A-Z0-9]{4}", ids):
        raise Bad("ids must be a 4-character station code")
    return ids


def api_report(p):
    _only(p, {"type", "ids"})
    kind = (p.get("type") or ["metar"])[0].lower()
    ids = _station(p)
    if kind in ("metar", "taf"):
        return fetch("https://aviationweather.gov/api/data/%s?ids=%s&format=json" % (kind, ids), ttl=120)
    if kind in ("asos", "awos"):
        q = urllib.parse.urlencode({"station": ids[1:] if ids.startswith("K") else ids, "data": "metar",
                                    "hours": "3", "tz": "UTC", "format": "onlycomma", "latlon": "no",
                                    "missing": "M", "trace": "T", "direct": "no", "report_type": "3"})
        status, _, body = fetch("https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py?" + q, ttl=300)
        lines = [ln for ln in body.decode("utf-8", "replace").splitlines()[1:] if ln.strip()]
        text = "\n".join(ln.split(",", 2)[-1] for ln in lines[-6:])
        return (200, "text/plain; charset=utf-8", text.encode("utf-8"))
    if kind == "atis":
        payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                              "params": {"name": "get_datis", "arguments": {"icao": ids}}}).encode()
        status, _, body = fetch("https://atisrelay.com/mcp", ttl=120, data=payload,
                                headers={"Content-Type": "application/json",
                                         "Accept": "application/json, text/event-stream"})
        text = body.decode("utf-8", "replace")
        # Streamable HTTP may answer as SSE "data: {...}" lines.
        for line in text.splitlines():
            if line.startswith("data:"):
                text = line[5:].strip()
        try:
            doc = json.loads(text)
            content = doc.get("result", {}).get("content", [])
            text = "\n".join(c.get("text", "") for c in content if isinstance(c, dict)) or text
        except ValueError:
            pass
        return (200, "text/plain; charset=utf-8", text.encode("utf-8"))
    raise Bad("type must be metar, taf, atis, asos or awos")


def api_rainviewer(p):
    _only(p, set())
    return fetch("https://api.rainviewer.com/public/weather-maps.json", ttl=120)


def api_geocode(p):
    _only(p, {"q"})
    q = (p.get("q") or [""])[0].strip()
    if not q or len(q) > 120 or any(ord(ch) < 32 or ch in "<>{}\\|`^" for ch in q):
        raise Bad("q required (max 120 chars)")
    try:
        with _nominatim_lock:  # Nominatim usage policy: max 1 request/second
            wait = 1.0 - (time.time() - _nominatim_last[0])
            if wait > 0:
                time.sleep(wait)
            _nominatim_last[0] = time.time()
        _, _, body = fetch("https://nominatim.openstreetmap.org/search?" +
                           urllib.parse.urlencode({"q": q, "format": "json", "limit": "1", "addressdetails": "0"}),
                           ttl=86400)
        hits = json.loads(body)
        if hits:
            out = {"lat": float(hits[0]["lat"]), "lon": float(hits[0]["lon"]),
                   "label": hits[0].get("display_name", q), "source": "nominatim"}
            return (200, "application/json", json.dumps(out).encode())
    except Bad as e:
        if e.status != 502:
            raise
    except (ValueError, KeyError):
        pass
    # Fallback: Open-Meteo geocoding understands city / ZIP names.
    try:
        _, _, body = fetch("https://geocoding-api.open-meteo.com/v1/search?" +
                           urllib.parse.urlencode({"name": q, "count": "1", "language": "en", "format": "json"}),
                           ttl=86400)
        res = json.loads(body).get("results") or []
        if res:
            r = res[0]
            label = ", ".join(x for x in (r.get("name"), r.get("admin1"), r.get("country_code")) if x)
            out = {"lat": float(r["latitude"]), "lon": float(r["longitude"]), "label": label, "source": "open-meteo"}
            return (200, "application/json", json.dumps(out).encode())
    except Bad as e:
        if e.status != 502:
            raise
    except (ValueError, KeyError):
        pass
    raise Bad("not found", 404)


API_ROUTES = {
    "/api/adsb": api_adsb,
    "/api/aircraft": api_adsb,
    "/api/metar": api_metar,
    "/api/weather": api_weather,
    "/api/weather-report": api_report,
    "/api/rainviewer": api_rainviewer,
    "/api/geocode": api_geocode,
}

# ---------------------------------------------------------------- tiles
TILE_PATTERNS = [
    (re.compile(r"^/tiles/eox/(\d{1,2})/(\d{1,5})/(\d{1,5})\.jpg$"),
     "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/%s/%s/%s.jpg", 19),
    (re.compile(r"^/tiles/lights/(\d{1,2})/(\d{1,5})/(\d{1,5})\.png$"),
     "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/2016-01-01/"
     "GoogleMapsCompatible_Level8/%s/%s/%s.png", 8),
    (re.compile(r"^/tiles/sectional/(\d{1,2})/(\d{1,5})/(\d{1,5})$"),
     "https://tiles.arcgis.com/tiles/ssFJjBXIUyZDrSYZ/arcgis/rest/services/VFR_Sectional/MapServer/tile/%s/%s/%s", 12),
]
RAIN_RE = re.compile(r"^/tiles/rain/v2/radar/[0-9a-f]{6,32}/256/(\d)/(\d{1,3})/(\d{1,3})/2/1_1\.png$")


def tile_route(path):
    m = RAIN_RE.match(path)
    if m:
        z, x, y = (int(v) for v in m.groups())
        if z > 7 or x >= 2 ** z or y >= 2 ** z:
            raise Bad("tile out of range")
        return fetch("https://tilecache.rainviewer.com" + path[len("/tiles/rain"):], ttl=600)
    for rx, tmpl, maxz in TILE_PATTERNS:
        m = rx.match(path)
        if not m:
            continue
        z, a, b = (int(v) for v in m.groups())
        if z > maxz or a >= 2 ** z or b >= 2 ** z:
            raise Bad("tile out of range")
        status, ctype, body = fetch(tmpl % (z, a, b), ttl=86400)
        if ctype == "application/octet-stream":
            ctype = "image/png" if body[:4] == b"\x89PNG" else "image/jpeg" if body[:2] == b"\xff\xd8" else ctype
        return (status, ctype, body)
    raise Bad("unknown tile", 404)


class Handler(SimpleHTTPRequestHandler):
    server_version = "FlightWeb/1.0"

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=WEB_ROOT, **kw)

    def log_message(self, fmt, *args):
        if os.environ.get("FLIGHT_WEB_QUIET"):
            return
        super().log_message(fmt, *args)

    def _send(self, status, ctype, body, cache="no-store", retry_after=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.send_header("Access-Control-Allow-Origin", "*")
        if retry_after is not None:
            self.send_header("Retry-After", retry_after)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _public(self, status, retry_after=None):
        msg = {429: "too many requests", 502: "upstream unavailable"}.get(status, "internal error")
        self._send(status, "application/json", json.dumps({"error": msg}).encode(), retry_after=retry_after)

    def _fail(self, e):
        # 400/404 text is a short message we wrote. Everything else stays generic.
        msg = str(e)
        if e.status in (400, 404) and "\n" not in msg and len(msg) <= 160:
            return self._send(e.status, "application/json", json.dumps({"error": msg}).encode())
        _log("%s %s" % (e.status, getattr(e, "detail", msg)))
        self._public(e.status if e.status in (429, 500, 502) else 500, e.retry_after)

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        parts = urllib.parse.urlsplit(self.path)
        path = parts.path
        try:
            if path == "/healthz":
                return self._send(200, "application/json", b'{"ok": true}')
            proxied = path.startswith("/api/") or path.startswith("/tiles/")
            if proxied:
                if len(path) > 512 or len(parts.query) > 4096:
                    raise Bad("bad request")
                kind = "tile" if path.startswith("/tiles/") else "api"
                if not _allow(_client_ip(self), kind):
                    raise Bad("too many requests", 429, "rate limit")
            if path in API_ROUTES:
                status, ctype, body = API_ROUTES[path](urllib.parse.parse_qs(parts.query))
                return self._send(status, ctype, body)
            if path.startswith("/api/"):
                raise Bad("unknown API route", 404)
            if path.startswith("/tiles/"):
                if parts.query:
                    raise Bad("unexpected parameter")
                status, ctype, body = tile_route(path)
                return self._send(status, ctype, body, cache="public, max-age=3600")
        except Bad as e:
            return self._fail(e)
        except Exception:
            _log(traceback.format_exc().rstrip())
            return self._public(500)
        if path in SHELL_FILES:
            return self._serve_shell(path)
        return super().do_GET()

    def _shell_cache(self, path):
        if path in SHELL_NO_STORE:
            return "no-store, must-revalidate"
        return "no-cache, no-store, must-revalidate"

    def _serve_shell(self, path):
        """Serve an app-shell file. 304 only when If-None-Match equals the content hash."""
        try:
            with open(os.path.join(WEB_ROOT, SHELL_FILES[path]), "rb") as fh:
                data = fh.read()
        except OSError:
            self.send_error(404, "File not found")
            return
        etag = '"%s"' % hashlib.sha256(data).hexdigest()[:32]
        cache = self._shell_cache(path)
        inm = self.headers.get("If-None-Match", "")
        tags = [p.strip() for p in inm.split(",")] if inm else []
        if etag in tags or inm.strip() == "*":
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", cache)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", self.guess_type(SHELL_FILES[path]))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("ETag", etag)
        self.send_header("Cache-Control", cache)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def end_headers(self):
        path = urllib.parse.urlsplit(self.path).path
        if path not in SHELL_FILES and not path.startswith(("/api/", "/tiles/")):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def guess_type(self, path):
        if path.endswith(".webmanifest") or path.endswith("manifest.json"):
            return "application/manifest+json"
        if path.endswith(".js"):
            return "text/javascript"
        return super().guess_type(path)


def make_server(host="0.0.0.0", port=8080):
    return ThreadingHTTPServer((host, port), Handler)


def main():
    port = int(os.environ.get("PORT", sys.argv[1] if len(sys.argv) > 1 else 8080))
    httpd = make_server("0.0.0.0", port)
    print("Airspace Personal web on http://0.0.0.0:%d  (open http://<this-computer-ip>:%d on iPhone/iPad)" % (port, port),
          flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
