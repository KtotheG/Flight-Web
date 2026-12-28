"""Route position/heading validation (Keith: westbound plane over Arizona showed Portland -> New York)."""
import json
import pathlib
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import server  # noqa: E402

PDX = {"icao_code": "KPDX", "iata_code": "PDX", "municipality": "Portland", "latitude": 45.5887, "longitude": -122.5975}
JFK = {"icao_code": "KJFK", "iata_code": "JFK", "municipality": "New York", "latitude": 40.6398, "longitude": -73.7789}
DFW = {"icao_code": "KDFW", "iata_code": "DFW", "municipality": "Dallas-Fort Worth", "latitude": 32.8968, "longitude": -97.0380}
LAX = {"icao_code": "KLAX", "iata_code": "LAX", "municipality": "Los Angeles", "latitude": 33.9425, "longitude": -118.4081}
MSY = {"icao_code": "KMSY", "iata_code": "MSY", "municipality": "New Orleans", "latitude": 29.9934, "longitude": -90.2580}
ATL = {"icao_code": "KATL", "iata_code": "ATL", "municipality": "Atlanta", "latitude": 33.6367, "longitude": -84.4281}

AIRPORTS = {
    "kpdx": PDX, "kjfk": JFK, "kdfw": DFW, "klax": LAX, "kmsy": MSY, "katl": ATL,
}


def adsbdb(origin, dest, airline="Alaska Airlines"):
    return {"response": {"flightroute": {"airline": {"name": airline}, "origin": origin, "destination": dest}}}


