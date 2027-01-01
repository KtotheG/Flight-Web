"""v31 HOLD regressions (Codex comment 7894898848 + audit lows).

1. compacted restricted notices keep a restriction marker in both leg orders
2. quota holds survive whichever fallback fails (three distinct provider stubs)
6. Blue Marble fallback above zoom 8 is cropped to the requested child quadrant
7. /api/route rejects registrations / non-commercial callsigns directly
"""
import base64
import io
import json
import threading
import unittest
import urllib.error
import urllib.request
from unittest.mock import patch
from urllib.error import HTTPError

import server

real_monotonic = server.time.monotonic
from test_v29_relay_regression import _Response, STAMP, query

LONG_TYPE = "masked_" + "x" * 30


def untimed(*rows):
    return lambda: _Response(json.dumps({"ac": list(rows)}).encode())


def empty_scan():
    return _Response(b'{"ac":[],"now":%d}' % STAMP)


class ThreeLegRelay:
    dist = 150

    def setUp(self):
        # v35 review: provider quota cooldowns are process-wide; isolate each test.
        server._provider_quota_until.clear()
        self.addCleanup(server._provider_quota_until.clear)
        clock = patch.object(server.time, "time", return_value=STAMP + 1)
        clock.start()
        self.addCleanup(clock.stop)

    def relay(self, primary, secondary, tertiary):
        ThreeLegRelay.dist += 1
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
                return query(ThreeLegRelay.dist), calls
            except server.Bad as e:
                return e, calls


def quota(host, retry):
    return HTTPError("https://%s/" % host, 429, "quota", {"Retry-After": retry}, None)


class NoticeMarkerTests(ThreeLegRelay, unittest.TestCase):
    def check(self, result):
        self.assertNotIsInstance(result, server.Bad)
        rows = json.loads(result[2])["ac"]
        self.assertEqual(len(rows), 1, rows)
        row = rows[0]
        self.assertEqual(row["hex"].upper(), "AAA001")
        restricted = row["hex"].startswith("~") or (row.get("dbFlags", 0) & 13) or \
            "masked" in str(row.get("type", "")) or row.get("flight") == "PRIVATE"
        self.assertTrue(restricted, "compacted notice lost its restriction marker: %r" % row)

    def test_long_masked_type_then_dbflags_8(self):
        result, _ = self.relay(untimed({"hex": "AAA001", "type": LONG_TYPE, "dbFlags": 0}),
                               untimed({"hex": "aaa001", "dbFlags": 8}), empty_scan)
        self.check(result)

    def test_dbflags_8_then_long_masked_type(self):
        result, _ = self.relay(untimed({"hex": "AAA001", "dbFlags": 8}),
                               untimed({"hex": "aaa001", "type": LONG_TYPE, "dbFlags": 0}), empty_scan)
        self.check(result)

    def test_long_masked_type_alone_is_still_restricted(self):
        for legs in ((untimed({"hex": "AAA001", "type": LONG_TYPE, "dbFlags": 0}), lambda: _Response(b"", 204)),
                     (lambda: _Response(b"", 204), untimed({"hex": "AAA001", "type": LONG_TYPE, "dbFlags": 0}))):
            with self.subTest(legs=legs):
                result, _ = self.relay(legs[0], legs[1], empty_scan)
                self.check(result)

    def test_long_masked_type_duplicate_within_one_leg_both_orders(self):
        a = {"hex": "AAA001", "type": LONG_TYPE, "dbFlags": 0}
        b = {"hex": "aaa001", "dbFlags": 8}
        for rows in ((a, b), (b, a)):
            with self.subTest(rows=rows):
                result, _ = self.relay(untimed(*rows), lambda: _Response(b"", 204), empty_scan)
                self.check(result)

    def test_secondary_and_tertiary_failures_merge_both_orders(self):
        a = untimed({"hex": "AAA001", "type": LONG_TYPE, "dbFlags": 0})
        b = untimed({"hex": "aaa001", "dbFlags": 8})
        for secondary, tertiary in ((a, b), (b, a)):
            with self.subTest():
                result, calls = self.relay(lambda: _Response(b"", 204), secondary, tertiary)
                self.assertEqual(len(calls), 3)
                self.check(result)


