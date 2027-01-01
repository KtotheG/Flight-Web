"""Airport K-designator translation (Keith: departures/arrivals listed as bare K codes)."""
import json
import pathlib
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import server  # noqa: E402

COORDS = {
    "KPDX": (45.5887, -122.5975), "KJFK": (40.6398, -73.7789), "KTUS": (32.1161, -110.941),
    "KPHX": (33.4343, -112.0116), "KSDL": (33.6229, -111.911), "KRYN": (32.1422, -111.175),
    "KFFZ": (33.4608, -111.728), "KDVT": (33.6883, -112.0825), "KLAX": (33.9425, -118.4081),
    "EGLL": (51.4706, -0.4619), "CYYZ": (43.6772, -79.6306),
}


def adsbdb(origin, dest, airline="American Airlines"):
    return {"response": {"flightroute": {"airline": {"name": airline}, "origin": origin, "destination": dest}}}


class RouteAirportNames(unittest.TestCase):
    def call(self, params, primary=None, hexdb=None, standing=None):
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
                code = url.rsplit("/", 1)[-1].upper()
                if code not in COORDS:
                    raise server.Bad("upstream", 404, "HTTP 404")
                lat, lon = COORDS[code]
                return 200, "application/json", json.dumps({"latitude": lat, "longitude": lon}).encode()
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
        return status, json.loads(body)

    def assertAirport(self, ap, city, region, name, icao):
        self.assertIsInstance(ap, dict)
        self.assertEqual(ap.get("municipality"), city, ap)
        self.assertEqual(ap.get("region"), region, ap)
        self.assertEqual(ap.get("name"), name, ap)
        self.assertEqual(ap.get("icao_code"), icao, ap)
        self.assertNotIn("latitude", ap)
        self.assertNotIn("longitude", ap)

    def test_bundled_ourairports_extract_loads(self):
        db = server._route_airport_db()
        self.assertGreater(len(db["C"]), 50000)
        self.assertIn("KTUS", db["C"])

    def test_hexdb_raw_icao_pair_major_airports(self):
        status, data = self.call({"callsign": ["ASA123"]}, hexdb={"route": "KPDX-KJFK"})
        self.assertEqual(status, 200)
        self.assertEqual(data["source"], "hexdb.io")
        self.assertAirport(data["origin"], "Portland", "OR", "Portland International Airport", "KPDX")
        self.assertAirport(data["destination"], "New York", "NY", "John F. Kennedy International Airport", "KJFK")

    def test_hexdb_raw_icao_pair_tucson_phoenix(self):
        _, data = self.call({"callsign": ["ASH7"]}, hexdb={"route": "KTUS-KPHX"})
        self.assertAirport(data["origin"], "Tucson", "AZ", "Tucson International Airport", "KTUS")
        self.assertAirport(data["destination"], "Phoenix", "AZ", "Phoenix Sky Harbor International Airport", "KPHX")

    def test_hexdb_smaller_regional_k_airports(self):
        for a, b, ea, eb in (
            ("KSDL", "KDVT", ("Scottsdale", "AZ", "Scottsdale Airport"), ("Phoenix", "AZ", "Phoenix Deer Valley Airport")),
            ("KRYN", "KFFZ", ("Tucson", "AZ", "Ryan Field"), ("Mesa", "AZ", "Falcon Field")),
        ):
            _, data = self.call({"callsign": ["ASH7"]}, hexdb={"route": a + "-" + b})
            self.assertAirport(data["origin"], *ea, a)
            self.assertAirport(data["destination"], *eb, b)

    def test_hexdb_with_position_check_still_enriched(self):
        # Eastbound over Arizona from Tucson toward... use DVT -> SDL? Use KTUS-KPHX westbound over... 
        _, data = self.call({"callsign": ["ASH7"], "lat": ["32.9"], "lon": ["-111.5"], "track": ["315"]},
                            hexdb={"route": "KTUS-KPHX"})
        self.assertEqual(data.get("route_check"), "position-verified", data)
        self.assertAirport(data["origin"], "Tucson", "AZ", "Tucson International Airport", "KTUS")
        self.assertAirport(data["destination"], "Phoenix", "AZ", "Phoenix Sky Harbor International Airport", "KPHX")

    def test_adsbdb_partial_missing_municipality_region_or_name(self):
        origin = {"icao_code": "KSDL", "latitude": 33.6229, "longitude": -111.911, "name": "Scottsdale Airport"}
        dest = {"icao_code": "KLAX", "iata_code": "LAX", "municipality": "Los Angeles",
                "latitude": 33.9425, "longitude": -118.4081}
        _, data = self.call({"callsign": ["AAL1"]}, primary=adsbdb(origin, dest))
        self.assertAirport(data["origin"], "Scottsdale", "AZ", "Scottsdale Airport", "KSDL")
        self.assertAirport(data["destination"], "Los Angeles", "CA", "Los Angeles International Airport", "KLAX")

    def test_adsbdb_complete_city_and_name_gets_state(self):
        origin = {"icao_code": "KTUS", "iata_code": "TUS", "municipality": "Tucson", "name": "Tucson International Airport",
                  "latitude": 32.1161, "longitude": -110.941}
        dest = {"icao_code": "KPHX", "iata_code": "PHX", "municipality": "Phoenix",
                "name": "Phoenix Sky Harbor International Airport", "latitude": 33.4343, "longitude": -112.0116}
        _, data = self.call({"callsign": ["AAL2"]}, primary=adsbdb(origin, dest))
        self.assertEqual(data["origin"]["region"], "AZ")
        self.assertEqual(data["destination"]["region"], "AZ")
        self.assertEqual(data["origin"]["municipality"], "Tucson")

    def test_international_icao(self):
        _, data = self.call({"callsign": ["BAW1"]}, hexdb={"route": "EGLL-CYYZ"})
        self.assertAirport(data["origin"], "London", "GB", "London Heathrow Airport", "EGLL")
        self.assertAirport(data["destination"], "Toronto", "ON", "Toronto Pearson International Airport", "CYYZ")

    def test_iata_only_endpoint(self):
        _, data = self.call({"callsign": ["ASH7"]}, hexdb={"route": "TUS-PHX"})
        self.assertEqual(data["origin"].get("municipality"), "Tucson", data)
        self.assertEqual(data["origin"].get("region"), "AZ", data)
        self.assertEqual(data["destination"].get("name"), "Phoenix Sky Harbor International Airport", data)

    def test_unknown_code_is_left_alone_not_fabricated(self):
        _, data = self.call({"callsign": ["ASH7"]}, hexdb={"route": "ZZZZ-KTUS"})
        self.assertEqual(data["origin"], {"icao_code": "ZZZZ"})
        self.assertEqual(data["destination"]["municipality"], "Tucson")

    def test_standing_data_candidate_gets_state(self):
        standing = {"airport_codes": "KTUS-KPHX", "_airports": [
            {"icao": "KTUS", "iata": "TUS", "location": "Tucson", "name": "Tucson International Airport",
             "lat": 32.1161, "lon": -110.941},
            {"icao": "KPHX", "iata": "PHX", "location": "Phoenix", "name": "Phoenix Sky Harbor International Airport",
             "lat": 33.4343, "lon": -112.0116}]}
        _, data = self.call({"callsign": ["ASH7"], "lat": ["32.9"], "lon": ["-111.5"], "track": ["315"]},
                            standing=standing)
        self.assertEqual(data["source"], "vrs-standing-data.adsb.lol", data)
        self.assertEqual(data["origin"]["region"], "AZ")
        self.assertEqual(data["destination"]["region"], "AZ")

    def test_rejected_route_stays_rejected_and_hidden(self):
        pdx = {"icao_code": "KPDX", "iata_code": "PDX", "municipality": "Portland", "latitude": 45.5887, "longitude": -122.5975}
        jfk = {"icao_code": "KJFK", "iata_code": "JFK", "municipality": "New York", "latitude": 40.6398, "longitude": -73.7789}
        _, data = self.call({"callsign": ["ASA123"], "lat": ["32.2"], "lon": ["-110.9"], "track": ["270"]},
                            primary=adsbdb(pdx, jfk, "Alaska Airlines"))
        self.assertIsNone(data["origin"])
        self.assertIsNone(data["destination"])
        self.assertEqual(data["route_check"], "rejected")
        self.assertEqual(data["airline"], "Alaska Airlines")

    def test_valid_position_route_kept(self):
        pdx = {"icao_code": "KPDX", "iata_code": "PDX", "municipality": "Portland", "latitude": 45.5887, "longitude": -122.5975}
        jfk = {"icao_code": "KJFK", "iata_code": "JFK", "municipality": "New York", "latitude": 40.6398, "longitude": -73.7789}
        _, data = self.call({"callsign": ["ASA123"], "lat": ["46.5"], "lon": ["-110.0"], "track": ["080"]},
                            primary=adsbdb(pdx, jfk, "Alaska Airlines"))
        self.assertEqual(data["route_check"], "position-verified")
        self.assertAirport(data["origin"], "Portland", "OR", "Portland International Airport", "KPDX")
        self.assertAirport(data["destination"], "New York", "NY", "John F. Kennedy International Airport", "KJFK")

    def test_name_only_endpoint_unchanged(self):
        self.assertEqual(server._route_enrich_airport({"name": "San Francisco International Airport"}),
                         {"name": "San Francisco International Airport"})


if __name__ == "__main__":
    unittest.main()
