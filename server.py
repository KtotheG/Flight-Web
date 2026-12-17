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
import json
import math
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
WEB_ROOT = os.path.join(HERE, "web")
USER_AGENT = "Flight-Web/1.0 (personal Airspace Personal PWA; github.com/KtotheG/Flight-Web)"
TIMEOUT = 20
MAX_BYTES = 8 * 1024 * 1024

_cache = {}
_cache_lock = threading.Lock()
_nominatim_lock = threading.Lock()
_nominatim_last = [0.0]


class Bad(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def _num(params, name, lo, hi):
    try:
        v = float(params[name][0])
    except (KeyError, ValueError, IndexError):
        raise Bad("missing or invalid " + name)
    if not math.isfinite(v) or v < lo or v > hi:
        raise Bad(name + " out of range")
    return v


def fetch(url, ttl=0, data=None, headers=None, max_bytes=MAX_BYTES):
    """GET (or POST if data) with a small in-memory TTL cache. Returns (status, ctype, body)."""
    key = url if data is None else url + "|" + data.decode("utf-8", "replace")
    now = time.time()
    if ttl:
        with _cache_lock:
            hit = _cache.get(key)
            if hit and hit[0] > now:
                return hit[1]
    h = {"User-Agent": USER_AGENT, "Accept": "*/*"}
    if headers:
        h.update(headers)
    req = urllib.request.Request(url, data=data, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            body = resp.read(max_bytes + 1)
            if len(body) > max_bytes:
                raise Bad("upstream response too large", 502)
            result = (resp.status, resp.headers.get("Content-Type", "application/octet-stream"), body)
    except urllib.error.HTTPError as e:
        if e.code == 204:
            result = (204, "application/json", b"")
        else:
            raise Bad("upstream HTTP %d" % e.code, 502)
    except (urllib.error.URLError, OSError) as e:
        raise Bad("upstream unreachable: %s" % getattr(e, "reason", e), 502)
    if ttl and result[0] == 200:
        with _cache_lock:
            if len(_cache) > 3000:
                _cache.clear()
            _cache[key] = (now + ttl, result)
    return result


# ---------------------------------------------------------------- API routes
def api_adsb(p):
    lat, lon = _num(p, "lat", -90, 90), _num(p, "lon", -180, 180)
    dist = int(_num(p, "dist", 1, 250))
    return fetch("https://api.adsb.lol/v2/lat/%.4f/lon/%.4f/dist/%d" % (lat, lon, dist), ttl=3)


def api_metar(p):
    try:
        parts = [float(x) for x in p["bbox"][0].split(",")]
    except (KeyError, ValueError, IndexError):
        raise Bad("bbox must be south,west,north,east")
    if len(parts) != 4 or not all(math.isfinite(x) for x in parts):
        raise Bad("bbox must be south,west,north,east")
    s, w, n, e = parts
    if not (-90 <= s < n <= 90 and -180 <= w <= 180 and -180 <= e <= 180):
        raise Bad("bbox out of range")
    url = "https://aviationweather.gov/api/data/metar?bbox=%.3f,%.3f,%.3f,%.3f&format=json" % (s, w, n, e)
    return fetch(url, ttl=120)


_WX_KEYS = {"latitude", "longitude", "current", "hourly", "temperature_unit", "wind_speed_unit",
            "precipitation_unit", "timezone", "forecast_days", "past_days"}


def api_weather(p):
    q = {k: v[0] for k, v in p.items() if k in _WX_KEYS}
    if "latitude" not in q or "longitude" not in q:
        raise Bad("latitude and longitude required")
    for k, lim in (("latitude", 90), ("longitude", 180)):
        vals = q[k].split(",")
        if len(vals) > 110:
            raise Bad("too many points")
        for v in vals:
            try:
                f = float(v)
            except ValueError:
                raise Bad("invalid " + k)
            if not math.isfinite(f) or abs(f) > lim:
                raise Bad(k + " out of range")
    return fetch("https://api.open-meteo.com/v1/forecast?" + urllib.parse.urlencode(q), ttl=300)


def _station(p):
    ids = (p.get("ids") or [""])[0].upper()
    if not re.fullmatch(r"[A-Z0-9]{4}", ids):
        raise Bad("ids must be a 4-character station code")
    return ids


def api_report(p):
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
    return fetch("https://api.rainviewer.com/public/weather-maps.json", ttl=120)


def api_geocode(p):
    q = (p.get("q") or [""])[0].strip()
    if not q or len(q) > 120:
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
    except (Bad, ValueError, KeyError):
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
    except (Bad, ValueError, KeyError):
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

    def _send(self, status, ctype, body, cache="no-store"):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _error(self, e):
        body = json.dumps({"error": str(e)}).encode()
        self._send(getattr(e, "status", 500), "application/json", body)

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        parts = urllib.parse.urlsplit(self.path)
        path = parts.path
        try:
            if path == "/healthz":
                return self._send(200, "application/json", b'{"ok": true}')
            if path in API_ROUTES:
                status, ctype, body = API_ROUTES[path](urllib.parse.parse_qs(parts.query))
                return self._send(status, ctype, body)
            if path.startswith("/api/"):
                raise Bad("unknown API route", 404)
            if path.startswith("/tiles/"):
                status, ctype, body = tile_route(path)
                return self._send(status, ctype, body, cache="public, max-age=3600")
        except Bad as e:
            return self._error(e)
        except Exception as e:  # never crash the server on one bad request
            return self._error(Bad("internal error: %s" % e, 500))
        if path == "/":
            self.path = "/index.html"
        return super().do_GET()

    def end_headers(self):
        if not self.path.startswith(("/api/", "/tiles/")):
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