class QuotaTests(ThreeLegRelay, unittest.TestCase):
    def test_primary_204_secondary_502_tertiary_429_returns_429_with_retry_after(self):
        result, calls = self.relay(lambda: _Response(b"", 204), lambda: _Response(b"", 204),
                                   quota("opendata.adsb.fi", "44"))
        self.assertIsInstance(result, server.Bad)
        self.assertEqual((result.status, result.retry_after), (429, "44"))
        self.assertEqual(calls, ["api.adsb.lol", "api.airplanes.live", "opendata.adsb.fi"])

    def test_secondary_502_tertiary_429_with_notices_keeps_retry_after(self):
        # v35 Qodex PR #19: primary-only notices (502) must NOT carry bare adsb.fi 429 Retry-After.
        result, _ = self.relay(untimed({"hex": "AAA001", "dbFlags": 8}), lambda: _Response(b"", 204),
                               quota("opendata.adsb.fi", "44"))
        self.assertNotIsInstance(result, server.Bad)
        self.assertEqual((result[0], result[3]), (200, "adsb.lol"))
        self.assertEqual(len(result), 4, result)

    def test_secondary_429_tertiary_success_carries_quota_hold(self):
        # v35 round 7: airplanes.live 429 lives in relay per-provider cooldown; healthy adsb.fi
        # serves cleanly without attaching airplanes.live's Retry-After to an adsb.fi response.
        ok = lambda: _Response(b'{"aircraft":[{"hex":"abc777"}],"now":%d}' % STAMP)
        result, calls = self.relay(lambda: _Response(b"", 204), quota("api.airplanes.live", "31"), ok)
        self.assertNotIsInstance(result, server.Bad)
        self.assertEqual((result[0], result[3]), (200, "adsb.fi"))
        self.assertEqual(json.loads(result[2])["ac"], [{"hex": "abc777"}])
        self.assertEqual(len(result), 4, result)
        self.assertGreater(server._provider_quota_remaining("https://api.airplanes.live/v2/point/0/0/1"), 0)
        self.assertEqual(calls, ["api.adsb.lol", "api.airplanes.live", "opendata.adsb.fi"])

    def test_secondary_429_tertiary_502_still_429(self):
        result, _ = self.relay(lambda: _Response(b"", 204), quota("api.airplanes.live", "31"),
                               lambda: _Response(b"", 204))
        self.assertIsInstance(result, server.Bad)
        self.assertEqual((result.status, result.retry_after), (429, "31"))

    def test_v33_two_quota_backups_keep_the_longer_hold(self):
        # v33 follow-up: secondary 300 s then tertiary 10 s keeps 300 s, and the reverse order too.
        for second, third in (("300", "10"), ("10", "300")):
            with self.subTest(second=second, third=third):
                server._provider_quota_until.clear()
                server._provider_quota_notices.clear()
                result, calls = self.relay(lambda: _Response(b"", 204), quota("api.airplanes.live", second),
                                           quota("opendata.adsb.fi", third))
                self.assertIn('api.airplanes.live', calls)
                self.assertIn('opendata.adsb.fi', calls)
                self.assertIsInstance(result, server.Bad)
                self.assertEqual((result.status, result.retry_after), (429, "300"))
        # v35 Qodex PR #19: when only adsb.lol supplies notices (502) and backups return bare
        # 429s, the notice-only 200 is labelled adsb.lol and omits backup Retry-After.
        for second, third in (("300", "10"), ("10", "300")):
            with self.subTest(notices=True, second=second, third=third):
                server._provider_quota_until.clear()
                server._provider_quota_notices.clear()
                result, calls = self.relay(untimed({"hex": "AAA001", "dbFlags": 8}), quota("api.airplanes.live", second),
                                       quota("opendata.adsb.fi", third))
                self.assertIn('api.airplanes.live', calls)
                self.assertIn('opendata.adsb.fi', calls)
                self.assertNotIsInstance(result, server.Bad)
                self.assertEqual((result[0], result[3]), (200, "adsb.lol"))
                self.assertEqual(len(result), 4, result)

    def test_no_quota_success_has_no_retry_after(self):
        ok = lambda: _Response(b'{"aircraft":[{"hex":"abc777"}],"now":%d}' % STAMP)
        result, _ = self.relay(lambda: _Response(b"", 204), lambda: _Response(b"", 204), ok)
        self.assertEqual(len(result), 4)


