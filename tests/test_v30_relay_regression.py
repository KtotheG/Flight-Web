"""v30 relay regressions: restrictions from either failed leg reach Replay, quota holds survive, 512 cap fails closed."""
import json
from unittest import TestCase
from unittest.mock import patch
from urllib.error import HTTPError

import server
from test_v29_relay_regression import _Response, STAMP, query


def untimed(*rows):
    return lambda: _Response(json.dumps({"ac": list(rows)}).encode())


def ids(result):
    return sorted(row["hex"].upper() for row in json.loads(result[2])["ac"])


class V30RelayTests(TestCase):
    def setUp(self):
        # v35 review: provider quota cooldowns are process-wide; isolate each test.
        server._provider_quota_until.clear()
        self.addCleanup(server._provider_quota_until.clear)
        clock = patch.object(server.time, "time", return_value=STAMP + 1)
        clock.start()
        self.addCleanup(clock.stop)

    def relay(self, dist, primary, backup):
        def provider(req, timeout):
            item = primary if req.host == "api.adsb.lol" else backup
            if isinstance(item, BaseException):
                raise item
            return item() if callable(item) else item
        with patch.object(server, "_open_upstream", side_effect=provider):
            try:
                return query(dist)
            except server.Bad as e:
                return e

    def test_primary_204_backup_untimed_restriction_is_delivered(self):
        for dist, primary in ((201, lambda: _Response(b"", 204)),
                              (202, HTTPError("https://api.adsb.lol/", 204, "no content", {}, None)),
                              (203, HTTPError("https://api.adsb.lol/", 503, "down", {}, None))):
            with self.subTest(dist=dist):
                result = self.relay(dist, primary, untimed({"hex": "AAA001", "dbFlags": 8}))
                self.assertNotIsInstance(result, server.Bad)
                self.assertEqual((result[0], result[3]), (200, "airplanes.live"))
                doc = json.loads(result[2])
                self.assertNotIn("now", doc, "no source time is invented")
                self.assertEqual(doc["ac"], [{"hex": "AAA001", "dbFlags": 8}])

    def test_backup_untimed_restriction_drops_positions_and_plain_rows(self):
        result = self.relay(204, lambda: _Response(b"", 204), untimed(
            {"hex": "AAA001", "dbFlags": 8, "lat": 1.0, "lon": 2.0, "seen_pos": 0},
            {"hex": "bbb002", "flight": "ITY110", "lat": 3.0, "lon": 4.0}))
        doc = json.loads(result[2])
        self.assertEqual(doc["ac"], [{"hex": "AAA001", "dbFlags": 8}])

    def test_both_failed_legs_contribute_disjoint_restrictions(self):
        result = self.relay(205, untimed({"hex": "AAA001", "dbFlags": 8}), untimed({"hex": "CCC003", "flight": "LADD"}))
        self.assertNotIsInstance(result, server.Bad)
        self.assertEqual(ids(result), ["AAA001", "CCC003"])
        result = self.relay(206, untimed({"hex": "CCC003", "flight": "LADD"}), untimed({"hex": "AAA001", "dbFlags": 8}))
        self.assertEqual(ids(result), ["AAA001", "CCC003"])

    def test_duplicate_restriction_across_legs_is_listed_once(self):
        result = self.relay(207, untimed({"hex": "AAA001", "dbFlags": 8}), untimed({"hex": "aaa001", "dbFlags": 8}))
        self.assertEqual(len(json.loads(result[2])["ac"]), 1)
        # v31: padded/long PRIVATE labels keep a bounded restriction signal, in both provider orders.
        padded = "PRIVATE" + " " * 26
        longer = "  PRIVATE" + " " * 40
        for dist, first, second in ((208, untimed({"hex": "AAA001", "flight": padded}, {"hex": "AAA001", "dbFlags": 8}), lambda: _Response(b"", 204)),
                                    (209, lambda: _Response(b"", 204), untimed({"hex": "AAA001", "flight": longer}, {"hex": "aaa001", "dbFlags": 8}))):
            with self.subTest(dist=dist):
                result = self.relay(dist, first, second)
                rows = json.loads(result[2])["ac"]
                self.assertEqual(len(rows), 1, rows)
                self.assertEqual(rows[0].get("flight"), "PRIVATE", rows)
                self.assertLessEqual(len(rows[0]["flight"]), 32)
                self.assertNotIn("lat", rows[0])

    def test_backup_quota_keeps_primary_restriction_and_retry_after(self):
        # v35 Qodex PR #19: primary-only notices (502) labelled adsb.lol omit bare
        # airplanes.live 429 Retry-After (held per-provider in relay cooldown).
        quota = HTTPError("https://api.airplanes.live/", 429, "quota", {"Retry-After": "31"}, None)
        result = self.relay(208, untimed({"hex": "AAA001", "dbFlags": 8}), quota)
        self.assertNotIsInstance(result, server.Bad)
        self.assertEqual((result[0], result[3]), (200, "adsb.lol"))
        self.assertEqual(ids(result), ["AAA001"])
        self.assertEqual(len(result), 4, result)
        self.assertGreater(server._provider_quota_remaining("https://api.airplanes.live/v2/point/0/0/1"), 0)

    def test_backup_quota_without_notices_is_still_429(self):
        quota = HTTPError("https://api.airplanes.live/", 429, "quota", {"Retry-After": "31"}, None)
        result = self.relay(209, lambda: _Response(b"", 204), quota)
        self.assertIsInstance(result, server.Bad)
        self.assertEqual(result.status, 429)

    def test_both_unavailable_without_notices_is_502(self):
        result = self.relay(210, lambda: _Response(b"", 204), lambda: _Response(b"", 204))
        self.assertIsInstance(result, server.Bad)
        self.assertEqual(result.status, 502)

    def test_restriction_513_is_not_silently_dropped(self):
        rows = [{"hex": "%06x" % (0x100000 + i), "dbFlags": 8} for i in range(513)]
        notices = server._privacy_notices(json.dumps({"ac": rows}).encode())
        self.assertEqual(len(notices), 512)
        self.assertTrue(notices.overflow)
        result = self.relay(211, untimed(*rows), lambda: _Response(b'{"ac":[],"now":%d}' % STAMP))
        doc = json.loads(result[2])
        self.assertIs(doc.get("privacyReset"), True, "overflow must fail closed")
        result = self.relay(212, lambda: _Response(b"", 204), untimed(*rows))
        self.assertIs(json.loads(result[2]).get("privacyReset"), True)
        small = self.relay(213, untimed(*rows[:512]), lambda: _Response(b'{"ac":[],"now":%d}' % STAMP))
        self.assertNotIn("privacyReset", json.loads(small[2]))
        self.assertEqual(len(json.loads(small[2])["ac"]), 512)

    def test_merged_disjoint_overflow_fails_closed(self):
        a = [{"hex": "%06x" % (0x100000 + i), "dbFlags": 8} for i in range(300)]
        b = [{"hex": "%06x" % (0x200000 + i), "dbFlags": 8} for i in range(300)]
        result = self.relay(214, untimed(*a), untimed(*b))
        self.assertIs(json.loads(result[2]).get("privacyReset"), True)

    def test_handler_sends_retry_after_on_revocation_delivery(self):
        import inspect
        src = inspect.getsource(server.Handler)
        self.assertIn("retry_after = result[4] if len(result) > 4 else None", src)
