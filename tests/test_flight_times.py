"""FC-80 flight times: parsing, delays, midnight rollover, cache, quota and leg checks (mocked SkyLink)."""
import datetime
import json
import os
import pathlib
import sys
import threading
import time
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import server  # noqa: E402
import flight_times as ft  # noqa: E402

SAMPLE = json.loads("""{"flight_number":"AS588","airline":"Alaska Airlines","status":"Departed 10:55","departure":{"airport":"PDX \u2022 Portland","airport_full":"Portland International Airport","scheduled_time":"10:41","scheduled_date":"28 Dec","actual_time":"10:55","actual_date":"28 Dec","terminal":"--","gate":"D4","checkin":"--"},"arrival":{"airport":"SNA \u2022 Santa Ana","airport_full":"Santa Ana John Wayne Airport","scheduled_time":"13:18","scheduled_date":"28 Dec","estimated_time":"13:18","estimated_date":"28 Dec","terminal":"B","gate":"11","baggage":"3"}}""")
FIXTURE = pathlib.Path(__file__).resolve().parent / "fixtures" / "skylink_asa588.json"

PDX = (45.5887, -122.5975)
SNA = (33.6757, -117.8682)
LAS = (36.0801, -115.1522)
SFO = (37.6188, -122.3750)
COORDS = {"PDX": PDX, "KPDX": PDX, "SNA": SNA, "KSNA": SNA, "LAS": LAS, "KLAS": LAS, "SFO": SFO, "KSFO": SFO}


def coords_of(ap):
    for key in ("icao_code", "iata_code"):
        c = (ap or {}).get(key)
        if c in COORDS:
            return COORDS[c]
    return None


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {"SKYLINK_API_KEY": "test-key-not-real",
                                           "SKYLINK_BUDGET_FILE": os.path.join(self.tmp.name, "budget.json")})
        self.env.start()
        ft.reset_for_tests()
        self.calls = []

    def tearDown(self):
        self.env.stop()
        self.tmp.cleanup()
        ft.reset_for_tests()

    def upstream(self, status=200, data=None):
        def fake(callsign, key):
            self.calls.append(callsign)
            self.assertEqual(key, "test-key-not-real")
            return status, json.loads(json.dumps(data if data is not None else SAMPLE))
        return patch.object(ft, "fetch_status", side_effect=fake)

    def no_rate_limit(self):
        return patch.object(ft, "MIN_INTERVAL", 0)


class Parsing(Base):
    def test_sample_fixture_matches_saved_response(self):
        if FIXTURE.exists():
            self.assertEqual(json.loads(FIXTURE.read_text()), SAMPLE)

    def test_normalize_sample(self):
        out = ft.normalize(SAMPLE, "ASA588", datetime.date(2026, 12, 28))
        self.assertEqual(out["scheduled_departure"], "10:41")
        self.assertEqual(out["scheduled_arrival"], "13:18")
        self.assertEqual(out["departure"]["iata_code"], "PDX")
        self.assertEqual(out["departure"]["icao_code"], "KPDX")
        self.assertEqual(out["arrival"]["iata_code"], "SNA")
        self.assertEqual(out["arrival"].get("region"), "CA")
        self.assertEqual(out["departure_delay_min"], 14)
        self.assertEqual(out["arrival_delay_min"], 0)
        self.assertNotIn("--", json.dumps(out))

    def test_unknown_markers(self):
        data = json.loads(json.dumps(SAMPLE))
        data["departure"]["scheduled_time"] = "--"
        data["arrival"]["estimated_time"] = "--"
        out = ft.normalize(data, "ASA588")
        self.assertNotIn("scheduled_departure", out)
        self.assertNotIn("arrival_delay_min", out)
        self.assertEqual(out["scheduled_arrival"], "13:18")
        self.assertNotIn("--", json.dumps(out))

    def test_no_airports_or_times(self):
        self.assertIsNone(ft.normalize({"departure": {}, "arrival": {}}, "ASA588"))
        data = json.loads(json.dumps(SAMPLE))
        for side in ("departure", "arrival"):
            for k in list(data[side]):
                if "time" in k:
                    data[side][k] = "--"
        self.assertIsNone(ft.normalize(data, "ASA588"))

    def test_midnight_rollover_arrival_delay(self):
        today = datetime.date(2026, 12, 28)
        sched = (ft.parse_time("23:50"), ft.parse_date("28 Dec", today))
        est = (ft.parse_time("00:25"), ft.parse_date("29 Dec", today))
        self.assertEqual(ft.diff_minutes(sched, est), 35)
        # dates missing: still treated as next-day rollover
        self.assertEqual(ft.diff_minutes((23 * 60 + 50, None), (25, None)), 35)
        # early arrival just after midnight scheduled, estimated before midnight
        self.assertEqual(ft.diff_minutes((10, None), (23 * 60 + 55, None)), -15)

    def test_year_rollover(self):
        today = datetime.date(2027, 1, 1)
        sched = (ft.parse_time("23:40"), ft.parse_date("31 Dec", today))
        est = (ft.parse_time("00:10"), ft.parse_date("1 Jan", today))
        self.assertEqual(sched[1], datetime.date(2026, 12, 31))
        self.assertEqual(est[1], datetime.date(2027, 1, 1))
        self.assertEqual(ft.diff_minutes(sched, est), 30)

    def test_pm_times(self):
        self.assertEqual(ft.parse_time("1:05 PM"), 13 * 60 + 5)
        self.assertEqual(ft.parse_time("12:10 AM"), 10)
        self.assertIsNone(ft.parse_time("--"))

    def test_airport_split(self):
        self.assertEqual(ft.split_airport("PDX \u2022 Portland"), ("PDX", "Portland"))
        self.assertEqual(ft.split_airport("EGLL"), ("EGLL", ""))
        self.assertEqual(ft.split_airport("--"), ("", ""))


