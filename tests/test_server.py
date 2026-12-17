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

        def fake_fetch(url, ttl=0, data=None, headers=None, max_bytes=0):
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
        self.assertEqual(self.get("/api/metar?bbox=31.6,-111.6,32.7,-110.3")[0], 200)
        self.assertEqual(self.get("/api/weather?latitude=32.1&longitude=-110.9&current=temperature_2m")[0], 200)
        self.assertEqual(self.get("/api/rainviewer")[0], 200)
        status, _, body = self.get("/api/geocode?q=85701")
        self.assertEqual(status, 200)
        self.assertAlmostEqual(json.loads(body)["lat"], 32.22)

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

    def test_js_syntax(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node not installed")
        for f in ("web/app.js", "web/sw.js", "web/config.js", "worker.js"):
            subprocess.run([node, "--check", os.path.join(ROOT, f)], check=True)


if __name__ == "__main__":
    unittest.main()
