"""Offline ADS-B deadline, schema, and quota regressions."""
from io import BytesIO
from unittest import TestCase
from unittest.mock import patch
from urllib.error import HTTPError

import server


class _Response(BytesIO):
    def __init__(self, body, status=200, declared_length=None):
        super().__init__(body)
        self.status = status
        self.headers = {"Content-Type": "application/json",
                        "Content-Length": str(len(body) if declared_length is None else declared_length)}


def _query(dist):
    return server.api_adsb({"lat": ["32"], "lon": ["-111"], "dist": [str(dist)]})


class AdsbFailoverAuditTests(TestCase):
    def setUp(self):
        # v35 review: provider quota cooldowns are process-wide; isolate each test.
        server._provider_quota_until.clear()
        self.addCleanup(server._provider_quota_until.clear)
        clock = patch.object(server.time, "time", return_value=1797465601)
        clock.start()
        self.addCleanup(clock.stop)
        self.group = server._cache_group.set("aircraft")
        self.addCleanup(server._cache_group.reset, self.group)

    def test_stalled_primary_leaves_time_for_healthy_backup(self):
        now = [100.0]
        calls = []
        def provider(req, timeout):
            calls.append((req.host, timeout))
            if req.host == "api.adsb.lol":
                now[0] += timeout
                raise TimeoutError("fixture")
            now[0] += 1
            return _Response(b'{"ac":[],"now":1797465600}')
        saved = server._request_deadline.set(120.0)
        try:
            with patch.object(server.time, "monotonic", side_effect=lambda: now[0]), patch.object(server, "_open_upstream", side_effect=provider):
                status, _, _, source = _query(221)
            self.assertEqual(server._request_deadline.get(), 120.0)
        finally:
            server._request_deadline.reset(saved)
        self.assertEqual((status, source), (200, "airplanes.live"))
        self.assertEqual(calls, [("api.adsb.lol", 4.0), ("api.airplanes.live", 4.0)])
        # v31: a stalled primary and a stalled secondary still leave the tertiary leg time.
        now[0] = 100.0
        calls.clear()
        def hanging(req, timeout):
            calls.append((req.host, round(timeout, 3)))
            if req.host != "opendata.adsb.fi":
                now[0] += timeout
                raise TimeoutError("fixture")
            now[0] += 1
            return _Response(b'{"aircraft":[],"now":1797465600}')
        saved = server._request_deadline.set(120.0)
        try:
            with patch.object(server.time, "monotonic", side_effect=lambda: now[0]), patch.object(server, "_open_upstream", side_effect=hanging):
                try:
                    third = _query(219)
                except server.Bad as exc:
                    third = exc
        finally:
            server._request_deadline.reset(saved)
        self.assertEqual([c[0] for c in calls], ["api.adsb.lol", "api.airplanes.live", "opendata.adsb.fi"], calls)
        self.assertLessEqual(calls[0][1], 4.0)
        self.assertLessEqual(calls[1][1], 4.0)
        self.assertGreaterEqual(calls[2][1], 4.0, calls)
        self.assertNotIsInstance(third, server.Bad, calls)
        self.assertEqual(third[3], "adsb.fi")
        self.assertLess(now[0] - 100.0, 15)
        self.assertIsNone(server._request_deadline.get())

    def test_bad_success_not_cached_or_attributed_and_uses_backup(self):
        bodies = [(b'<html>maintenance</html>', 200, None),
                  (b'{"ac":"wrong"}', 200, None),
                  (b'{"ac":[null]}', 200, None),
                  (b'{"ac":[],"now":NaN}', 200, None),
                  (b'{"ac":[]}', 200, None),
                  (b'{"ac":[],"now":1797465500}', 200, None),
                  (b'{"ac":[],"now":1797465630}', 200, None),
                  (b'{"ac":[]}', 200, 80)]
        for dist, (body, status, declared) in enumerate(bodies, 222):
            with self.subTest(body=body, status=status):
                calls = []
                def provider(req, timeout):
                    calls.append(req.host)
                    if req.host == "api.adsb.lol":
                        return _Response(body, status, declared)
                    return _Response(b'{"ac":[{"hex":"abc123"}],"now":1797465600}')
                with patch.object(server, "_open_upstream", side_effect=provider):
                    first, second = _query(dist), _query(dist)
                self.assertEqual(first[3], "airplanes.live")
                self.assertEqual(first, second)
                self.assertEqual(calls, ["api.adsb.lol", "api.airplanes.live", "api.adsb.lol"])

    def test_valid_empty_primary_stays_success_and_cacheable(self):
        with patch.object(server, "_open_upstream", return_value=_Response(b'{"ac":[],"now":1797465600}')) as provider:
            first, second = _query(229), _query(229)
        self.assertEqual(first, second)
        self.assertEqual((first[0], first[2], first[3]), (200, b'{"ac":[],"now":1797465600}', "adsb.lol"))
        provider.assert_called_once()

    def test_cached_primary_expires_at_source_age_boundary(self):
        stamp = 1797465600
        wall = [stamp + 29.5]
        clock = [100.0]
        calls = []

        def provider(req, timeout):
            calls.append(req.host)
            source_stamp = stamp if req.host == "api.adsb.lol" else stamp + 30
            return _Response(('{"ac":[],"now":%d}' % source_stamp).encode())

        with patch.object(server.time, "time", side_effect=lambda: wall[0]), \
                patch.object(server.time, "monotonic", side_effect=lambda: clock[0]), \
                patch.object(server, "_open_upstream", side_effect=provider):
            self.assertEqual(_query(232)[3], "adsb.lol")
            wall[0] += 0.25
            clock[0] += 0.25
            self.assertEqual(_query(232)[3], "adsb.lol")
            self.assertEqual(calls, ["api.adsb.lol"])
            wall[0] += 0.75
            clock[0] += 0.75
            self.assertEqual(_query(232)[3], "airplanes.live")
        self.assertEqual(calls, ["api.adsb.lol", "api.adsb.lol", "api.airplanes.live"])

    def test_invalid_backup_remains_unavailable(self):
        def provider(req, timeout):
            return _Response(b'{"error":"maintenance"}')
        with patch.object(server, "_open_upstream", side_effect=provider) as open_upstream:
            with self.assertRaises(server.Bad) as caught:
                _query(231)
        self.assertEqual(caught.exception.status, 502)
        self.assertEqual(open_upstream.call_count, 3)  # v31 tertiary adsb.fi is tried before unavailable

    def test_quota_fails_over_and_surfaces_when_all_limited(self):
        def provider(req, timeout):
            raise HTTPError(req.full_url, 429, "quota", {"Retry-After": "31"}, None)
        with patch.object(server, "_open_upstream", side_effect=provider) as open_upstream, self.assertRaises(server.Bad) as caught:
            _query(230)
        self.assertEqual((caught.exception.status, caught.exception.retry_after), (429, "31"))
        self.assertEqual(open_upstream.call_count, 3)  # v35: primary 429 tries airplanes.live and adsb.fi first
