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
    @staticmethod
    def _clear_aircraft_cache():
        with server._cache_lock:
            server._cache["aircraft"].clear()
            server._cache_bytes["aircraft"] = 0

    def setUp(self):
        super().setUp()
        self._clear_aircraft_cache()
        server._provider_quota_until.clear()
        server._provider_quota_notices.clear()
        self.addCleanup(self._clear_aircraft_cache)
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
        # v35 round 9 (Qodex PR #21): airplanes.live returned 429 with notices, but the primary
        # and adsb.fi failed with 502 and can be retried, so no browser-wide Retry-After.
        notice_quota = HTTPError("https://api.airplanes.live/", 429, "quota", {"Retry-After": "31"},
                                 io.BytesIO(json.dumps({"ac": [{"hex": "AAA001", "dbFlags": 1}]}).encode()))
        result, _ = self.relay(urllib.error.URLError("down"), notice_quota, urllib.error.URLError("down"))
        self.assertNotIsInstance(result, server.Bad, result)
        self.assertEqual((result[0], result[3]), (200, "airplanes.live"), result)
        self.assertIn(b"AAA001", result[2])
        self.assertEqual(len(result), 4,
                         "notice-only response carried a Retry-After while 502 providers can be retried: %r" % (result,))
        # Primary 502 can be retried even though both backups are quota limited: no Retry-After.
        server._provider_quota_until.clear()
        server._provider_quota_notices.clear()
        result, _ = self.relay(urllib.error.URLError("down"),
                               HTTPError("https://api.airplanes.live/", 429, "quota", {"Retry-After": "31"},
                                         io.BytesIO(json.dumps({"ac": [{"hex": "AAA001", "dbFlags": 1}]}).encode())),
                               quota("opendata.adsb.fi", "90"))
        self.assertEqual((result[0], result[3]), (200, "airplanes.live"), result)
        self.assertEqual(len(result), 4,
                         "notice-only response carried a Retry-After while the primary 502 can be retried: %r" % (result,))
        # Every relay provider quota limited: airplanes.live's own hold stays on the response.
        server._provider_quota_until.clear()
        server._provider_quota_notices.clear()
        result, _ = self.relay(quota("api.adsb.lol", "300"),
                               HTTPError("https://api.airplanes.live/", 429, "quota", {"Retry-After": "31"},
                                         io.BytesIO(json.dumps({"ac": [{"hex": "AAA001", "dbFlags": 1}]}).encode())),
                               quota("opendata.adsb.fi", "90"))
        self.assertEqual((result[0], result[3]), (200, "airplanes.live"), result)
        self.assertEqual(result[4] if len(result) > 4 else None, "31", result)