class RouteValidationTests(unittest.TestCase):
    def call(self, callsign):
        with patch.object(server, "_open_upstream") as opened:
            try:
                result = server.api_route({"callsign": [callsign]})
            except server.Bad as e:
                result = e
        return result, opened

    def test_tail_numbers_and_non_commercial_callsigns_rejected(self):
        for cs in ("N123AB", "n123ab", "N1", "N999ZZ", "ABC", "12345", "AAL", "C12345", "GABCD"):
            with self.subTest(cs=cs):
                result, opened = self.call(cs)
                self.assertIsInstance(result, server.Bad, cs)
                self.assertEqual(result.status, 400, cs)
                opened.assert_not_called()

    def test_commercial_callsigns_allowed_including_pia(self):
        for cs in ("UAL2157", "SKW6327", "AAL2793", "PIA123"):
            with self.subTest(cs=cs):
                self.assertTrue(server._ROUTE_COMMERCIAL.fullmatch(cs), cs)
                self.assertFalse(server._route_label_restricted(cs), cs)


def _quadrant_parent():
    from PIL import Image
    img = Image.new("RGB", (256, 256))
    px = img.load()
    for x in range(256):
        for y in range(256):
            px[x, y] = (240 if x >= 128 else 10, 240 if y >= 128 else 10, 128)
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=95)
    return out.getvalue()


class BlueMarbleCropTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = server.make_server("127.0.0.1", 0)
        cls.base = "http://127.0.0.1:" + str(cls.httpd.server_address[1])
        cls.worker = threading.Thread(target=cls.httpd.serve_forever, daemon=True)
        cls.worker.start()

    @classmethod
    def tearDownClass(cls):
        cls.httpd.shutdown()
        cls.httpd.server_close()

    def get(self, path):
        from test_tiles_reports_geocode_audit import Reply
        parent = _quadrant_parent()

        def upstream(req, timeout):
            if "gibs.earthdata.nasa.gov" in req.full_url:
                return Reply(parent, "image/jpeg")
            raise urllib.error.URLError("simulated tier failure")
        with patch.object(server, "_open_upstream", side_effect=upstream):
            try:
                r = urllib.request.urlopen(self.base + path, timeout=5)
            except urllib.error.HTTPError as e:
                r = e
            with r:
                return r.status, r.read()

    def centre(self, data):
        from PIL import Image
        with Image.open(io.BytesIO(data)) as im:
            self.assertEqual(im.size, (256, 256))
            return im.convert("RGB").getpixel((128, 128))

    def test_zoom_9_crops_child_quadrant(self):
        # path is /tiles/eox/{z}/{y}/{x}.jpg ; parent pixel (x, y): right half red-high, bottom half green-high
        for y, x, want in ((0, 0, (10, 10)), (0, 1, (240, 10)), (1, 0, (10, 240)), (1, 1, (240, 240))):
            with self.subTest(y=y, x=x):
                status, data = self.get("/tiles/eox/9/%d/%d.jpg" % (y, x))
                self.assertEqual(status, 200)
                r, g, _ = self.centre(data)
                self.assertLess(abs(r - want[0]), 30, (r, g))
                self.assertLess(abs(g - want[1]), 30, (r, g))

    def test_zoom_8_parent_forwarded_unchanged(self):
        status, data = self.get("/tiles/eox/8/1/1.jpg")
        self.assertEqual((status, data), (200, _quadrant_parent()))

    def test_zoom_above_16_skips_blue_marble(self):
        status, _ = self.get("/tiles/eox/17/%d/%d.jpg" % (5, 5))
        self.assertEqual(status, 502)

