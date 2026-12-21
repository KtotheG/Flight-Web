"""v34 Codex HOLD regressions (Codex independent review of v33, PR #1 comments).

2. Mixed plain-text + JSON arrival/departure ATIS parts are each normalized; per-kind
   ATIS-PART observation lines are emitted.
5. MRMS frame expiring during decoding falls back to the next fresh source (no 503),
   and the decoded frame is reused instead of decoding twice.
7. Name-only route endpoints and airline-only responses (alternate provider tried).
"""
import json
import os
import sys
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import server  # noqa: E402
import observed_precip as precip  # noqa: E402

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from test_v31_final_audit_regression import precip_fixture  # noqa: E402


def rpc(*parts):
    return json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"content": [{"type": "text", "text": t} for t in parts]}}).encode()


class MixedAtis(unittest.TestCase):
    def test_mixed_plain_arrival_and_json_departure_both_orders(self):
        arr_plain = "DFW ARR INFO W 2345Z. ARRIVAL TEXT"
        dep_json = json.dumps({"text": "-  DFW DEP INFO X 2350Z. DEPARTURE TEXT", "display_type": "departure",
                               "observed_at": "2026-12-20T23:50:00Z"})
        for parts in ((arr_plain, dep_json), (dep_json, arr_plain)):
            status, _, body = server._atis_payload(200, "application/json", rpc(*parts))
            text = body.decode()
            self.assertEqual(status, 200)
            self.assertNotIn("{", text, text)
            self.assertNotIn('"text"', text, text)
            self.assertIn("ARRIVAL ATIS\nDFW ARR INFO W 2345Z. ARRIVAL TEXT", text)
            self.assertIn("DEPARTURE ATIS\nDFW DEP INFO X 2350Z. DEPARTURE TEXT", text)
            self.assertIn("ATIS-PART DEPARTURE 2026-12-20T23:50:00Z", text)
            self.assertEqual(text.count("ATIS-OBSERVED"), 1, text)

    def test_mixed_json_arrival_and_plain_departure(self):
        arr_json = json.dumps({"text": "-  DFW ARR INFO W 2345Z.", "display_type": "arrival", "observed_at": "2026-12-20T23:45:00Z"})
        dep_plain = "ATIS-OBSERVED 2026-12-20T23:50:00Z\nDFW DEP INFO X 2350Z."
        text = server._atis_payload(200, "application/json", rpc(arr_json, dep_plain))[2].decode()
        self.assertNotIn("{", text, text)
        self.assertIn("ATIS-PART ARRIVAL 2026-12-20T23:45:00Z", text)
        self.assertIn("ATIS-PART DEPARTURE 2026-12-20T23:50:00Z", text)
        self.assertIn("DEPARTURE ATIS\nDFW DEP INFO X 2350Z.", text)

    def test_two_json_parts_keep_their_own_observation_times(self):
        arr = json.dumps({"text": "-  DFW ARR INFO W 2345Z.", "display_type": "arrival", "observed_at": "2026-12-20T23:45:10Z"})
        dep = json.dumps({"text": "-  DFW DEP INFO X 2340Z.", "display_type": "departure", "observed_at": "2026-12-20T23:40:10Z"})
        text = server._atis_payload(200, "application/json", rpc(arr, dep))[2].decode()
        self.assertIn("ATIS-PART ARRIVAL 2026-12-20T23:45:10Z", text)
        self.assertIn("ATIS-PART DEPARTURE 2026-12-20T23:40:10Z", text)


