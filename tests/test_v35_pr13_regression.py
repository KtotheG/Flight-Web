"""v35 Qodex PR #13 relay regressions.

1. HTTP-date Retry-After cooldowns keep fractional seconds (no early expiry).
2. Restriction notices in a primary 429 body survive failover to a backup scan.
"""
import io
import json
import unittest
from email.utils import formatdate
from unittest.mock import patch
import urllib.error
from urllib.error import HTTPError

import server
from test_v29_relay_regression import _Response, STAMP
from test_v31_hold_regression import ThreeLegRelay, quota, untimed


def quota_with_body(host, retry, body):
    return HTTPError("https://%s/" % host, 429, "quota", {"Retry-After": retry}, io.BytesIO(body))


class HttpDateCooldownTests(unittest.TestCase):
    def setUp(self):
        server._provider_quota_until.clear()
        server._provider_quota_notices.clear()
        self.addCleanup(server._provider_quota_until.clear)
        self.addCleanup(server._provider_quota_notices.clear)

    def test_http_date_delay_keeps_fractional_seconds(self):
        deadline = STAMP + 100
        header = formatdate(deadline, usegmt=True)
        with patch.object(server.time, "time", return_value=deadline - 10.4), \
                patch.object(server.time, "monotonic", return_value=1000.0):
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




class QodexRound4QuotaNoticeTests(ThreeLegRelay, unittest.TestCase):
    def setUp(self):
        super().setUp()
        server._provider_quota_until.clear()
        server._provider_quota_notices.clear()
        self.addCleanup(server._provider_quota_until.clear)
        self.addCleanup(server._provider_quota_notices.clear)

    def scan(self, *rows):
        return lambda: _Response(json.dumps({"ac": list(rows), "now": STAMP * 1000}).encode())

    def rows(self, result):
        self.assertNotIsInstance(result, server.Bad, getattr(result, "detail", result))
        return json.loads(result[2])["ac"]

    def test_overlapping_429_notices_merge_and_preserve_overflow(self):
        url = "https://api.adsb.lol/v2/lat/32.0000/lon/-111.0000/dist/40"
        with patch.object(server.time, "monotonic", return_value=1000.0):
            server._note_provider_quota(url, "60")
            first = server._PrivacyNotices([{"hex": "aaa001", "dbFlags": 8}])
            first.overflow = True
            server._store_provider_notices(url, first)
            second = server._PrivacyNotices([{"hex": "bbb002", "dbFlags": 8}])
            second.overflow = False
            server._store_provider_notices(url, second)
            merged = server._cooldown_provider_notices(url)
        self.assertIsNotNone(merged)
        hexes = {n["hex"].lower() for n in merged}
        self.assertEqual(hexes, {"aaa001", "bbb002"})
        self.assertTrue(merged.overflow, "overflow flag lost when merging concurrent 429 notices")

    def test_new_bodyless_429_does_not_revive_expired_notices(self):
        url = "https://api.adsb.lol/v2/lat/32.0000/lon/-111.0000/dist/40"
        with patch.object(server.time, "monotonic", return_value=1000.0):
            server._note_provider_quota(url, "10")
            server._store_provider_notices(url, server._PrivacyNotices([{"hex": "aaa001", "dbFlags": 8}]))
        with patch.object(server.time, "monotonic", return_value=1020.0):
            server._note_provider_quota(url, "60")
            revived = server._cooldown_provider_notices(url)
        self.assertIsNone(revived, f"expired restriction notices revived by new cooldown: {revived!r}")

    def test_cached_primary_scan_does_not_bypass_cooldown_notices(self):
        # Prime primary cache for query A with an unrestricted row for aaa001.
        primary_responses = [
            _Response(json.dumps({"ac": [{"hex": "aaa001", "lat": 32.0, "lon": -111.0, "seen_pos": 0}],
                                  "now": STAMP * 1000}).encode()),
            quota_with_body("api.adsb.lol", "60", json.dumps({"ac": [{"hex": "aaa001", "dbFlags": 8}]}).encode()),
        ]

        def fake_open(req, timeout=None):
            host = server._provider_key(req.full_url)
            if host == "api.adsb.lol":
                nxt = primary_responses.pop(0)
                if isinstance(nxt, Exception):
                    raise nxt
                return nxt
            return _Response(json.dumps({"ac": [{"hex": "aaa001", "lat": 32.0, "lon": -111.0, "seen_pos": 0}],
                                         "now": STAMP * 1000}).encode())

        with patch.object(server, "_open_upstream", side_effect=fake_open),                 patch.object(server.time, "time", return_value=STAMP):
            r1 = server.api_adsb({"lat": ["32.0"], "lon": ["-111.0"], "dist": ["40"]})
            self.assertEqual(r1[3], "adsb.lol")
            # Different query B hits primary 429 with restriction notice for aaa001.
            r2 = server.api_adsb({"lat": ["33.0"], "lon": ["-111.0"], "dist": ["40"]})
            self.assertEqual(r2[3], "airplanes.live")
            # Repeat query A within TTL=3s: must NOT return stale primary cache hit without notice.
            r3 = server.api_adsb({"lat": ["32.0"], "lon": ["-111.0"], "dist": ["40"]})
        rows = self.rows(r3)
        restricted = [r for r in rows if r.get("hex", "").lower() == "aaa001" and (r.get("dbFlags", 0) & 13)]
        self.assertTrue(restricted, f"cached primary scan bypassed cooldown restriction notice: {rows!r}")

    def test_429_cooldown_registered_before_reading_body(self):
        url = "https://api.adsb.lol/v2/lat/32.0000/lon/-111.0000/dist/40"
        observed = []

        class ObservingStream(io.BytesIO):
            def read(self, *args, **kwargs):
                observed.append(server._provider_quota_remaining(url))
                return super().read(*args, **kwargs)

        err = HTTPError(url, 429, "quota", {"Retry-After": "45"},
                        ObservingStream(json.dumps({"ac": [{"hex": "aaa001", "dbFlags": 8}]}).encode()))

        token = server._cache_group.set("aircraft")
        try:
            with patch.object(server, "_open_upstream", side_effect=err):
                with self.assertRaises(server.Bad) as cm:
                    server.fetch(url, ttl=0, honor_quota=True)
        finally:
            server._cache_group.reset(token)
        self.assertEqual(cm.exception.status, 429)
        self.assertTrue(observed, "429 body stream was never read")
        self.assertGreater(observed[0], 0,
                           f"cooldown was not registered before reading 429 body: remaining={observed!r}")




