"""Satellite photo upgrade: Esri World Imagery is the primary source, EOX Sentinel-2 the
secondary, NASA Blue Marble the tertiary, and the ?v=esri1 cache-bust is accepted only on photo tiles."""
import threading
import unittest
import urllib.error
import urllib.request
from unittest.mock import patch

import server
import tile_sources
try:
    from test_tiles_reports_geocode_audit import JPEG, Reply
except ImportError:  # invoked as tests.test_esri_primary_imagery from the repo root
    from tests.test_tiles_reports_geocode_audit import JPEG, Reply


class EsriPrimaryImagery(unittest.TestCase):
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
        cls.worker.join(timeout=2)

    def get(self, path):
        try:
            response = urllib.request.urlopen(self.base + path, timeout=5)
        except urllib.error.HTTPError as exc:
            response = exc
        with response:
            return response.status, response.read()

    def test_chain_order_is_esri_then_eox_then_blue_marble(self):
        chain = tile_sources.eox_chain(14, 6646, 3136)
        self.assertEqual([name for name, _ in chain],
                         ["arcgis-world-imagery", "eox-s2cloudless", "gibs-blue-marble"])
        self.assertEqual(chain[0][1],
                         "https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/14/6646/3136")
        self.assertIn("tiles.maps.eox.at", chain[1][1])

    def test_healthy_photo_tile_is_fetched_from_esri_first(self):
        seen = []

        def upstream(req, timeout):
            seen.append(req.full_url)
            return Reply(JPEG, "image/jpeg")

        with patch.object(server, "_open_upstream", side_effect=upstream):
            self.assertEqual(self.get("/tiles/eox/14/6646/3136.jpg?v=esri1"), (200, JPEG))
        self.assertEqual(len(seen), 1, seen)
        self.assertIn("services.arcgisonline.com/ArcGIS/rest/services/World_Imagery", seen[0])

    def test_esri_failure_falls_back_to_eox(self):
        seen = []

        def upstream(req, timeout):
            seen.append(req.full_url)
            if "arcgisonline.com" in req.full_url:
                raise urllib.error.URLError("simulated Esri outage")
            return Reply(JPEG, "image/jpeg")

        with patch.object(server, "_open_upstream", side_effect=upstream):
            self.assertEqual(self.get("/tiles/eox/14/6647/3136.jpg?v=esri1"), (200, JPEG))
        self.assertEqual(len(seen), 2, seen)
        self.assertIn("arcgisonline.com", seen[0])
        self.assertIn("tiles.maps.eox.at", seen[1])

    def test_cache_bust_query_is_accepted_only_on_photo_tiles(self):
        with patch.object(server, "_open_upstream", return_value=Reply(JPEG, "image/jpeg")):
            self.assertEqual(self.get("/tiles/eox/14/6648/3136.jpg")[0], 200)
            self.assertEqual(self.get("/tiles/eox/14/6648/3136.jpg?v=esri1")[0], 200)
            for bad in ("/tiles/eox/14/6648/3136.jpg?v=esri2", "/tiles/eox/14/6648/3136.jpg?v=esri1&x=1",
                        "/tiles/eox/14/6648/3136.jpg?x=1", "/tiles/lights/6/26/12.png?v=esri1",
                        "/tiles/sectional/9/208/97?v=esri1"):
                with self.subTest(path=bad):
                    self.assertEqual(self.get(bad)[0], 400)


    def test_native_z18_z19_photo_tiles_are_served_from_esri(self):
        for z, y, x in ((18, 106336, 50176), (19, 212672, 100352)):
            seen = []

            def upstream(req, timeout, seen=seen):
                seen.append(req.full_url)
                return Reply(JPEG, "image/jpeg")

            with self.subTest(z=z), patch.object(server, "_open_upstream", side_effect=upstream):
                self.assertEqual(self.get("/tiles/eox/%d/%d/%d.jpg?v=esri1" % (z, y, x)), (200, JPEG))
                self.assertEqual(seen, ["https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/%d/%d/%d" % (z, y, x)])

    def test_z19_esri_failure_falls_back_to_eox_and_z20_is_rejected(self):
        seen = []

        def upstream(req, timeout):
            seen.append(req.full_url)
            if "arcgisonline.com" in req.full_url:
                raise urllib.error.URLError("simulated Esri outage")
            return Reply(JPEG, "image/jpeg")

        with patch.object(server, "_open_upstream", side_effect=upstream):
            self.assertEqual(self.get("/tiles/eox/19/212673/100352.jpg?v=esri1"), (200, JPEG))
        self.assertEqual(len(seen), 2, seen)
        self.assertIn("tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/19/212673/100352.jpg", seen[1])
        with patch.object(server, "_open_upstream", return_value=Reply(JPEG, "image/jpeg")):
            self.assertEqual(self.get("/tiles/eox/20/425344/200704.jpg?v=esri1")[0], 400)
            self.assertEqual(self.get("/tiles/eox/19/524288/100352.jpg?v=esri1")[0], 400)


if __name__ == "__main__":
    unittest.main()
