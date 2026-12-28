"""Route leg selection along a flight (Keith, Dec 28 2026: routes must be correct for all flights,
and must not flip as the aircraft moves).

ASA588 on Dec 28 2026 departed Portland. adsbdb says KLAS->KSFO, hexdb says KPDX->KPSP but its
record was updated in Dec 2017, and adsb.lol standing data says KPDX-KSNA-KPDX. A live
flight-status lookup for that day gave Portland to Santa Ana.
"""
import json
import pathlib
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import server  # noqa: E402

AIRPORTS = {
    "kpdx": {"latitude": 45.5887, "longitude": -122.5975},
    "kpsp": {"latitude": 33.8297, "longitude": -116.5067},
    "ksna": {"latitude": 33.6757, "longitude": -117.8680},
    "klas": {"latitude": 36.0801, "longitude": -115.1520},
    "ksfo": {"latitude": 37.6190, "longitude": -122.3750},
    "ksea": {"latitude": 47.4490, "longitude": -122.3093},
    "kdtw": {"latitude": 42.2124, "longitude": -83.3534},
}
LAS = {"icao_code": "KLAS", "iata_code": "LAS", "latitude": 36.0801, "longitude": -115.152}
SFO = {"icao_code": "KSFO", "iata_code": "SFO", "latitude": 37.6190, "longitude": -122.375}


def standing(*codes):
    return {"airport_codes": "-".join(codes), "_airports": [
        {"icao": c, "iata": c[1:], "lat": AIRPORTS[c.lower()]["latitude"], "lon": AIRPORTS[c.lower()]["longitude"]}
        for c in codes]}


