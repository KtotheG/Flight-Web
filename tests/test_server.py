"""Smoke tests for the Flight-Web static server and proxy (stdlib only).

Run: python3 -m unittest discover -s tests -v
Network is not required: upstream fetches are stubbed.
"""
import json
import os
import shutil
import subprocess
import sys
import threading
import unittest
from unittest.mock import patch
from email.message import Message
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
import server  # noqa: E402


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.calls = []
        cls.orig_fetch = server.fetch

        def fake_fetch(url, ttl=0, data=None, headers=None, max_bytes=0, honor_quota=False):
            cls.calls.append(url)
            if "weather-maps.json" in url:
                return 200, "application/json", b'{"host":"https://tilecache.rainviewer.com","radar":{"past":[]}}'
            if "nominatim" in url:
                return 200, "application/json", b'[{"lat":"32.22","lon":"-110.97","display_name":"85701"}]'
            if "/tiles/" in url or "tile/" in url or "wmts" in url:
                return 200, "application/octet-stream", b"\x89PNG\r\n\x1a\n"
            return 200, "application/json", b'{"ac":[]}'

        server.fetch = fake_fetch
        cls.httpd = server.make_server("127.0.0.1", 0)
        cls.port = cls.httpd.server_address[1]
        cls.thread = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        server.fetch = cls.orig_fetch

    def get(self, path):
        try:
            with urllib.request.urlopen("http://127.0.0.1:%d%s" % (self.port, path), timeout=10) as r:
                return r.status, r.headers.get("Content-Type"), r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.headers.get("Content-Type"), e.read()

    def test_static_files(self):
        for path, needle in (("/", b"AIRSPACE PERSONAL"), ("/index.html", b"apple-mobile-web-app-capable"),
                             ("/app.js", b"FlightWeb"), ("/app.css", b"safe-area-inset"), ("/config.js", b"apiBase")):
            status, ctype, body = self.get(path)
            self.assertEqual(status, 200, path)
            self.assertIn(needle, body, path)
        status, ctype, _ = self.get("/manifest.json")
        self.assertEqual(status, 200)
        self.assertEqual(ctype, "application/manifest+json")
        self.assertEqual(self.get("/icons/apple-touch-icon.png")[0], 200)
        self.assertEqual(self.get("/healthz")[0], 200)

    def test_shell_ignores_fixed_mtime(self):
        """Container builds stamp files with 20 Oct 2018. That date must not 304 the app shell."""
        ims = "Sat, 20 Oct 2018 01:46:40 GMT"
        for path in ("/", "/app.js", "/sw.js", "/app.css", "/index.html"):
            req = urllib.request.Request("http://127.0.0.1:%d%s" % (self.port, path),
                                         headers={"If-Modified-Since": ims})
            with urllib.request.urlopen(req, timeout=10) as r:
                self.assertEqual(r.status, 200, path)
                cc = r.headers.get("Cache-Control") or ""
                self.assertIn("no-store", cc, path)
                self.assertIn("must-revalidate", cc, path)
                self.assertIsNone(r.headers.get("Last-Modified"), path)
                etag = r.headers.get("ETag")
                self.assertTrue(etag and etag.startswith('"') and etag.endswith('"'), path)
            req304 = urllib.request.Request("http://127.0.0.1:%d%s" % (self.port, path),
                                             headers={"If-None-Match": etag, "If-Modified-Since": ims})
            try:
                urllib.request.urlopen(req304, timeout=10)
                self.fail("expected 304 for %s" % path)
            except urllib.error.HTTPError as e:
                self.assertEqual(e.code, 304, path)
                self.assertIsNone(e.headers.get("Last-Modified"), path)

    def test_pwa_meta(self):
        _, _, html = self.get("/")
        for needle in (b"viewport-fit=cover", b"black-translucent", b"apple-touch-icon", b"manifest.json"):
            self.assertIn(needle, html)
        _, _, css = self.get("/app.css")
        self.assertIn(b"-webkit-fill-available", css)
        self.assertIn(b"body.portrait", css)
        self.assertIn(b"body.landscape", css)
        self.assertNotIn(b":has(", css)

    def test_api_routes(self):
        self.calls.clear()
        self.assertEqual(self.get("/api/adsb?lat=32.1161&lon=-110.941&dist=40")[0], 200)
        self.assertEqual(self.get("/api/aircraft?lat=32.1161&lon=-110.941&dist=40")[0], 200)
        self.assertIn("https://api.adsb.lol/v2/lat/32.1161/lon/-110.9410/dist/40", self.calls)

    def test_adsb_falls_back_when_primary_fails(self):
        orig = server.fetch
        seen = []

        def flaky(url, ttl=0, data=None, headers=None, max_bytes=0, honor_quota=False):
            seen.append(url)
            if "adsb.lol" in url:
                raise server.Bad("upstream unavailable", 502, "timeout")
            return 200, "application/json", b'{"ac":[{"hex":"abc123"}]}'

        server.fetch = flaky
        try:
            status, _, body = self.get("/api/adsb?lat=32.1161&lon=-110.941&dist=10")
        finally:
            server.fetch = orig
        self.assertEqual(status, 200)
        self.assertIn(b"abc123", body)
        self.assertTrue(any("adsb.lol" in u for u in seen))
        self.assertIn("https://api.airplanes.live/v2/point/32.1161/-110.9410/10", seen)
        self.assertEqual(self.get("/api/metar?bbox=31.6,-111.6,32.7,-110.3")[0], 200)
        self.assertEqual(self.get("/api/weather?latitude=32.1&longitude=-110.9&current=temperature_2m")[0], 200)
        self.assertEqual(self.get("/api/rainviewer")[0], 200)
        status, _, body = self.get("/api/geocode?q=85701")
        self.assertEqual(status, 200)
        self.assertAlmostEqual(json.loads(body)["lat"], 32.22)

    def test_adsb_provider_quota_surfaces_and_does_not_fallback(self):
        for header, expected in (("60", "60"), ("Sun, 20 Dec 2026 07:27:00 GMT", "Sun, 20 Dec 2026 07:27:00 GMT"), ("unavailable", "60")):
            source_headers = Message()
            source_headers["Retry-After"] = header
            calls = []
            def unavailable(request, **kwargs):
                calls.append(request.full_url)
                raise urllib.error.HTTPError(request.full_url, 429, "quota", source_headers, None)
            with patch.object(server, "fetch", type(self).orig_fetch), patch.object(urllib.request, "urlopen", side_effect=unavailable):
                # Use the original opener only for the local test server, and a
                # fake upstream host to prove the normal proxy branch handles 429.
                real_opener = urllib.request.build_opener()
                with self.assertRaises(urllib.error.HTTPError) as caught:
                    real_opener.open("http://127.0.0.1:%d/api/adsb?lat=32.1161&lon=-110.941&dist=17" % self.port, timeout=10)
            self.assertEqual(caught.exception.code, 429)
            self.assertEqual(caught.exception.headers.get("Retry-After"), expected)
            self.assertEqual(json.loads(caught.exception.read()), {"error": "too many requests"})
            caught.exception.close()
            self.assertEqual(calls, ["https://api.adsb.lol/v2/lat/32.1161/lon/-110.9410/dist/17"])

    def test_api_validation(self):
        for path in ("/api/adsb?lat=abc&lon=0&dist=10", "/api/adsb?lat=91&lon=0&dist=10",
                     "/api/adsb?lat=0&lon=0&dist=999", "/api/metar?bbox=1,2,3", "/api/metar?bbox=5,0,1,2",
                     "/api/weather?latitude=1", "/api/geocode?q=", "/api/weather-report?type=metar&ids=TOOLONG",
                     "/api/weather-report?type=bogus&ids=KTUS", "/api/unknown"):
            status, _, body = self.get(path)
            self.assertIn(status, (400, 404), path)
            self.assertIn(b"error", body)

    def test_tiles(self):
        self.calls.clear()
        self.assertEqual(self.get("/tiles/sectional/9/207/97")[0], 200)
        self.assertIn("VFR_Sectional/MapServer/tile/9/207/97", self.calls[-1])
        self.assertEqual(self.get("/tiles/eox/9/207/97.jpg")[0], 200)
        self.assertEqual(self.get("/tiles/lights/6/25/12.png")[0], 200)
        self.assertEqual(self.get("/tiles/rain/v2/radar/3bbf7547a9e3/256/6/12/25/2/1_1.png")[0], 200)
        for bad in ("/tiles/sectional/13/1/1", "/tiles/sectional/9/999/1", "/tiles/eox/9/1/1.png",
                    "/tiles/rain/v2/radar/zz/256/6/1/1/2/1_1.png", "/tiles/other/1/1/1"):
            self.assertIn(self.get(bad)[0], (400, 404), bad)

    def test_path_traversal_blocked(self):
        status, _, body = self.get("/../server.py")
        self.assertNotIn(b"def make_server", body)

    def test_errors_are_sanitized(self):
        orig = server.fetch

        def explode(url, ttl=0, data=None, headers=None, max_bytes=0, honor_quota=False):
            raise RuntimeError("SECRET_TOKEN traceback /opt/server.py line 12")

        server.fetch = explode
        try:
            status, _, body = self.get("/api/rainviewer")
        finally:
            server.fetch = orig
        self.assertEqual(status, 500)
        self.assertEqual(json.loads(body), {"error": "internal error"})
        self.assertNotIn(b"SECRET_TOKEN", body)
        self.assertNotIn(b"Traceback", body)
        self.assertNotIn(b"server.py", body)

        def upstream(url, ttl=0, data=None, headers=None, max_bytes=0, honor_quota=False):
            raise server.Bad("upstream unavailable", 502, "upstream HTTP 503 from https://internal.example/secret")

        server.fetch = upstream
        try:
            status, _, body = self.get("/api/rainviewer")
        finally:
            server.fetch = orig
        self.assertEqual(status, 502)
        self.assertEqual(json.loads(body), {"error": "upstream unavailable"})
        self.assertNotIn(b"internal.example", body)
        self.assertNotIn(b"503", body)
        self.assertNotIn(b"secret", body)

    def test_strict_query_validation(self):
        app_wx = ("/api/weather?latitude=32.100,32.200&longitude=-110.900,-110.800"
                  "&current=temperature_2m,wind_speed_10m,wind_direction_10m,cloud_cover,precipitation"
                  "&temperature_unit=fahrenheit&wind_speed_unit=kn")
        self.calls.clear()
        self.assertEqual(self.get(app_wx)[0], 200)
        self.assertTrue(any("temperature_unit=fahrenheit" in u and "wind_speed_unit=kn" in u for u in self.calls))
        for path in ("/api/adsb?lat=0&lon=0&dist=10&extra=1",
                     "/api/aircraft?lat=0&lon=0&dist=10&x=1",
                     "/api/adsb?lat=0&lon=0&dist=10.5",
                     "/api/weather?latitude=32&longitude=-110&bogus=1",
                     "/api/weather?latitude=91&longitude=0",
                     "/api/weather?latitude=1,2&longitude=1",
                     "/api/weather?latitude=1&longitude=1&temperature_unit=kelvin",
                     "/api/weather?latitude=1&longitude=1&current=../etc",
                     "/api/metar?bbox=1,2,3,4&x=1",
                     "/api/metar?bbox=0,-181,1,0",
                     "/api/metar?bbox=1e2,0,2,1",
                     "/api/geocode?q=tucson&x=1",
                     "/api/weather-report?type=metar&ids=KTUS&x=1",
                     "/api/weather-report?type=metar&ids=KTU",
                     "/api/rainviewer?x=1",
                     "/tiles/eox/2/1/1.jpg?x=1"):
            status, _, body = self.get(path)
            self.assertEqual(status, 400, path)
            err = json.loads(body)["error"]
            self.assertNotIn("\n", err)
            self.assertNotIn("Traceback", err)
            self.assertNotIn("Exception", err)

    def test_rate_limit(self):
        server._buckets.clear()
        old = server.API_LIMIT
        server.API_LIMIT = 3
        try:
            for _ in range(3):
                self.assertEqual(self.get("/api/rainviewer")[0], 200)
            status, _, body = self.get("/api/rainviewer")
            self.assertEqual(status, 429)
            self.assertEqual(json.loads(body), {"error": "too many requests"})
            self.assertNotIn(b"Traceback", body)
            self.assertEqual(self.get("/")[0], 200)
            self.assertEqual(self.get("/healthz")[0], 200)
        finally:
            server.API_LIMIT = old
            server._buckets.clear()
        old_cap = server.MAX_INFLIGHT
        server.MAX_INFLIGHT = 0
        try:
            with self.assertRaises(server.Bad) as caught:
                self.orig_fetch("https://example.invalid/nope")
            self.assertEqual(caught.exception.status, 429)
            self.assertNotIn("example.invalid", str(caught.exception))
        finally:
            server.MAX_INFLIGHT = old_cap

    def test_js_syntax(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        for f in ("web/app.js", "web/sw.js", "web/config.js", "worker.js"):
            subprocess.run([node, "--check", os.path.join(ROOT, f)], check=True)


if __name__ == "__main__":
    unittest.main()