class QodexRound8SurgicalTests(ThreeLegRelay, unittest.TestCase):
    """Qodex PR #20 surgical fixes 1, 2, and 3."""

    @staticmethod
    def _clear_aircraft_cache():
        with server._cache_lock:
            server._cache["aircraft"].clear()
            server._cache_bytes["aircraft"] = 0

    def setUp(self):
        super().setUp()
        self._clear_aircraft_cache()
        server._provider_quota_until.clear()
        server._provider_quota_notices.clear()
        self.addCleanup(self._clear_aircraft_cache)
        self.addCleanup(server._provider_quota_until.clear)
        self.addCleanup(server._provider_quota_notices.clear)

    def test_privacy_notices_strip_ordinary_flight_and_type_across_viewports(self):
        body = json.dumps({
            "ac": [
                {"hex": "abc123", "dbFlags": 8, "flight": "N999SECRET", "type": "G650"},
                {"hex": "def456", "dbFlags": 2, "flight": "LADD_123", "type": "B738"},
                {"hex": "fed789", "dbFlags": 0, "flight": "N888PLAIN", "type": "masked"},
            ]
        }).encode()
        notices = server._privacy_notices(body)
        by_hex = {n["hex"]: n for n in notices}
        self.assertEqual(by_hex["abc123"], {"hex": "abc123", "dbFlags": 8})
        self.assertNotIn("flight", by_hex["abc123"])
        self.assertNotIn("type", by_hex["abc123"])
        self.assertEqual(by_hex["def456"], {"hex": "def456", "flight": "PRIVATE"})
        self.assertNotIn("dbFlags", by_hex["def456"])
        self.assertNotIn("type", by_hex["def456"])
        self.assertEqual(by_hex["fed789"], {"hex": "fed789", "type": "masked"})
        self.assertNotIn("flight", by_hex["fed789"])

        # Combine must also strip any ordinary flight/type or non-restriction bits.
        merged = {"hex": "abc123", "dbFlags": 10, "flight": "N999SECRET", "type": "G650"}
        server._combine_privacy_notice(merged, {"hex": "abc123", "dbFlags": 1, "flight": "N111OTHER", "type": "C172"})
        self.assertEqual(merged, {"hex": "abc123", "dbFlags": 9})

        # End-to-end: 429 body in viewport A must never leak N999SECRET or G650 into viewport B.
        primary_429 = quota_with_body(
            "api.adsb.lol", "60",
            json.dumps({"ac": [{"hex": "abc123", "dbFlags": 8, "flight": "N999SECRET", "type": "G650"}]}).encode()
        )
        def fake_open(req, timeout=None):
            host = server._provider_key(req.full_url)
            if host == "api.adsb.lol":
                raise primary_429
            return _Response(json.dumps({"ac": [], "now": STAMP * 1000}).encode())

        with patch.object(server, "_open_upstream", side_effect=fake_open), \
                patch.object(server.time, "time", return_value=STAMP):
            r1 = server.api_adsb({"lat": ["32.0"], "lon": ["-111.0"], "dist": ["40"]})
            r2 = server.api_adsb({"lat": ["40.0"], "lon": ["-74.0"], "dist": ["40"]})
        for resp in (r1, r2):
            self.assertEqual(resp[0], 200)
            self.assertNotIn(b"N999SECRET", resp[2])
            self.assertNotIn(b"G650", resp[2])
            self.assertIn(b"abc123", resp[2])

    def test_impossible_retry_after_http_date_normalized_to_60(self):
        bad_date = "Mon, 32 Jan 2026 00:00:00 GMT"
        self.assertIsNone(server._retry_after_seconds(bad_date))
        err = HTTPError("https://api.adsb.lol/", 429, "quota", {"Retry-After": bad_date}, io.BytesIO(b""))
        with patch.object(server, "_open_upstream", side_effect=err):
            with self.assertRaises(server.Bad) as cm:
                server.fetch("https://api.adsb.lol/v2/lat/32.0000/lon/-111.0000/dist/40", ttl=0, honor_quota=True)
        self.assertEqual(cm.exception.status, 429)
        self.assertEqual(cm.exception.retry_after, "60")

    def test_primary_local_capacity_429_still_delivers_active_stored_notices(self):
        url = "https://api.airplanes.live/v2/point/32.0000/-111.0000/40"
        server._note_provider_quota(url, "60")
        server._store_provider_notices(url, server._PrivacyNotices([{"hex": "abc123", "dbFlags": 8}]))
        cap_err = server.Bad("too many requests", 429, "inflight cap", "1")
        with patch.object(server, "fetch", side_effect=cap_err):
            result = server.api_adsb({"lat": ["32.0"], "lon": ["-111.0"], "dist": ["40"]})
        self.assertEqual(result[0], 200)
        self.assertIn(b"abc123", result[2])
        self.assertEqual(len(result), 4, f"local-capacity 429 must not attach Retry-After: {result!r}")

        # Without active stored notices, local-capacity 429 still raises directly.
        server._provider_quota_until.clear()
        server._provider_quota_notices.clear()
        with patch.object(server, "fetch", side_effect=cap_err):
            with self.assertRaises(server.Bad) as cm:
                server.api_adsb({"lat": ["32.0"], "lon": ["-111.0"], "dist": ["40"]})
        self.assertEqual((cm.exception.status, cm.exception.detail), (429, "inflight cap"))