class Endpoint(Base):
    def call(self, params):
        return ft.api_flight_times(params)

    def test_success_without_position(self):
        with self.upstream():
            status, _, body = self.call({"callsign": ["asa588"]})
        data = json.loads(body)
        self.assertEqual(status, 200)
        self.assertTrue(data["ok"])
        self.assertEqual(data["leg_check"], "unverified")
        self.assertFalse(data["prefer_leg"])
        self.assertEqual(self.calls, ["ASA588"])

    def test_cache_per_callsign(self):
        with self.upstream():
            for _ in range(5):
                self.call({"callsign": ["ASA588"]})
        self.assertEqual(len(self.calls), 1)

    def test_negative_cache(self):
        with self.upstream(status=404, data={}):
            for _ in range(3):
                status, _, body = self.call({"callsign": ["ASA588"]})
        self.assertEqual(json.loads(body), {"ok": False, "kind": "flight-times"})
        self.assertEqual(len(self.calls), 1)

    def test_missing_key_omits(self):
        with patch.dict(os.environ, {"SKYLINK_API_KEY": ""}), self.upstream():
            _, _, body = self.call({"callsign": ["ASA588"]})
        self.assertFalse(json.loads(body)["ok"])
        self.assertEqual(self.calls, [])

    def test_rate_limit_one_per_second(self):
        stamps = []
        real = ft.fetch_status

        def timed(callsign, key):
            stamps.append(time.monotonic())
            return 200, json.loads(json.dumps(SAMPLE))

        with patch.object(ft, "fetch_status", side_effect=timed):
            threads = [threading.Thread(target=self.call, args=({"callsign": [cs]},))
                       for cs in ("ASA588", "DAL123", "UAL44")]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
        self.assertEqual(len(stamps), 3)
        stamps.sort()
        for a, b in zip(stamps, stamps[1:]):
            self.assertGreaterEqual(b - a, 1.0)
        del real

    def test_rate_queue_too_long_skips_without_caching(self):
        with self.upstream(), patch.object(ft, "MAX_RATE_WAIT", 0):
            self.call({"callsign": ["ASA588"]})
            _, _, body = self.call({"callsign": ["DAL123"]})
            self.assertFalse(json.loads(body)["ok"])
            self.assertEqual(self.calls, ["ASA588"])
            # skipped call is not cached as negative: later it is fetched
            ft._last_upstream[0] = None  # a second has passed
            _, _, body = self.call({"callsign": ["DAL123"]})
        self.assertTrue(json.loads(body)["ok"])

    def test_daily_budget(self):
        with patch.dict(os.environ, {"SKYLINK_DAILY_BUDGET": "2"}), self.upstream(), self.no_rate_limit():
            for cs in ("ASA1", "ASA2", "ASA3"):
                _, _, body = self.call({"callsign": [cs]})
            self.assertFalse(json.loads(body)["ok"])
        self.assertEqual(self.calls, ["ASA1", "ASA2"])
        # persisted: a restart keeps the count
        ft.reset_for_tests()
        with patch.dict(os.environ, {"SKYLINK_DAILY_BUDGET": "2"}), self.upstream(), self.no_rate_limit():
            _, _, body = self.call({"callsign": ["ASA4"]})
        self.assertFalse(json.loads(body)["ok"])
        self.assertEqual(self.calls, ["ASA1", "ASA2"])

    def test_monthly_budget(self):
        today = datetime.datetime.now(datetime.timezone.utc).date()
        days = {(today - datetime.timedelta(days=i)).isoformat(): 10 for i in range(1, 6)}
        days[(today - datetime.timedelta(days=40)).isoformat()] = 500  # outside the 30-day window
        with open(os.environ["SKYLINK_BUDGET_FILE"], "w") as fh:
            json.dump({"days": days}, fh)
        with patch.dict(os.environ, {"SKYLINK_MONTHLY_BUDGET": "51"}), self.upstream(), self.no_rate_limit():
            self.call({"callsign": ["ASA1"]})
            _, _, body = self.call({"callsign": ["ASA2"]})
        self.assertEqual(self.calls, ["ASA1"])
        self.assertFalse(json.loads(body)["ok"])

    def test_rejects_non_airline_and_bad_params(self):
        for params in ({"callsign": ["N123AB"]}, {"callsign": ["ASA588"], "foo": ["1"]}, {}):
            with self.assertRaises(server.Bad):
                self.call(params)
        self.assertEqual(self.calls, [])

    def test_position_verified_prefers_leg(self):
        with self.upstream(), patch.object(server, "_route_coords_of", side_effect=coords_of):
            _, _, body = self.call({"callsign": ["ASA588"], "lat": ["40.0"], "lon": ["-121.0"], "track": ["170"]})
        data = json.loads(body)
        self.assertEqual(data["leg_check"], "position-verified")
        self.assertTrue(data["prefer_leg"])

    def test_position_rejected_omits(self):
        # Aircraft flying Las Vegas -> San Francisco corridor, far from PDX -> SNA.
        with self.upstream(), patch.object(server, "_route_coords_of", side_effect=coords_of):
            _, _, body = self.call({"callsign": ["ASA588"], "lat": ["36.9"], "lon": ["-115.3"], "track": ["300"]})
        self.assertEqual(json.loads(body), {"ok": False, "kind": "flight-times"})

    def test_key_never_in_response(self):
        with self.upstream():
            _, _, body = self.call({"callsign": ["ASA588"]})
        self.assertNotIn(b"test-key-not-real", body)

    def test_route_registered(self):
        self.assertIs(server.API_ROUTES["/api/flight-times"], ft.api_flight_times)


if __name__ == "__main__":
    unittest.main()