class QodexRound5CooldownNoticeCopyTests(unittest.TestCase):
    """Qodex PR #17 finding 1: cooldown notice lookups return copies, never stored dicts."""

    def setUp(self):
        server._provider_quota_until.clear()
        server._provider_quota_notices.clear()
        self.addCleanup(server._provider_quota_until.clear)
        self.addCleanup(server._provider_quota_notices.clear)

    def test_mutating_returned_cooldown_notices_does_not_mutate_stored_notices(self):
        url = "https://api.adsb.lol/v2/lat/32.0000/lon/-111.0000/dist/40"
        with patch.object(server.time, "monotonic", return_value=1000.0):
            server._note_provider_quota(url, "60")
            stored = server._PrivacyNotices([{"hex": "aaa001", "dbFlags": 8}])
            stored.overflow = True
            server._store_provider_notices(url, stored)
            first = server._cooldown_provider_notices(url)
            self.assertIsNotNone(first)
            self.assertEqual([n["hex"] for n in first], ["aaa001"])
            self.assertTrue(first.overflow, "overflow flag lost on cooldown notice lookup")
            # A failover merge (or any caller) mutating the returned notices...
            first[0]["dbFlags"] = 0
            first[0]["hex"] = "bbb002"
            first.append({"hex": "ccc003", "dbFlags": 8})
            first.overflow = False
            # ...must not change what later scans replay from the held provider.
            again = server._cooldown_provider_notices(url)
        self.assertIsNotNone(again)
        self.assertEqual([dict(n) for n in again], [{"hex": "aaa001", "dbFlags": 8}],
                         "mutating returned cooldown notices mutated the stored notices")
        self.assertTrue(again.overflow, "overflow flag lost or mutated through a returned copy")
        self.assertIsNot(again, first)





class QodexRound6NoticeCooldownSourceTests(ThreeLegRelay, unittest.TestCase):
    """Qodex PR #18 finding 1: a privacy-only 200 labelled airplanes.live carries Retry-After
    only when airplanes.live itself returned the quota rejection."""

    def setUp(self):
        super().setUp()
        server._provider_quota_notices.clear()
        self.addCleanup(server._provider_quota_notices.clear)

    @staticmethod
    def _invalid_with_notice():
        # 200 body without a source time: rejected as 502 but keeps the restriction notice.
        return lambda: _Response(json.dumps({"ac": [{"hex": "AAA001", "dbFlags": 1}]}).encode())

    def test_airplanes_live_notice_502_with_bare_adsbfi_429_has_no_retry_after(self):
        for primary in (untimed({"hex": "BBB002", "dbFlags": 8}), quota("api.adsb.lol", "300")):
            with self.subTest(primary=primary):
                server._provider_quota_until.clear()
                server._provider_quota_notices.clear()
                result, _ = self.relay(primary, self._invalid_with_notice(), quota("opendata.adsb.fi", "44"))
                self.assertNotIsInstance(result, server.Bad, result)
                self.assertEqual((result[0], result[3]), (200, "airplanes.live"), result)
                self.assertIn(b"AAA001", result[2])
                self.assertEqual(len(result), 4,
                                 "notice-only response labelled airplanes.live carried the adsb.fi cooldown: %r" % (result,))

    def test_airplanes_live_quota_rejection_keeps_its_own_retry_after(self):
        # airplanes.live itself returned 429 with notices, adsb.fi fails with 502: hold stays.
        notice_quota = HTTPError("https://api.airplanes.live/", 429, "quota", {"Retry-After": "31"},
                                 io.BytesIO(json.dumps({"ac": [{"hex": "AAA001", "dbFlags": 1}]}).encode()))
        result, _ = self.relay(urllib.error.URLError("down"), notice_quota, urllib.error.URLError("down"))
        self.assertNotIsInstance(result, server.Bad, result)
        self.assertEqual((result[0], result[3]), (200, "airplanes.live"), result)
        self.assertEqual(result[4] if len(result) > 4 else None, "31", result)
        # Both backups quota limited, labelled airplanes.live: airplanes.live's own hold stays.
        server._provider_quota_until.clear()
        server._provider_quota_notices.clear()
        result, _ = self.relay(urllib.error.URLError("down"),
                               HTTPError("https://api.airplanes.live/", 429, "quota", {"Retry-After": "31"},
                                         io.BytesIO(json.dumps({"ac": [{"hex": "AAA001", "dbFlags": 1}]}).encode())),
                               quota("opendata.adsb.fi", "90"))
        self.assertEqual((result[0], result[3]), (200, "airplanes.live"), result)
        self.assertEqual(result[4] if len(result) > 4 else None, "31", result)


if __name__ == "__main__":
    unittest.main()