class QodexRound9SurgicalTests(ThreeLegRelay, unittest.TestCase):
    """Round-9 fixes 1, 2 and 4 (Qodex PR #21 + full-diff audit HTTP 500)."""

    URL = "https://api.adsb.lol/v2/lat/32.0000/lon/-111.0000/dist/40"

    @staticmethod
    def _notice_quota(host, retry, body, content_length=None):
        headers = {"Retry-After": retry}
        if content_length is not None:
            headers["Content-Length"] = str(content_length)
        return HTTPError("https://%s/" % host, 429, "quota", headers, io.BytesIO(body))

    def setUp(self):
        super().setUp()
        with server._cache_lock:
            server._cache["aircraft"].clear()
            server._cache_bytes["aircraft"] = 0
        server._provider_quota_until.clear()
        server._provider_quota_notices.clear()
        self.addCleanup(server._provider_quota_until.clear)
        self.addCleanup(server._provider_quota_notices.clear)

    def _fetch_quota(self, err):
        token = server._cache_group.set("aircraft")
        try:
            with patch.object(server, "_open_upstream", side_effect=err):
                with self.assertRaises(server.Bad) as cm:
                    server.fetch(self.URL, ttl=0, honor_quota=True)
        finally:
            server._cache_group.reset(token)
        return cm.exception

    def test_bad_initializes_privacy_notices(self):
        self.assertIsNone(server.Bad("too many requests", 429, "aircraft provider quota").privacy_notices)

    def test_quota_notice_extraction_failure_does_not_raise(self):
        body = json.dumps({"ac": [{"hex": "aaa001", "dbFlags": 8}]}).encode()
        with patch.object(server, "_privacy_notices", side_effect=RuntimeError("boom")):
            err = self._fetch_quota(self._notice_quota("api.adsb.lol", "30", body))
        self.assertEqual(err.status, 429)
        self.assertIsNone(getattr(err, "privacy_notices", None))
        self.assertGreater(server._provider_quota_remaining(self.URL), 0, "quota hold lost")

    def test_quota_notice_store_failure_does_not_raise(self):
        body = json.dumps({"ac": [{"hex": "aaa001", "dbFlags": 8}]}).encode()
        with patch.object(server, "_store_provider_notices", side_effect=RuntimeError("boom")):
            err = self._fetch_quota(self._notice_quota("api.adsb.lol", "30", body))
        self.assertEqual(err.status, 429)

    def test_truncated_quota_body_is_ignored_but_hold_kept(self):
        body = json.dumps({"ac": [{"hex": "aaa001", "dbFlags": 8}]}).encode()
        err = self._fetch_quota(self._notice_quota("api.adsb.lol", "30", body, len(body) + 40))
        self.assertEqual(err.status, 429)
        self.assertFalse(getattr(err, "privacy_notices", None),
                         "notices accepted from a quota body shorter than Content-Length")
        self.assertIsNone(server._cooldown_provider_notices(self.URL))
        self.assertGreater(server._provider_quota_remaining(self.URL), 0, "quota hold lost")

    def test_complete_quota_body_with_content_length_keeps_notices(self):
        body = json.dumps({"ac": [{"hex": "aaa001", "dbFlags": 8}]}).encode()
        err = self._fetch_quota(self._notice_quota("api.adsb.lol", "30", body, len(body)))
        self.assertEqual(err.status, 429)
        self.assertTrue(getattr(err, "privacy_notices", None), "complete quota body notices lost")
        stored = server._cooldown_provider_notices(self.URL)
        self.assertTrue(stored and any(n["hex"].lower() == "aaa001" for n in stored))

    def test_notice_only_primary_hold_not_sent_when_backups_502(self):
        body = json.dumps({"ac": [{"hex": "aaa001", "dbFlags": 8}]}).encode()
        result, _ = self.relay(self._notice_quota("api.adsb.lol", "300", body),
                               urllib.error.URLError("down"), urllib.error.URLError("down"))
        self.assertNotIsInstance(result, server.Bad, result)
        self.assertEqual(result[0], 200, result)
        self.assertIn(b"aaa001", result[2])
        self.assertEqual(len(result), 4,
                         "notice-only response turned the primary hold into a browser Retry-After: %r" % (result,))
        self.assertGreater(server._provider_quota_remaining(self.URL), 0, "relay lost the primary hold")

    def test_notice_only_keeps_retry_after_when_every_provider_quota_held(self):
        body = json.dumps({"ac": [{"hex": "aaa001", "dbFlags": 8}]}).encode()
        result, _ = self.relay(self._notice_quota("api.adsb.lol", "300", body),
                               quota("api.airplanes.live", "120"), quota("opendata.adsb.fi", "44"))
        self.assertNotIsInstance(result, server.Bad, result)
        self.assertEqual((result[0], result[3]), (200, "adsb.lol"), result)
        self.assertEqual(result[4] if len(result) > 4 else None, "300", result)


if __name__ == "__main__":
    unittest.main()