class V35ReviewRegressionTests(ThreeLegRelay, unittest.TestCase):
    """v35 review (Graphify + Qodex on PR #12): provider quota cooldowns, local
    capacity rejections, and six-digit zoom-17 photo tile coordinates."""

    @staticmethod
    def ok():
        return _Response(json.dumps({"ac": [], "now": STAMP}).encode())

    @staticmethod
    def ok_fi():
        return _Response(json.dumps({"aircraft": [], "now": STAMP}).encode())

    def hosts(self, primary, secondary, tertiary):
        result, calls = self.relay(primary, secondary, tertiary)
        return result, calls

    def test_primary_quota_cooldown_skips_primary_on_later_scans(self):
        # Negative control: without the cooldown the second scan contacts adsb.lol again.
        result, calls = self.hosts(quota("api.adsb.lol", "300"), self.ok(), self.ok())
        self.assertNotIsInstance(result, server.Bad)
        self.assertEqual(result[3], "airplanes.live")
        self.assertIn("api.adsb.lol", calls)
        result, calls = self.hosts(self.ok(), self.ok(), self.ok())
        self.assertNotIsInstance(result, server.Bad)
        self.assertEqual(result[3], "airplanes.live")
        self.assertNotIn("api.adsb.lol", calls, calls)
        self.assertEqual(calls, ["api.airplanes.live"])

    def test_cooldown_expires_and_primary_is_retried(self):
        self.hosts(quota("api.adsb.lol", "30"), self.ok(), self.ok())
        with patch.object(server.time, "monotonic", side_effect=lambda: real_monotonic() + 31):
            result, calls = self.hosts(self.ok(), self.ok(), self.ok())
        self.assertEqual(result[3], "adsb.lol")
        self.assertEqual(calls, ["api.adsb.lol"])

    def test_tertiary_success_after_secondary_quota_then_secondary_skipped_while_held(self):
        result, calls = self.hosts(quota("api.adsb.lol", "300"), quota("api.airplanes.live", "120"), self.ok_fi())
        self.assertNotIsInstance(result, server.Bad)
        self.assertEqual(result[3], "adsb.fi")
        result, calls = self.hosts(self.ok(), self.ok(), self.ok_fi())
        self.assertEqual(result[3], "adsb.fi")
        self.assertEqual(calls, ["opendata.adsb.fi"], calls)

    def test_all_providers_held_returns_429_with_remaining_hold_without_contacting_them(self):
        self.hosts(quota("api.adsb.lol", "300"), quota("api.airplanes.live", "200"), quota("opendata.adsb.fi", "100"))
        result, calls = self.hosts(self.ok(), self.ok(), self.ok_fi())
        self.assertIsInstance(result, server.Bad)
        self.assertEqual(result.status, 429)
        self.assertEqual(calls, [])
        # The longest remaining provider hold is reported so the browser waits for it.
        self.assertTrue(290 <= int(result.retry_after) <= 300, result.retry_after)

    def test_held_primary_skipped_when_backups_fail_too(self):
        # Primary 429, then both backups unavailable: the next scan must not re-hit the held primary.
        self.hosts(quota("api.adsb.lol", "300"), urllib.error.URLError("down"), urllib.error.URLError("down"))
        result, calls = self.hosts(self.ok(), urllib.error.URLError("down"), urllib.error.URLError("down"))
        self.assertNotIn("api.adsb.lol", calls, calls)
        self.assertEqual(calls, ["api.airplanes.live", "opendata.adsb.fi"], calls)

    def test_local_capacity_rejection_does_not_fail_over(self):
        for detail in ("inflight cap", "active body budget"):
            with self.subTest(detail=detail):
                server._provider_quota_until.clear()
                result, calls = self.hosts(server.Bad("too many requests", 429, detail), self.ok(), self.ok())
                self.assertIsInstance(result, server.Bad)
                self.assertEqual(result.status, 429)
                self.assertEqual(calls, ["api.adsb.lol"], calls)
                self.assertEqual(server._provider_quota_until, {}, "local capacity is not a provider quota")

    @staticmethod
    def invalid_with_notice():
        # 200 body without a source time: rejected as 502 but keeps the restriction notice.
        return lambda: _Response(json.dumps({"ac": [{"hex": "AAA001", "dbFlags": 1}]}).encode())

    def test_tertiary_success_does_not_carry_primary_quota_hold(self):
        # Qodex round 2: the primary hold lives in the relay cooldown, not in a global
        # Retry-After on a healthy adsb.fi scan (which would stall browser polling).
        # Primary 429/300, secondary 429/10, tertiary data -> healthy adsb.fi carries no Retry-After
        # (both primary and secondary holds stay in per-provider relay cooldowns).
        result, calls = self.hosts(quota("api.adsb.lol", "300"), quota("api.airplanes.live", "10"), self.ok_fi())
        self.assertNotIsInstance(result, server.Bad)
        self.assertEqual(result[3], "adsb.fi")
        self.assertEqual(len(result), 4, result)
        # Primary 429/300, secondary 502, tertiary data -> no Retry-After at all.
        server._provider_quota_until.clear()
        result, calls = self.hosts(quota("api.adsb.lol", "300"), urllib.error.URLError("down"), self.ok_fi())
        self.assertEqual(result[3], "adsb.fi")
        self.assertEqual(len(result), 4, result)
        # ...while the held primary is still skipped (without contact) on the next scan.
        result, calls = self.hosts(self.ok(), urllib.error.URLError("down"), self.ok_fi())
        self.assertEqual(result[3], "adsb.fi")
        self.assertNotIn("api.adsb.lol", calls, calls)

    def test_privacy_only_response_does_not_carry_primary_quota_hold(self):
        # Qodex round 2: primary 429/300, backups unusable (502) but carrying notices ->
        # the privacy-only 200 delivers the notices without the primary Retry-After.
        result, calls = self.hosts(quota("api.adsb.lol", "300"), self.invalid_with_notice(), self.invalid_with_notice())
        self.assertNotIsInstance(result, server.Bad)
        self.assertEqual(result[0], 200)
        self.assertIn(b"AAA001", result[2])
        self.assertEqual(len(result), 4, result)
        # The held primary is skipped on the next scan while backups are retried.
        result, calls = self.hosts(self.ok(), self.ok(), self.ok())
        self.assertEqual(result[3], "airplanes.live")
        self.assertNotIn("api.adsb.lol", calls, calls)
        # A backup quota hold on a privacy-only 200 is still reported (backup leg limited).
        server._provider_quota_until.clear()

        # Secondary invalid-with-notice, tertiary quota 429/45 -> labelled airplanes.live, which
        # was not quota rejected: v35 Qodex PR #18 drops the mismatched adsb.fi hold.
        result, calls = self.hosts(quota("api.adsb.lol", "300"), self.invalid_with_notice(), quota("opendata.adsb.fi", "45"))
        self.assertEqual(result[0], 200)
        self.assertIn(b"AAA001", result[2])
        self.assertEqual(result[3], "airplanes.live", result)
        self.assertEqual(result[4] if len(result) > 4 else None, None, result)

    def test_backup_capacity_rejection_still_delivers_primary_notices(self):
        # Qodex round 2: a local capacity 429 on a backup leg must not drop restriction
        # notices already collected from the primary, and must not fail over further.
        for detail in ("inflight cap", "active body budget"):
            with self.subTest(detail=detail, leg="secondary"):
                server._provider_quota_until.clear()
                result, calls = self.hosts(self.invalid_with_notice(), server.Bad("too many requests", 429, detail),
                                           self.ok_fi())
                self.assertNotIsInstance(result, server.Bad, result)
                self.assertEqual(result[0], 200)
                self.assertIn(b"AAA001", result[2])
                self.assertEqual(calls, ["api.adsb.lol", "api.airplanes.live"], calls)
            with self.subTest(detail=detail, leg="tertiary"):
                server._provider_quota_until.clear()
                result, calls = self.hosts(self.invalid_with_notice(), urllib.error.URLError("down"),
                                           server.Bad("too many requests", 429, detail))
                self.assertNotIsInstance(result, server.Bad, result)
                self.assertEqual(result[0], 200)
                self.assertIn(b"AAA001", result[2])
                self.assertEqual(calls, ["api.adsb.lol", "api.airplanes.live", "opendata.adsb.fi"], calls)
        # Without any notices the capacity rejection is still returned as 429.
        server._provider_quota_until.clear()
        result, calls = self.hosts(urllib.error.URLError("down"), server.Bad("too many requests", 429, "inflight cap"),
                                   self.ok_fi())
        self.assertIsInstance(result, server.Bad)
        self.assertEqual(result.status, 429)
        self.assertEqual(calls, ["api.adsb.lol", "api.airplanes.live"], calls)

    def test_provider_cooldown_honours_retry_after_longer_than_one_day(self):
        # Qodex round 2: a Retry-After longer than one day is kept in full.
        server._note_provider_quota("https://api.adsb.lol/v2/lat/0/lon/0/dist/1", "172800")
        left = server._provider_quota_remaining("https://api.adsb.lol/v2/lat/0/lon/0/dist/1")
        self.assertGreater(left, 86400, left)
        self.assertLessEqual(left, 172800, left)

    def test_zoom_17_six_digit_photo_tile_is_routed(self):
        # Negative control: the old five-digit route pattern rejected y/x >= 100000 with 404.
        seen = []

        def upstream(req, timeout):
            seen.append(req.full_url)
            raise urllib.error.URLError("stub")
        for path in ("/tiles/eox/17/100000/131071.jpg", "/tiles/eox/17/131071/5.jpg"):
            with self.subTest(path=path):
                seen.clear()
                with patch.object(server, "_open_upstream", side_effect=upstream):
                    try:
                        server.tile_route(path)
                    except server.Bad as exc:
                        self.assertNotEqual(exc.status, 404, path)
                self.assertTrue(seen, path + " never reached an upstream tier")
        with self.assertRaises(server.Bad) as bad:
            server.tile_route("/tiles/eox/17/131072/5.jpg")
        self.assertEqual(bad.exception.status, 400)
        with self.assertRaises(server.Bad) as bad:
            server.tile_route("/tiles/eox/17/1234567/5.jpg")
        self.assertEqual(bad.exception.status, 404)


if __name__ == "__main__":
    unittest.main()