class RoutePositionCheck(unittest.TestCase):
    def call(self, params, primary=None, hexdb=None, standing=None, airports=None):
        airports = AIRPORTS if airports is None else airports
        seen = []

        def fetch(url, **kw):
            seen.append(url)
            if "adsbdb.com" in url:
                if primary is None:
                    raise server.Bad("upstream", 404, "HTTP 404")
                return 200, "application/json", json.dumps(primary).encode()
            if "/api/v1/route/icao/" in url:
                if hexdb is None:
                    raise server.Bad("upstream", 404, "HTTP 404")
                return 200, "application/json", json.dumps(hexdb).encode()
            if "/api/v1/airport/" in url:
                code = url.rsplit("/", 1)[-1]
                ap = airports.get(code)
                if not ap:
                    raise server.Bad("upstream", 404, "HTTP 404")
                return 200, "application/json", json.dumps(
                    {"latitude": ap["latitude"], "longitude": ap["longitude"]}).encode()
            if "vrs-standing-data.adsb.lol" in url:
                if standing is None:
                    raise server.Bad("upstream", 404, "HTTP 404")
                return 200, "application/json", json.dumps(standing).encode()
            raise AssertionError(url)

        group = server._cache_group.set("route")
        try:
            with patch.object(server, "fetch", side_effect=fetch):
                status, _, body = server.api_route(params)
        finally:
            server._cache_group.reset(group)
        return status, json.loads(body), seen

    def assertNoCoords(self, data):
        for key in ("origin", "destination"):
            if isinstance(data.get(key), dict):
                self.assertNotIn("latitude", data[key])
                self.assertNotIn("longitude", data[key])

    def test_keith_westbound_over_arizona_rejects_portland_to_new_york(self):
        status, data, _ = self.call(
            {"callsign": ["ASA123"], "lat": ["32.2"], "lon": ["-110.9"], "track": ["270"]},
            primary=adsbdb(PDX, JFK))
        self.assertEqual(status, 200)
        self.assertIsNone(data["origin"])
        self.assertIsNone(data["destination"])
        self.assertEqual(data["airline"], "Alaska Airlines", "airline survives a rejected route")
        self.assertEqual(data["route_check"], "rejected")
        self.assertEqual(data["kind"], "callsign-route")

    def test_eastbound_over_montana_keeps_portland_to_new_york(self):
        status, data, _ = self.call(
            {"callsign": ["ASA123"], "lat": ["46.5"], "lon": ["-110.0"], "track": ["080"]},
            primary=adsbdb(PDX, JFK))
        self.assertEqual(status, 200)
        self.assertEqual(data["origin"]["icao_code"], "KPDX")
        self.assertEqual(data["destination"]["icao_code"], "KJFK")
        self.assertEqual(data["route_check"], "position-verified")
        self.assertNoCoords(data)

    def test_westbound_over_arizona_keeps_dallas_to_los_angeles(self):
        status, data, _ = self.call(
            {"callsign": ["AAL55"], "lat": ["32.2"], "lon": ["-110.9"], "track": ["285"]},
            primary=adsbdb(DFW, LAX, "American Airlines"))
        self.assertEqual(data["origin"]["icao_code"], "KDFW")
        self.assertEqual(data["destination"]["icao_code"], "KLAX")
        self.assertEqual(data["route_check"], "position-verified")

    def test_reversed_leg_rejected_by_heading(self):
        # Same corridor, opposite direction: westbound plane cannot be flying LAX -> DFW.
        _, data, _ = self.call(
            {"callsign": ["AAL56"], "lat": ["32.2"], "lon": ["-110.9"], "track": ["285"]},
            primary=adsbdb(LAX, DFW, "American Airlines"))
        self.assertIsNone(data["origin"])
        self.assertIsNone(data["destination"])
        self.assertEqual(data["route_check"], "rejected")

    def test_off_corridor_route_rejected_even_without_track(self):
        _, data, seen = self.call(
            {"callsign": ["DAL3128"], "lat": ["33.2"], "lon": ["-112.25"]},
            primary=adsbdb(MSY, ATL, "Delta Air Lines"))
        self.assertIsNone(data["origin"])
        self.assertIsNone(data["destination"])
        self.assertEqual(data["airline"], "Delta Air Lines")

    def test_hexdb_candidate_used_when_primary_leg_is_rejected(self):
        _, data, seen = self.call(
            {"callsign": ["AAL55"], "lat": ["32.2"], "lon": ["-110.9"], "track": ["285"]},
            primary=adsbdb(PDX, JFK, "American Airlines"),
            hexdb={"route": "KDFW-KLAX"})
        self.assertEqual(data["source"], "hexdb.io")
        self.assertEqual(data["origin"]["icao_code"], "KDFW")
        self.assertEqual(data["destination"]["icao_code"], "KLAX")
        self.assertEqual(data["airline"], "American Airlines")
        self.assertTrue(any("/airport/" in u for u in seen), "hexdb endpoints resolved to coordinates")

    def test_standing_data_candidate_used_when_others_rejected(self):
        standing = {"airport_codes": "KDFW-KLAX", "_airports": [
            {"icao": "KDFW", "iata": "DFW", "location": "Dallas-Fort Worth", "lat": 32.8968, "lon": -97.0380},
            {"icao": "KLAX", "iata": "LAX", "location": "Los Angeles", "lat": 33.9425, "lon": -118.4081}]}
        _, data, _ = self.call(
            {"callsign": ["AAL55"], "lat": ["32.2"], "lon": ["-110.9"], "track": ["285"]},
            primary=adsbdb(PDX, JFK, "American Airlines"), standing=standing)
        self.assertEqual(data["source"], "vrs-standing-data.adsb.lol")
        self.assertEqual(data["destination"]["icao_code"], "KLAX")
        self.assertEqual(data["airline"], "American Airlines")
        self.assertNoCoords(data)

    def test_unverifiable_endpoints_are_not_shown_when_position_known(self):
        _, data, _ = self.call(
            {"callsign": ["UAL618"], "lat": ["32.2"], "lon": ["-110.9"], "track": ["285"]},
            hexdb={"route": "KZZZ-KYYY"}, airports={})
        self.assertIsNone(data["origin"])
        self.assertIsNone(data["destination"])

    def test_near_destination_arrival_turn_is_not_rejected_by_heading(self):
        # 10 NM from Phoenix, heading south on the arrival: heading check skipped near the airport.
        phx = {"icao_code": "KPHX", "latitude": 33.4343, "longitude": -112.012}
        clt = {"icao_code": "KCLT", "latitude": 35.214, "longitude": -80.9431}
        _, data, _ = self.call(
            {"callsign": ["AAL682"], "lat": ["33.30"], "lon": ["-112.12"], "track": ["234"]},
            primary=adsbdb(clt, phx, "American Airlines"))
        self.assertEqual(data["destination"]["icao_code"], "KPHX")

    def test_without_position_response_is_unchanged_and_has_no_coordinates(self):
        status, data, seen = self.call({"callsign": ["ASA123"]}, primary=adsbdb(PDX, JFK))
        self.assertEqual(status, 200)
        self.assertEqual(data["origin"]["icao_code"], "KPDX")
        self.assertEqual(data["destination"]["icao_code"], "KJFK")
        self.assertNotIn("route_check", data)
        self.assertNoCoords(data)
        self.assertEqual(len(seen), 1, "no position: primary answer only, no extra providers")

    def test_invalid_or_partial_position_is_rejected(self):
        for params in ({"callsign": ["ASA123"], "lat": ["32.2"]},
                       {"callsign": ["ASA123"], "lon": ["-110.9"]},
                       {"callsign": ["ASA123"], "lat": ["abc"], "lon": ["-110.9"]},
                       {"callsign": ["ASA123"], "lat": ["95"], "lon": ["-110.9"]},
                       {"callsign": ["ASA123"], "lat": ["32.2"], "lon": ["-110.9"], "track": ["400"]}):
            with self.subTest(params=params), self.assertRaises(server.Bad) as caught:
                server.api_route(params)
            self.assertEqual(caught.exception.status, 400)

    def test_unknown_callsign_with_position_is_404(self):
        group = server._cache_group.set("route")
        try:
            with patch.object(server, "fetch", side_effect=server.Bad("upstream", 404, "HTTP 404")):
                status, _, body = server.api_route({"callsign": ["ZZZ999"], "lat": ["32.2"], "lon": ["-110.9"]})
        finally:
            server._cache_group.reset(group)
        self.assertEqual(status, 404)


