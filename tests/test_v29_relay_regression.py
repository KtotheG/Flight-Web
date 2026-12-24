"""v29 relay regressions: privacy notices survive fallback; bodyless aircraft responses fail over."""
import inspect
import json
import os
import shutil
import subprocess
from unittest import TestCase
from unittest.mock import patch
from urllib.error import HTTPError

import server
sys_path_note = None
from io import BytesIO


class _Response(BytesIO):
    def __init__(self, body, status=200, declared_length=None):
        super().__init__(body)
        self.status = status
        self.headers = {"Content-Type": "application/json",
                        "Content-Length": str(len(body) if declared_length is None else declared_length)}

STAMP = 1797465600
HERE = os.path.dirname(os.path.abspath(__file__))
# The restriction-only Replay fixture, sent by the primary without "now".
RESTRICTION_ONLY = json.dumps({"ac": [{"hex": "AAA001", "dbFlags": 8}]}).encode()


def query(dist):
    return server.api_adsb({"lat": ["32"], "lon": ["-111"], "dist": [str(dist)]})


class V29RelayTests(TestCase):
    def setUp(self):
        # v35 review: provider quota cooldowns are process-wide; isolate each test.
        server._provider_quota_until.clear()
        self.addCleanup(server._provider_quota_until.clear)
        clock = patch.object(server.time, "time", return_value=STAMP + 1)
        clock.start()
        self.addCleanup(clock.stop)

    def relay(self, dist, primary, backup):
        calls = []

        def provider(req, timeout):
            calls.append(req.host)
            item = primary if req.host == "api.adsb.lol" else backup
            if isinstance(item, BaseException):
                raise item
            return item() if callable(item) else item

        with patch.object(server, "_open_upstream", side_effect=provider):
            try:
                result = query(dist)
            except server.Bad as e:
                result = e
        return result, calls

    def fallback(self, dist=240):
        return self.relay(dist, lambda: _Response(RESTRICTION_ONLY),
                          lambda: _Response(b'{"ac":[],"now":%d}' % STAMP))

    def test_untimed_privacy_restriction_survives_healthy_empty_backup(self):
        result, calls = self.fallback()
        self.assertNotIsInstance(result, server.Bad)
        status, _, body, source = result
        doc = json.loads(body)
        self.assertEqual((status, source), (200, "airplanes.live"))
        self.assertEqual(calls, ["api.adsb.lol", "api.airplanes.live"])
        self.assertEqual(doc["now"], STAMP, "backup source time is kept")
        self.assertIn({"hex": "AAA001", "dbFlags": 8}, doc["ac"])

    def test_privacy_notice_drops_untimed_positions_and_other_rows(self):
        primary = json.dumps({"ac": [
            {"hex": "AAA001", "dbFlags": 8, "lat": 10.5, "lon": 20.5, "seen_pos": 0, "alt_baro": 3000},
            {"hex": "bbb002", "flight": "ITY110", "lat": 32, "lon": -111, "seen_pos": 0},
            {"hex": "cd0005", "flight": "LADD", "lat": 1, "lon": 2},
        ]}).encode()
        result, _ = self.relay(241, lambda: _Response(primary),
                               lambda: _Response(b'{"ac":[{"hex":"ccc003","lat":33,"lon":-111,"seen_pos":0}],"now":%d}' % STAMP))
        doc = json.loads(result[2])
        notices = [row for row in doc["ac"] if row["hex"].lower() in ("aaa001", "cd0005")]
        self.assertEqual(len(notices), 2)
        for row in notices:
            self.assertFalse({"lat", "lon", "seen_pos", "alt_baro"} & set(row), "untimed positions must not pass")
        self.assertNotIn("bbb002", [row["hex"] for row in doc["ac"]], "untimed ordinary rows are not positions")
        self.assertIn("ccc003", [row["hex"] for row in doc["ac"]])

    def test_invalid_schema_primary_carries_no_notices(self):
        result, _ = self.relay(242, lambda: _Response(b'{"ac":"AAA001"}'),
                               lambda: _Response(b'{"ac":[],"now":%d}' % STAMP))
        self.assertEqual(json.loads(result[2])["ac"], [])

    def test_notices_delivered_when_backup_is_also_unavailable(self):
        result, _ = self.relay(243, lambda: _Response(RESTRICTION_ONLY), lambda: _Response(b"", 204))
        self.assertNotIsInstance(result, server.Bad)
        doc = json.loads(result[2])
        self.assertNotIn("now", doc)
        self.assertEqual(doc["ac"], [{"hex": "AAA001", "dbFlags": 8}])

    def test_backup_quota_is_preserved_with_notices(self):
        # v35 Qodex PR #19: primary-only notices (502) labelled adsb.lol deliver the
        # revocation without attaching a bare airplanes.live 429 Retry-After (kept in relay cooldown).
        quota = HTTPError("https://api.airplanes.live/", 429, "quota", {"Retry-After": "31"}, None)
        result, _ = self.relay(244, lambda: _Response(RESTRICTION_ONLY), quota)
        self.assertNotIsInstance(result, server.Bad)
        self.assertEqual((result[0], result[3]), (200, "adsb.lol"))
        self.assertEqual(json.loads(result[2])["ac"], [{"hex": "AAA001", "dbFlags": 8}])
        self.assertNotIn("now", json.loads(result[2]))
        self.assertEqual(len(result), 4, result)
        self.assertGreater(server._provider_quota_remaining("https://api.airplanes.live/v2/point/0/0/1"), 0)

    def test_primary_204_uses_current_backup(self):
        for dist, primary in ((245, lambda: _Response(b"", 204)),
                              (246, HTTPError("https://api.adsb.lol/", 204, "no content", {}, None))):
            with self.subTest(dist=dist):
                result, calls = self.relay(dist, primary, lambda: _Response(b'{"ac":[],"now":%d}' % STAMP))
                self.assertNotIsInstance(result, server.Bad)
                self.assertEqual((result[0], result[3]), (200, "airplanes.live"))
                self.assertEqual(calls, ["api.adsb.lol", "api.airplanes.live"])

    def test_two_bodyless_responses_are_unavailable(self):
        result, calls = self.relay(247, lambda: _Response(b"", 204), lambda: _Response(b"", 204))
        self.assertIsInstance(result, server.Bad)
        self.assertEqual(result.status, 502)
        self.assertEqual(calls, ["api.adsb.lol", "api.airplanes.live", "opendata.adsb.fi"])
        # v31: when adsb.lol and airplanes.live are both bodyless, adsb.fi ("aircraft" list) serves the scan.
        third = lambda: _Response(b'{"aircraft":[{"hex":"abc777"}],"now":%d}' % STAMP)
        calls2 = []

        def provider(req, timeout):
            calls2.append(req.host)
            if req.host == "opendata.adsb.fi":
                return third()
            return _Response(b"", 204)

        with patch.object(server, "_open_upstream", side_effect=provider):
            result = query(243)
        self.assertEqual((result[0], result[3]), (200, "adsb.fi"))
        self.assertEqual(json.loads(result[2])["ac"], [{"hex": "abc777"}])
        self.assertEqual(calls2, ["api.adsb.lol", "api.airplanes.live", "opendata.adsb.fi"])

    def test_valid_timestamped_empty_primary_does_not_fail_over(self):
        result, calls = self.relay(248, lambda: _Response(b'{"ac":[],"now":%d}' % STAMP), lambda: _Response(b"", 204))
        self.assertEqual((result[0], result[3]), (200, "adsb.lol"))
        self.assertEqual(calls, ["api.adsb.lol"])

    def test_primary_quota_fails_over_to_backup(self):
        # v35: a primary 429 must fail over to the free backups instead of
        # leaving the iPhone on "Feed stale" / "not scanned" while they are healthy.
        quota = HTTPError("https://api.adsb.lol/", 429, "quota", {"Retry-After": "17"}, None)
        result, calls = self.relay(249, quota, lambda: _Response(b'{"ac":[],"now":%d}' % STAMP))
        self.assertEqual((result[0], result[3]), (200, "airplanes.live"))
        self.assertEqual(calls, ["api.adsb.lol", "api.airplanes.live"])

    def test_same_origin_proxy_sends_no_wildcard_cors(self):
        self.assertNotIn("Access-Control-Allow-Origin", inspect.getsource(server.Handler._send))

    def node_replay(self, body, source):
        node = shutil.which("node") or shutil.which("nodejs")
        if not node:
            self.skipTest("node unavailable")
        app = os.path.join(HERE, "..", "web", "app.js")
        helper = os.path.join(HERE, "v29_node_replay_check.helper.cjs.txt")
        return subprocess.run([node, helper, app, body.hex(), source], capture_output=True, text=True, timeout=60)

    def test_relay_output_revokes_replay_in_browser_code(self):
        result, _ = self.fallback(250)
        run = self.node_replay(result[2], result[3])
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        self.assertIn("PASS", run.stdout)

    def test_notices_only_response_revokes_replay_in_browser_code(self):
        result, _ = self.relay(239, lambda: _Response(RESTRICTION_ONLY), lambda: _Response(b"", 204))
        run = self.node_replay(result[2], result[3])
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
