"""v35 Qodex PR #13 relay regressions.

1. HTTP-date Retry-After cooldowns keep fractional seconds (no early expiry).
2. Restriction notices in a primary 429 body survive failover to a backup scan.
"""
import io
import json
import unittest
from email.utils import formatdate
from unittest.mock import patch
from urllib.error import HTTPError

import server
from test_v29_relay_regression import _Response, STAMP
from test_v31_hold_regression import ThreeLegRelay


def quota_with_body(host, retry, body):
    return HTTPError("https://%s/" % host, 429, "quota", {"Retry-After": retry}, io.BytesIO(body))


class HttpDateCooldownTests(unittest.TestCase):
    def setUp(self):
        server._provider_quota_until.clear()
        self.addCleanup(server._provider_quota_until.clear)

    def test_http_date_delay_keeps_fractional_seconds(self):
        deadline = STAMP + 100
        header = formatdate(deadline, usegmt=True)
        with patch.object(server.time, "time", return_value=deadline - 10.4):
            self.assertAlmostEqual(server._retry_after_seconds(header), 10.4, places=3)
            mono = server.time.monotonic()
            server._note_provider_quota("https://api.adsb.lol/v2/lat/1/lon/2/dist/3", header)
            until = server._provider_quota_until[server._provider_key("https://api.adsb.lol/v2/lat/1/lon/2/dist/3")]
        # Truncating to int would end the cooldown 0.4 s early.
        self.assertGreater(until - mono, 10.3)
        self.assertAlmostEqual(until - mono, 10.4, places=2)

    def test_delta_seconds_unchanged(self):
        self.assertEqual(server._retry_after_seconds("42"), 42)


class PrimaryQuotaNoticeTests(ThreeLegRelay, unittest.TestCase):
    def scan(self, *rows):
        return lambda: _Response(json.dumps({"ac": list(rows), "now": STAMP * 1000}).encode())

    def rows(self, result):
        self.assertNotIsInstance(result, server.Bad, getattr(result, "detail", result))
        return json.loads(result[2])["ac"]

    def test_primary_429_body_notices_survive_secondary_success(self):
        body = json.dumps({"ac": [{"hex": "aaa001", "dbFlags": 8}]}).encode()
        result, calls = self.relay(quota_with_body("api.adsb.lol", "60", body),
                                   self.scan({"hex": "aaa001", "lat": 32.0, "lon": -111.0, "seen_pos": 0}),
                                   self.scan())
        rows = self.rows(result)
        notices = [r for r in rows if r.get("hex", "").lower() == "aaa001" and (r.get("dbFlags", 0) & 13)]
        self.assertTrue(notices, "primary 429 restriction notice lost on backup failover: %r" % rows)

    def test_primary_429_body_notices_survive_tertiary_success(self):
        body = json.dumps({"ac": [{"hex": "~bbb002"}]}).encode()
        result, calls = self.relay(quota_with_body("api.adsb.lol", "60", body),
                                   urllib_down(),
                                   self.scan({"hex": "ccc003", "lat": 32.0, "lon": -111.0}))
        rows = self.rows(result)
        self.assertTrue(any(r.get("hex", "").lower() == "~bbb002" for r in rows),
                        "primary 429 restriction notice lost on tertiary failover: %r" % rows)

    def test_primary_429_without_notices_adds_nothing(self):
        # Negative control: a 429 body with only unrestricted rows adds no notices.
        body = json.dumps({"ac": [{"hex": "ddd004", "flight": "SWA1"}]}).encode()
        result, calls = self.relay(quota_with_body("api.adsb.lol", "60", body),
                                   self.scan({"hex": "ccc003", "lat": 32.0, "lon": -111.0}),
                                   self.scan())
        rows = self.rows(result)
        self.assertEqual([r["hex"] for r in rows], ["ccc003"])

    def test_primary_429_oversized_body_is_ignored(self):
        big = json.dumps({"ac": [{"hex": "aaa001", "dbFlags": 8}], "pad": "x" * (5 * 1024 * 1024)}).encode()
        result, calls = self.relay(quota_with_body("api.adsb.lol", "60", big),
                                   self.scan({"hex": "ccc003", "lat": 32.0, "lon": -111.0}),
                                   self.scan())
        rows = self.rows(result)
        self.assertEqual([r["hex"] for r in rows], ["ccc003"])


def urllib_down():
    import urllib.error
    return urllib.error.URLError("down")


if __name__ == "__main__":
    unittest.main()