class RouteLegStability(unittest.TestCase):
    def setUp(self):
        server._ROUTE_HIST.clear()

    def call(self, cs, lat, lon, track, primary=None, hexdb=None, stand=None):
        def fetch(url, **kw):
            if "adsbdb.com" in url:
                if primary is None:
                    raise server.Bad("upstream", 404, "HTTP 404")
                return 200, "application/json", json.dumps(primary).encode()
            if "/api/v1/route/icao/" in url:
                if hexdb is None:
                    raise server.Bad("upstream", 404, "HTTP 404")
                return 200, "application/json", json.dumps(hexdb).encode()
            if "/api/v1/airport/" in url:
                ap = AIRPORTS.get(url.rsplit("/", 1)[-1])
                if not ap:
                    raise server.Bad("upstream", 404, "HTTP 404")
                return 200, "application/json", json.dumps(ap).encode()
            if "vrs-standing-data.adsb.lol" in url:
                if stand is None:
                    raise server.Bad("upstream", 404, "HTTP 404")
                return 200, "application/json", json.dumps(stand).encode()
            raise AssertionError(url)

        params = {"callsign": [cs], "lat": [str(lat)], "lon": [str(lon)]}
        if track is not None:
            params["track"] = [str(track)]
        group = server._cache_group.set("route")
        try:
            with patch.object(server, "fetch", side_effect=fetch):
                status, _, body = server.api_route(params)
        finally:
            server._cache_group.reset(group)
        data = json.loads(body)
        self.assertFalse(any(k.startswith("_") for k in data), data)
        for key in ("origin", "destination"):
            if isinstance(data.get(key), dict):
                self.assertNotIn("latitude", data[key])
                self.assertNotIn("longitude", data[key])
        return data

    ASA = dict(primary={"response": {"flightroute": {"airline": {"name": "Alaska Airlines"},
                                                     "origin": LAS, "destination": SFO}}},
               hexdb={"route": "KPDX-KPSP", "updatetime": 1512907328},
               stand=standing("KPDX", "KSNA", "KPDX"))

    def leg(self, data):
        return ((data.get("origin") or {}).get("icao_code"), (data.get("destination") or {}).get("icao_code"))

    def test_crossing_las_sfo_leg_loses_where_it_crosses_the_southbound_track(self):
        # South-southeast over central California, near the Las Vegas -> San Francisco line.
        data = self.call("ASA588", 37.874451, -120.434992, 160.54, **self.ASA)
        self.assertEqual(self.leg(data), ("KPDX", "KSNA"))
        self.assertEqual(data["airline"], "Alaska Airlines")
        self.assertEqual(data["route_check"], "position-verified")

    def test_round_trip_standing_data_is_split_into_the_leg_being_flown(self):
        data = self.call("ASA588", 40.764816, -121.069702, 175.52, primary=None, hexdb=None,
                         stand=standing("KPDX", "KSNA", "KPDX"))
        self.assertEqual(self.leg(data), ("KPDX", "KSNA"))

    def test_stale_hexdb_record_loses_to_fresh_standing_leg(self):
        data = self.call("ASA588", 40.764816, -121.069702, 175.52, **self.ASA)
        self.assertEqual(self.leg(data), ("KPDX", "KSNA"))
        self.assertEqual(data["source"], "vrs-standing-data.adsb.lol")

    def test_stale_hexdb_record_still_used_when_nothing_fresher_fits(self):
        data = self.call("ASA588", 40.764816, -121.069702, 175.52, primary=None,
                         hexdb={"route": "KPDX-KPSP", "updatetime": 1512907328}, stand=None)
        self.assertEqual(self.leg(data), ("KPDX", "KPSP"))

    def test_replay_from_portland_never_shows_wrong_or_reverse_leg(self):
        # OpenSky track of ASA588 from Portland, sampled along the flight.
        track = [
            (45.5910, -122.5858, 119), (45.5756, -122.5443, 109), (45.5603, -122.4322, 105),
            (45.5100, -122.3113, 173), (45.3400, -122.3284, 186), (44.9245, -122.3783, 163),
            (44.2413, -122.0630, 161), (43.1424, -121.6832, 168), (41.8530, -121.3241, 168),
            (40.7648, -121.0697, 175), (40.0568, -120.9950, 175), (38.8763, -120.8738, 175),
            (38.3000, -120.6000, 165), (37.8745, -120.4350, 160.5), (37.5156, -120.2760, 160),
            (36.4600, -119.8200, 160), (35.6800, -119.6700, 182), (35.3492, -119.5099, 155),
        ]
        shown = []
        for lat, lon, trk in track:
            leg = self.leg(self.call("ASA588", lat, lon, trk, **self.ASA))
            if leg != (None, None):
                shown.append(leg)
        self.assertTrue(shown)
        self.assertEqual(set(shown), {("KPDX", "KSNA")}, shown)

    def test_return_leg_is_chosen_when_flying_north(self):
        # Northbound from Santa Ana toward Portland: the KSNA->KPDX leg of the round trip.
        self.call("ASA588", 33.70, -117.90, 340, **self.ASA)
        data = self.call("ASA588", 36.50, -119.30, 345, **self.ASA)
        self.assertEqual(self.leg(data), ("KSNA", "KPDX"))

    def test_locked_route_survives_a_temporary_better_scoring_alternative(self):
        stand = standing("KSEA", "KDTW")
        self.call("ASA313", 47.40, -121.00, 90, stand=stand)
        first = self.leg(self.call("ASA313", 47.30, -118.00, 92, stand=stand))
        self.assertEqual(first, ("KSEA", "KDTW"))
        again = self.leg(self.call("ASA313", 46.80, -112.00, 95, stand=stand))
        self.assertEqual(again, first)

    def test_no_position_response_does_not_leak_internal_fields(self):
        def fetch(url, **kw):
            if "/api/v1/route/icao/" in url:
                return 200, "application/json", json.dumps({"route": "KPDX-KSNA-KPDX", "updatetime": 1512907328}).encode()
            raise server.Bad("upstream", 404, "HTTP 404")
        group = server._cache_group.set("route")
        try:
            with patch.object(server, "fetch", side_effect=fetch):
                status, _, body = server.api_route({"callsign": ["ASA588"]})
        finally:
            server._cache_group.reset(group)
        data = json.loads(body)
        self.assertFalse(any(k.startswith("_") for k in data), data)


if __name__ == "__main__":
    unittest.main()