if __name__ == "__main__":
    unittest.main()


LAS = {"icao_code": "KLAS", "iata_code": "LAS", "municipality": "Las Vegas", "latitude": 36.0801, "longitude": -115.152}
SFO = {"icao_code": "KSFO", "iata_code": "SFO", "municipality": "San Francisco", "latitude": 37.6190, "longitude": -122.375}
PSP = {"icao_code": "KPSP", "iata_code": "PSP", "municipality": "Palm Springs", "latitude": 33.8297, "longitude": -116.507}
NRT = {"icao_code": "RJTT", "iata_code": "HND", "municipality": "Tokyo", "latitude": 35.5523, "longitude": 139.7798}
LAX2 = LAX


class RouteDisagreementAndCorridor(unittest.TestCase):
    call = RoutePositionCheck.call
    assertNoCoords = RoutePositionCheck.assertNoCoords

    def test_asa588_southbound_over_northern_california_is_portland_to_palm_springs(self):
        # Keith, Dec 28 2026: ASA588 left Portland for Palm Springs, but the card said Las Vegas.
        # adsbdb's stale KLAS->KSFO lies ~198 NM off its own leg; hexdb's KPDX->KPSP fits.
        standing = {"_airports": [
            {"icao": "KPDX", "iata": "PDX", "location": "Portland", "lat": 45.5887, "lon": -122.598},
            {"icao": "KPDX", "iata": "PDX", "location": "Portland", "lat": 45.5887, "lon": -122.598}]}
        _, data, _ = self.call(
            {"callsign": ["ASA588"], "lat": ["40.764816"], "lon": ["-121.069702"], "track": ["175.52"]},
            primary=adsbdb(LAS, SFO),
            hexdb={"route": "KPDX-KPSP"},
            standing=standing,
            airports={"kpdx": PDX, "kpsp": PSP})
        self.assertEqual(data["origin"]["icao_code"], "KPDX")
        self.assertEqual(data["destination"]["icao_code"], "KPSP")
        self.assertEqual(data["airline"], "Alaska Airlines")
        self.assertEqual(data["route_check"], "position-verified")
        self.assertNoCoords(data)

    def test_stale_primary_alone_is_rejected_not_shown(self):
        _, data, _ = self.call(
            {"callsign": ["ASA588"], "lat": ["40.764816"], "lon": ["-121.069702"], "track": ["175.52"]},
            primary=adsbdb(LAS, SFO))
        self.assertIsNone(data["origin"])
        self.assertIsNone(data["destination"])
        self.assertEqual(data["airline"], "Alaska Airlines")
        self.assertEqual(data["route_check"], "rejected")

    def test_better_matching_later_source_wins_when_both_are_plausible(self):
        # Both legs can pass a loose check; the one the aircraft is actually flying wins.
        _, data, _ = self.call(
            {"callsign": ["ASA588"], "lat": ["40.764816"], "lon": ["-121.069702"], "track": ["175.52"]},
            primary=adsbdb(LAS, SFO),
            hexdb={"route": "KPDX-KPSP"},
            airports={"kpdx": PDX, "kpsp": PSP})
        self.assertEqual(data["origin"]["icao_code"], "KPDX")
        self.assertEqual(data["destination"]["icao_code"], "KPSP")
        self.assertEqual(data["source"], "hexdb.io")
        self.assertEqual(data["airline"], "Alaska Airlines")

    def test_normal_eastbound_portland_to_new_york_still_shown(self):
        _, data, _ = self.call(
            {"callsign": ["ASA123"], "lat": ["46.5"], "lon": ["-110.0"], "track": ["080"]},
            primary=adsbdb(PDX, JFK))
        self.assertEqual(data["origin"]["icao_code"], "KPDX")
        self.assertEqual(data["destination"]["icao_code"], "KJFK")

    def test_departure_turn_near_origin_is_kept(self):
        # Just departed Portland, heading north on the departure before turning east.
        _, data, _ = self.call(
            {"callsign": ["ASA123"], "lat": ["45.75"], "lon": ["-122.60"], "track": ["010"]},
            primary=adsbdb(PDX, JFK))
        self.assertEqual(data["destination"]["icao_code"], "KJFK")

    def test_dateline_route_tokyo_to_los_angeles_is_kept(self):
        # Mid-Pacific, eastbound, crossing the dateline.
        _, data, _ = self.call(
            {"callsign": ["JAL62"], "lat": ["47.7192"], "lon": ["-173.0632"], "track": ["088"]},
            primary=adsbdb(NRT, LAX, "Japan Airlines"))
        self.assertEqual(data["origin"]["icao_code"], "RJTT")
        self.assertEqual(data["destination"]["icao_code"], "KLAX")
        self.assertEqual(data["route_check"], "position-verified")
