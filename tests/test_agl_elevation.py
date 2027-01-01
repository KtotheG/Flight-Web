"""AGL: /api/elevation terrain lookup (mocked Open-Meteo)."""
import io
import json
import unittest
from unittest.mock import patch

import server


class _Resp(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.close()


class ElevationTests(unittest.TestCase):
    def setUp(self):
        server._ELEV_CACHE.clear()

    def test_lookup_cache_invalid_and_upstream_failure(self):
        calls = []

        def fake(req, timeout=None):
            calls.append((req.full_url, timeout))
            return _Resp(json.dumps({"elevation": [728.0]}).encode())

        with patch.object(server.urllib.request, "urlopen", side_effect=fake):
            status, ctype, body = server.api_elevation({"lat": ["32.1161"], "lon": ["-110.9410"]})
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(body), {"ok": True, "elev_ft": 2388})
            self.assertIn("api.open-meteo.com/v1/elevation", calls[0][0])
            self.assertEqual(calls[0][1], 3)
            # same ~1 km grid cell: served from cache, no second upstream call
            self.assertEqual(server.api_elevation({"lat": ["32.1180"], "lon": ["-110.9390"]})[2], body)
            self.assertEqual(len(calls), 1)
        for bad in ({}, {"lat": ["91"], "lon": ["0"]}, {"lat": ["0"], "lon": ["181"]},
                    {"lat": ["nan"], "lon": ["0"]}, {"lat": ["abc"], "lon": ["0"]}):
            with self.assertRaises(server.Bad) as cm:
                server.api_elevation(bad)
            self.assertEqual(cm.exception.status, 400)
        server._ELEV_CACHE.clear()
        with patch.object(server.urllib.request, "urlopen", side_effect=OSError("timeout")):
            status, _, body = server.api_elevation({"lat": ["32.1"], "lon": ["-110.9"]})
        self.assertEqual((status, json.loads(body)), (200, {"ok": False}))
        with patch.object(server.urllib.request, "urlopen", side_effect=lambda req, timeout=None: _Resp(b'{"elevation":[null]}')):
            self.assertEqual(json.loads(server.api_elevation({"lat": ["33.1"], "lon": ["-110.9"]})[2]), {"ok": False})
        self.assertIn("/api/elevation", server.API_ROUTES)


if __name__ == "__main__":
    unittest.main()
