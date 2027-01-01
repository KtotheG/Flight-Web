"""v35 Qodex round-7 class-level matrix tests for api_adsb notice & Retry-After invariants.

Covers:
1. Full 125-combination 3-leg matrix (5 primary x 5 secondary x 5 tertiary states:
   ok, 429_bare, 429_notice, 502_bare, 502_notice).
2. Held-provider cooldown notice persistence across primary/secondary/tertiary recovery,
   multi-provider held notices + overflow, non-mutation, and expiry.
"""
import io
import json
import unittest
import urllib.error
from unittest.mock import patch
from urllib.error import HTTPError

import server
from test_v29_relay_regression import _Response, STAMP
from test_v31_hold_regression import ThreeLegRelay, quota, untimed


def _quota_body(host, retry, body):
    return HTTPError("https://%s/" % host, 429, "quota", {"Retry-After": retry}, io.BytesIO(body))


class Round7AdsbNoticeMatrixTests(ThreeLegRelay, unittest.TestCase):
    HOSTS = {
        "adsb.lol": "api.adsb.lol",
        "airplanes.live": "api.airplanes.live",
        "adsb.fi": "opendata.adsb.fi",
    }
    RETRIES = {
        "adsb.lol": "300",
        "airplanes.live": "120",
        "adsb.fi": "44",
    }
    NOTICE_HEX = {
        "adsb.lol": "aaa001",
        "airplanes.live": "bbb002",
        "adsb.fi": "ccc003",
    }

    def setUp(self):
        super().setUp()
        server._provider_quota_until.clear()
        server._provider_quota_notices.clear()
        self.addCleanup(server._provider_quota_until.clear)
        self.addCleanup(server._provider_quota_notices.clear)

    def relay(self, primary, secondary, tertiary):
        with server._cache_lock:
            server._cache["aircraft"].clear()
            server._cache_bytes["aircraft"] = 0
        calls = []
        legs = {"api.adsb.lol": primary, "api.airplanes.live": secondary, "opendata.adsb.fi": tertiary}

        def provider(req, timeout):
            calls.append(req.host)
            item = legs[req.host]
            if isinstance(item, BaseException):
                raise item
            return item() if callable(item) else item

        with patch.object(server, "_open_upstream", side_effect=provider):
            try:
                from test_v29_relay_regression import query
                return query(40), calls
            except server.Bad as e:
                return e, calls

    def _make_leg(self, provider, kind):
        host = self.HOSTS[provider]
        retry = self.RETRIES[provider]
        nhex = self.NOTICE_HEX[provider]
        if kind == "ok":
            if provider == "adsb.fi":
                return lambda: _Response(json.dumps({
                    "aircraft": [{"hex": "ddd004", "lat": 32.0, "lon": -111.0, "seen_pos": 0}],
                    "now": STAMP,
                }).encode())
            return lambda: _Response(json.dumps({
                "ac": [{"hex": "ddd004", "lat": 32.0, "lon": -111.0, "seen_pos": 0}],
                "now": STAMP * 1000,
            }).encode())
        if kind == "429_bare":
            return quota(host, retry)
        if kind == "429_notice":
            body = json.dumps({"ac": [{"hex": nhex, "dbFlags": 8}]}).encode()
            return _quota_body(host, retry, body)
        if kind == "502_bare":
            return urllib.error.URLError("down")
        if kind == "502_notice":
            return untimed({"hex": nhex, "dbFlags": 8})
        raise ValueError(kind)

    def test_full_125_combination_three_leg_matrix(self):
        states = ("ok", "429_bare", "429_notice", "502_bare", "502_notice")
        providers = ("adsb.lol", "airplanes.live", "adsb.fi")
        combos_tested = 0

        for s1 in states:
            for s2 in states:
                for s3 in states:
                    combos_tested += 1
                    kinds = {"adsb.lol": s1, "airplanes.live": s2, "adsb.fi": s3}
                    with self.subTest(primary=s1, secondary=s2, tertiary=s3):
                        server._provider_quota_until.clear()
                        server._provider_quota_notices.clear()
                        result, _ = self.relay(
                            self._make_leg("adsb.lol", s1),
                            self._make_leg("airplanes.live", s2),
                            self._make_leg("adsb.fi", s3),
                        )

                        executed = []
                        winner = None
                        for p in providers:
                            executed.append(p)
                            if kinds[p] == "ok":
                                winner = p
                                break

                        expected_notice_providers = [
                            p for p in executed if kinds[p] in ("429_notice", "502_notice")
                        ]
                        expected_notice_hexes = {self.NOTICE_HEX[p] for p in expected_notice_providers}

                        if winner is not None:
                            self.assertNotIsInstance(result, server.Bad, result)
                            self.assertEqual((result[0], result[3]), (200, winner), result)
                            self.assertEqual(len(result), 4,
                                             f"successful {winner} scan leaked Retry-After: {result!r}")
                            rows = json.loads(result[2])["ac"]
                            got_hexes = {r["hex"].lower() for r in rows if (r.get("dbFlags", 0) & 13)}
                            self.assertTrue(expected_notice_hexes.issubset(got_hexes),
                                            f"missing notices {expected_notice_hexes - got_hexes} in {rows!r}")
                        elif expected_notice_providers:
                            self.assertNotIsInstance(result, server.Bad, result)
                            self.assertEqual(result[0], 200, result)
                            source = result[3]
                            self.assertIn(source, expected_notice_providers,
                                          f"source {source!r} did not supply notices ({expected_notice_providers})")
                            rows = json.loads(result[2])["ac"]
                            got_hexes = {r["hex"].lower() for r in rows if (r.get("dbFlags", 0) & 13)}
                            self.assertEqual(got_hexes, expected_notice_hexes, rows)
                            got_retry = result[4] if len(result) > 4 else None
                            # v35 round 9: omit Retry-After when an executed provider failed
                            # without a quota hold (502) and can be retried by ordinary polling.
                            if any(kinds[p].startswith("502") for p in executed):
                                self.assertIsNone(
                                    got_retry,
                                    f"notice-only response delayed polling while an unheld provider can be retried: {result!r}")
                            elif kinds[source] == "429_notice":
                                self.assertEqual(got_retry, self.RETRIES[source],
                                                 f"source {source} wrong Retry-After: {result!r}")
                            else:
                                self.assertIsNone(got_retry,
                                                  f"non-429 source {source} leaked Retry-After: {result!r}")
                        else:
                            self.assertIsInstance(result, server.Bad, result)
                            quota_retries = [int(self.RETRIES[p]) for p in executed if kinds[p] == "429_bare"]
                            if quota_retries:
                                self.assertEqual(result.status, 429, result)
                                self.assertEqual(result.retry_after, str(max(quota_retries)), result)
                            else:
                                self.assertEqual(result.status, 502, result)

        self.assertEqual(combos_tested, 125)

    def test_held_backup_notices_merged_after_primary_recovery(self):
        # Qodex PR #19 finding 1: backup held with restriction notice must be merged
        # even when primary recovers and serves the scan directly.
        for held_provider, held_url, nhex in (
            ("airplanes.live", "https://api.airplanes.live/v2/point/32.0/-111.0/40", "bbb002"),
            ("adsb.fi", "https://opendata.adsb.fi/api/v2/lat/32.0/lon/-111.0/dist/40", "ccc003"),
        ):
            with self.subTest(held_provider=held_provider):
                server._provider_quota_until.clear()
                server._provider_quota_notices.clear()
                server._note_provider_quota(held_url, "120")
                server._store_provider_notices(held_url, server._PrivacyNotices([{"hex": nhex, "dbFlags": 8}]))
                ok_primary = lambda: _Response(json.dumps({
                    "ac": [{"hex": nhex, "lat": 32.0, "lon": -111.0, "seen_pos": 0}],
                    "now": STAMP * 1000,
                }).encode())
                result, calls = self.relay(ok_primary, self._make_leg("airplanes.live", "ok"),
                                           self._make_leg("adsb.fi", "ok"))
                self.assertEqual(calls, ["api.adsb.lol"])
                self.assertEqual((result[0], result[3]), (200, "adsb.lol"))
                self.assertEqual(len(result), 4, result)
                rows = json.loads(result[2])["ac"]
                restricted = [r for r in rows if r["hex"].lower() == nhex and (r.get("dbFlags", 0) & 13)]
                self.assertTrue(restricted, f"held {held_provider} notice omitted after primary recovery: {rows!r}")

    def test_multiple_held_backups_and_overflow_merged_without_mutating_store(self):
        u2 = "https://api.airplanes.live/v2/point/32.0/-111.0/40"
        u3 = "https://opendata.adsb.fi/api/v2/lat/32.0/lon/-111.0/dist/40"
        server._note_provider_quota(u2, "120")
        n2 = server._PrivacyNotices([{"hex": "bbb002", "dbFlags": 8}])
        n2.overflow = True
        server._store_provider_notices(u2, n2)
        server._note_provider_quota(u3, "90")
        server._store_provider_notices(u3, server._PrivacyNotices([{"hex": "ccc003", "dbFlags": 1}]))

        result, calls = self.relay(self._make_leg("adsb.lol", "ok"),
                                   self._make_leg("airplanes.live", "ok"),
                                   self._make_leg("adsb.fi", "ok"))
        self.assertEqual(calls, ["api.adsb.lol"])
        self.assertEqual((result[0], result[3]), (200, "adsb.lol"))
        self.assertEqual(len(result), 4)
        doc = json.loads(result[2])
        self.assertTrue(doc.get("privacyReset"), doc)
        hexes = {r["hex"].lower() for r in doc["ac"] if (r.get("dbFlags", 0) & 13)}
        self.assertEqual(hexes, {"bbb002", "ccc003"})
        stored_u2 = server._cooldown_provider_notices(u2)
        self.assertEqual([dict(n) for n in stored_u2], [{"hex": "bbb002", "dbFlags": 8}])
        self.assertTrue(stored_u2.overflow)

    def test_held_tertiary_notice_merged_on_secondary_success(self):
        u3 = "https://opendata.adsb.fi/api/v2/lat/32.0/lon/-111.0/dist/40"
        server._note_provider_quota(u3, "90")
        server._store_provider_notices(u3, server._PrivacyNotices([{"hex": "ccc003", "dbFlags": 8}]))
        result, calls = self.relay(self._make_leg("adsb.lol", "502_bare"),
                                   self._make_leg("airplanes.live", "ok"),
                                   self._make_leg("adsb.fi", "ok"))
        self.assertEqual(calls, ["api.adsb.lol", "api.airplanes.live"])
        self.assertEqual((result[0], result[3]), (200, "airplanes.live"))
        self.assertEqual(len(result), 4)
        rows = json.loads(result[2])["ac"]
        self.assertTrue(any(r["hex"].lower() == "ccc003" and (r.get("dbFlags", 0) & 13) for r in rows), rows)

    def test_expired_held_backup_notice_is_pruned_and_not_merged(self):
        u2 = "https://api.airplanes.live/v2/point/32.0/-111.0/40"
        with patch.object(server.time, "monotonic", return_value=1000.0):
            server._note_provider_quota(u2, "10")
            server._store_provider_notices(u2, server._PrivacyNotices([{"hex": "bbb002", "dbFlags": 8}]))
        with patch.object(server.time, "monotonic", return_value=1020.0):
            result, _ = self.relay(self._make_leg("adsb.lol", "ok"),
                                   self._make_leg("airplanes.live", "ok"),
                                   self._make_leg("adsb.fi", "ok"))
        rows = json.loads(result[2])["ac"]
        self.assertFalse(any(r["hex"].lower() == "bbb002" for r in rows), rows)
        self.assertNotIn("api.airplanes.live", server._provider_quota_notices)


if __name__ == "__main__":
    unittest.main()