class MrmsExpiryDuringDecode(unittest.TestCase):
    def get(self):
        return server.api_observed_precip({})

    def test_primary_decodes_successfully_before_expiry(self):
        # Integral base so the primary frame (599 s old) is provably inside MAX_AGE.
        base = 1766200000.0
        primary = precip_fixture(int(base - 599))
        self.assertLess(base - int(base - 599), precip.MAX_AGE)
        fetched = []

        def fetch(url, **kw):
            fetched.append(url)
            return 200, "application/octet-stream", primary

        with patch.object(server, "PRECIP", precip.PrecipCache()), \
                patch.object(server, "_lazy_mrms_sources", lambda errors: iter(["primary", "aws"])), \
                patch.object(server, "fetch", side_effect=fetch), \
                patch.object(server.time, "time", side_effect=lambda: base):
            status, _, body = self.get()
        self.assertEqual(status, 200, body)
        self.assertEqual(fetched, ["primary"], "fresh-enough primary served without fallback")
        self.assertEqual(json.loads(body)["frame"], int(base - 599))

    def test_primary_expiring_during_decode_falls_back_to_fresh_aws(self):
        base = 1766200000.0  # integral base (fractional wall time could pre-expire the 599 s frame)
        primary = precip_fixture(int(base - 599))
        aws = precip_fixture(int(base - 60))
        clock = {"now": base}
        real_decode = precip.decode_grib
        calls = []

        def decode(data, now):
            calls.append(data)
            if data == primary:
                clock["now"] = base + 0.99  # first validation: age 599.99 s
                frame = real_decode(data, clock["now"])
                clock["now"] = base + 1.01 + 1.0  # expires during decoding: age 601.01 s
                return frame
            return real_decode(data, clock["now"])

        fetched = []

        def sources(errors):
            yield "primary"
            yield "aws"

        def fetch(url, **kw):
            fetched.append(url)
            return 200, "application/octet-stream", primary if url == "primary" else aws

        with patch.object(server, "PRECIP", precip.PrecipCache()), \
                patch.object(server, "_lazy_mrms_sources", sources), \
                patch.object(server, "fetch", side_effect=fetch), \
                patch.object(server.time, "time", side_effect=lambda: clock["now"]), \
                patch.object(precip, "decode_grib", side_effect=decode):
            status, _, body = self.get()
        self.assertEqual(status, 200, body)
        self.assertIn("aws", fetched)
        self.assertEqual(json.loads(body)["frame"], int(base - 60))

    def test_decoded_frame_is_reused_not_decoded_twice(self):
        base = time.time()
        fresh = precip_fixture(int(base - 60))
        calls = []
        real_decode = precip.decode_grib

        def decode(data, now):
            calls.append(data)
            return real_decode(data, now)

        with patch.object(server, "PRECIP", precip.PrecipCache()), \
                patch.object(server, "_lazy_mrms_sources", lambda errors: iter(["primary"])), \
                patch.object(server, "fetch", return_value=(200, "application/octet-stream", fresh)), \
                patch.object(precip, "decode_grib", side_effect=decode):
            status, _, body = self.get()
        self.assertEqual(status, 200, body)
        self.assertEqual(len(calls), 1, "GRIB decoded once and reused")


class RouteEndpoints(unittest.TestCase):
    def route(self, adsbdb, hexdb):
        def fetch(url, **kw):
            if "adsbdb.com" in url:
                if adsbdb is None:
                    raise server.Bad("upstream", 404, "HTTP 404")
                return 200, "application/json", json.dumps(adsbdb).encode()
            if "hexdb.io" in url:
                if hexdb is None:
                    raise server.Bad("upstream", 404, "HTTP 404")
                return 200, "application/json", json.dumps(hexdb).encode()
            raise AssertionError(url)
        with patch.object(server, "fetch", side_effect=fetch):
            return server.api_route({"callsign": ["UAL618"]})

    def test_name_only_origin_is_returned_for_the_card(self):
        doc = {"response": {"flightroute": {"airline": {"name": "United Airlines"},
                                            "origin": {"name": "San Francisco International Airport"},
                                            "destination": {"icao_code": "KDEN", "iata_code": "DEN", "municipality": "Denver"}}}}
        status, _, body = self.route(doc, None)
        data = json.loads(body)
        self.assertEqual(status, 200)
        self.assertEqual(data["origin"], {"name": "San Francisco International Airport"})
        self.assertEqual(data["destination"]["icao_code"], "KDEN")

    def test_airline_only_primary_falls_through_to_alternate_provider(self):
        doc = {"response": {"flightroute": {"airline": {"name": "United Airlines"}}}}
        status, _, body = self.route(doc, {"route": "KEWR-KDEN"})
        data = json.loads(body)
        self.assertEqual(status, 200)
        self.assertEqual(data["source"], "hexdb.io")
        self.assertEqual(data["origin"]["icao_code"], "KEWR")
        self.assertEqual(data["destination"]["icao_code"], "KDEN")
        self.assertEqual(data["airline"], "United Airlines", "airline kept from the primary")

    def test_airline_only_with_no_alternate_still_reports_airline(self):
        doc = {"response": {"flightroute": {"airline": {"name": "United Airlines"}}}}
        status, _, body = self.route(doc, None)
        data = json.loads(body)
        self.assertEqual(status, 200)
        self.assertEqual(data["kind"], "callsign-route")
        self.assertEqual(data["airline"], "United Airlines")
        self.assertNotIn("_incomplete", data)


if __name__ == "__main__":
    unittest.main()
