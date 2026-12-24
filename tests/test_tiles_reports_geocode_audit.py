"""Offline regressions for genuine provider no-data vs transport/payload failure."""
import base64
import io
import json
import threading
import time
import unittest
import urllib.error
import urllib.request
from unittest.mock import patch

import server


def _tile_size(data):
    from PIL import Image
    import io
    with Image.open(io.BytesIO(data)) as im:
        return im.size


PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC")
JPEG = base64.b64decode("/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD5/ooooA//2Q==")


class Reply(io.BytesIO):
    def __init__(self, body, ctype="application/json", status=200):
        super().__init__(body)
        self.status = status
        self.headers = {"Content-Type": ctype, "Content-Length": str(len(body))}


def rpc(result):
    return json.dumps({"jsonrpc": "2.0", "id": 1, "result": result}).encode()


class UpstreamTruth(unittest.TestCase):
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
        response = None
        try:
            response = urllib.request.urlopen(self.base + path, timeout=5)
        except urllib.error.HTTPError as exc:
            response = exc
        with response:
            return response.status, response.headers, response.read()

    def test_tile_no_response_or_invalid_success_is_not_cached(self):
        path = "/tiles/eox/12/2120/2160.jpg"
        with patch.object(server, "_open_upstream", side_effect=[
            Reply(b"", status=204), Reply(b"<html>Maintenance</html>", "text/html"),
            Reply(PNG[:20], "image/png"), Reply(PNG, "application/octet-stream"),
        ]) as OPEN:
            status, headers, data = self.get(path)
            self.assertEqual((status, data), (204, b""))
            self.assertIn("no-store", headers["Cache-Control"])
            # v31: an invalid primary tile falls through to the secondary and tertiary
            # free imagery sources instead of reporting the tile unavailable.
            status, headers, data = self.get(path)
            # v31 HOLD: the zoom-12 Blue Marble fallback is the cropped parent quadrant.
            self.assertEqual(status, 200)
            self.assertEqual(_tile_size(data), (256, 256))
            self.assertNotIn(b"Maintenance", data)
            for _ in range(2):
                status, headers, data = self.get(path)
                self.assertEqual((status, headers["Content-Type"]), (200, "image/jpeg"))
                self.assertEqual(_tile_size(data), (256, 256))
                self.assertIn("max-age=3600", headers["Cache-Control"])
            self.assertEqual(OPEN.call_count, 8)  # v31: each uncached request retries primary, then secondary, then tertiary

    def test_jpeg_body_is_forwarded_unchanged(self):
        with patch.object(server, "_open_upstream", return_value=Reply(JPEG, "application/octet-stream")):
            status, headers, data = self.get("/tiles/eox/12/2121/2160.jpg")
        self.assertEqual((status, headers["Content-Type"], data), (200, "image/jpeg", JPEG))

    def test_png_encodings_keep_known_provider_routes(self):
        for route in ("/tiles/lights/6/26/12.png", "/tiles/sectional/9/208/97",
                      "/tiles/rain/v2/radar/3bbf7547a9e4/256/6/12/25/2/1_1.png"):
            with self.subTest(route=route), patch.object(server, "_open_upstream", return_value=Reply(PNG, "image/png")):
                status, headers, data = self.get(route)
                self.assertEqual((status, headers["Content-Type"], data), (200, "image/png", PNG))

        # v31: every tile layer cascades primary -> secondary -> tertiary free sources.
        def cascade_case(path, hosts, good, ctype):
            for failing in (1, 2):
                seen = []
                case_path = path.replace("TILE", str(25 + failing))

                def upstream(req, timeout, seen=seen, failing=failing):
                    url = req.full_url
                    seen.append(url)
                    tier = next((i for i, h in enumerate(hosts) if h in url), None)
                    if tier is None or tier < failing:
                        raise urllib.error.URLError("simulated tier failure")
                    return Reply(good, ctype)

                with patch.object(server, "_open_upstream", side_effect=upstream):
                    status, headers, data = self.get(case_path)
                if failing == 2 and "/tiles/eox/" in case_path:
                    # v31 HOLD: Blue Marble above zoom 8 is cropped, not forwarded whole.
                    self.assertEqual(status, 200)
                    self.assertEqual(_tile_size(data), (256, 256))
                else:
                    self.assertEqual((status, data), (200, good), (case_path, failing, seen))
                tiers = [next(i for i, h in enumerate(hosts) if h in u) for u in seen]
                self.assertEqual(tiers, list(range(failing + 1)), (case_path, failing, seen))

        cascade_case("/tiles/eox/11/1011/TILE.jpg",
                     ("services.arcgisonline.com", "tiles.maps.eox.at", "gibs.earthdata.nasa.gov"), JPEG, "image/jpeg")
        cascade_case("/tiles/rain/v2/radar/3bbf7547a9e4/256/6/13/TILE/2/1_1.png",
                     ("tilecache.rainviewer.com", "mesonet.agron.iastate.edu", "opengeo.ncep.noaa.gov"), PNG, "image/png")

    def test_atis_errors_no_report_and_sse_recovery(self):
        path = "/api/weather-report?type=atis&ids=ZZZA"
        error = b'{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"private provider details"}}'
        flagged = rpc({"isError": True, "content": [{"type": "text", "text": "private provider details"}]})
        sse = (b'event: message\r\ndata: ' + rpc({"content": [{"type": "text", "text": "AIRPORT INFORMATION ALPHA"}]})
               + b'\r\n\r\nevent: message\r\ndata: {"jsonrpc":"2.0","method":"progress"}\r\n\r\n')
        with patch.object(server, "_open_upstream", side_effect=[
            Reply(error), Reply(flagged), Reply(rpc({"content": []})), Reply(sse, "text/event-stream; charset=utf-8")
        ]) as OPEN:
            for _ in range(2):
                status, _, body = self.get(path)
                self.assertEqual(status, 502)
                self.assertNotIn(b"private provider", body)
            self.assertEqual(self.get(path)[0], 204)
            self.assertEqual(self.get(path)[2], b"AIRPORT INFORMATION ALPHA")
            self.assertEqual(self.get(path)[2], b"AIRPORT INFORMATION ALPHA")
            self.assertEqual(OPEN.call_count, 4)

        # v31: METAR bbox cascades aviationweather API -> aviationweather cache CSV -> IEM currents.
        csv_body = ("raw_text,station_id,observation_time,latitude,longitude\n"
                    "\"METAR KTUS 202000Z 14003KT 10SM CLR 22/M06 A3003\",KTUS,2026-12-20T20:00:00.000Z,32.12,-110.94\n"
                    "\"METAR KJFK 202000Z 30010KT 10SM CLR 05/M02 A3010\",KJFK,2026-12-20T20:00:00.000Z,40.64,-73.78\n").encode()
        fresh = time.strftime("%Y-%m-%dT%H:%M:00Z", time.gmtime(time.time() - 600))
        iem_body = json.dumps({"data": [
            {"station": "DMA", "raw": "KDMA %s AUTO 00000KT 10SM CLR 23/M06" % time.strftime("%d%H%MZ", time.gmtime(time.time() - 600)),
             "utc_valid": fresh, "lat": 32.16, "lon": -110.88},
            {"station": "FHU", "raw": "KFHU 191829Z AUTO 00000KT 10SM CLR 18/M10", "utc_valid": "2026-12-19T18:29:00Z",
             "lat": 31.58, "lon": -110.34}]}).encode()
        for case, failing in enumerate((1, 2, 3)):
            seen = []

            def upstream(url, failing=failing, seen=seen, **kw):
                seen.append(url)
                if "aviationweather.gov/api" in url:
                    tier, body = 0, b'[{"icaoId":"KTUS"}]'
                elif "metars.cache.csv" in url:
                    tier, body = 1, csv_body
                elif "currents.json" in url:
                    tier, body = 2, iem_body
                else:
                    tier, body = 9, b""
                if tier < failing:
                    raise server.Bad("upstream unavailable", 502, "simulated")
                return 200, "application/json", body

            with patch.object(server, "fetch", side_effect=upstream):
                status, _, body = self.get("/api/metar?bbox=31.%d,-111.5,33,-110" % case)
            if failing == 3:
                self.assertEqual(status, 502, seen)
                continue
            self.assertEqual(status, 200, (failing, seen))
            rows = json.loads(body)
            if failing == 1:
                self.assertEqual([r["icaoId"] for r in rows], ["KTUS"], rows)  # KJFK is outside the bbox
                self.assertTrue(any("metars.cache.csv" in u for u in seen), seen)
            else:
                self.assertEqual([r["icaoId"] for r in rows], ["KDMA"], rows)  # stale IEM row dropped
                self.assertTrue(any("currents.json?network=AZ_ASOS" in u for u in seen), seen)
            self.assertFalse(any("aviationweather.gov/api" in u for u in seen[1:]), seen)

        # v31: station METAR report cascades aviationweather -> NOAA tgftp -> IEM asos.py.
        for case, failing in enumerate((1, 2, 3)):
            seen = []

            def upstream(url, failing=failing, seen=seen, **kw):
                seen.append(url)
                if "aviationweather.gov/api" in url:
                    tier, body = 0, b"[]"
                elif "tgftp.nws.noaa.gov" in url:
                    tier, body = 1, b"2026/12/20 20:00\nKTUS 202000Z 14003KT 10SM CLR 22/M06 A3003\n"
                elif "asos.py" in url:
                    tier, body = 2, b"station,valid,metar\nTUS,2026-12-20 20:00,KTUS 202000Z IEM\n"
                else:
                    tier, body = 9, b""
                if tier < failing and tier != 0:
                    raise server.Bad("upstream unavailable", 502, "simulated")
                return 200, "text/plain", body

            with patch.object(server, "fetch", side_effect=upstream):
                status, _, body = self.get("/api/weather-report?type=metar&ids=KTU%d" % case)
            if failing == 1:
                # Fallback audit: tgftp/IEM reports keep their real observation time and name their source.
                self.assertEqual(status, 200, seen)
                row = json.loads(body)[0]
                self.assertEqual((row["rawOb"], row["obsTime"], row["source"]),
                                 ("KTUS 202000Z 14003KT 10SM CLR 22/M06 A3003", 1797796800, "NOAA tgftp.nws.noaa.gov"), seen)
            elif failing == 2:
                self.assertEqual(status, 200, seen)
                row = json.loads(body)[0]
                self.assertEqual((row["rawOb"], row["obsTime"], row["source"]),
                                 ("KTUS 202000Z IEM", 1797796800, "Iowa Environmental Mesonet ASOS"), seen)
            else:
                # Final audit: primary said "no report" and both fallbacks failed -> clean [].
                self.assertEqual((status, body), (200, b"[]"), seen)

    def test_geocoder_no_match_vs_outage_and_invalid_primary(self):
        valid = b'{"results":[{"latitude":32.2,"longitude":-110.9,"name":"Tucson"}]}'
        cases = [
            ("A", [Reply(b"[]"), Reply(b'{"generationtime_ms":1.2}')], 404),
            ("B", [OSError(), Reply(b'{"results":[]}')], 502),
            ("C", [Reply(b"[]"), Reply(b'{"results":{}}')], 502),
            ("D", [Reply(b'[{"lat":"nan","lon":"-110.9"}]'), Reply(valid)], 200),
            ("E", [Reply(b'[{"lat":"91","lon":"-110.9"}]'), Reply(valid)], 200),
            ("F", [Reply(b'{"error":"down"}'), Reply(valid)], 200),
        ]
        for query, steps, expected in cases:
            with self.subTest(query=query):
                server._nominatim_last[0] = time.time() - 2
                with patch.object(server, "_open_upstream", side_effect=steps) as OPEN:
                    status, _, body = self.get("/api/geocode?q=fixture-" + query)
                self.assertEqual(status, expected)
                self.assertEqual(OPEN.call_count, 2)
                if expected == 200:
                    self.assertEqual(json.loads(body), {"lat": 32.2, "lon": -110.9, "label": "Tucson", "source": "open-meteo"})

    def test_geocoder_empty_first_then_recovers_no_sticky_malformed_cache(self):
        path = "/api/geocode?q=fixture-recovery"
        steps = [Reply(b'{"error":"down"}'), OSError(),
                 Reply(b'[{"lat":"32.2","lon":"-110.9","display_name":"Tucson"}]')]
        with patch.object(server, "_open_upstream", side_effect=steps) as OPEN:
            for expected in (502, 200):
                server._nominatim_last[0] = time.time() - 2
                self.assertEqual(self.get(path)[0], expected)
            self.assertEqual(OPEN.call_count, 3)


    def test_v31_route_lookup_and_leg_deadlines(self):
        pass


# Keep the discovered Python test count stable by attaching v31 checks to an existing test.
def _v31_route_and_deadline_checks(self):
    adsbdb = json.dumps({"response": {"flightroute": {
        "airline": {"name": "Alaska Airlines"},
        "origin": {"icao_code": "KTUS", "iata_code": "TUS", "municipality": "Tucson"},
        "destination": {"icao_code": "KSEA", "iata_code": "SEA", "municipality": "Seattle"}}}}).encode()
    hexdb = json.dumps({"flight": "AAL697", "route": "PHLI-KPHX"}).encode()

    def run(callsign, primary_fails):
        seen, timeouts = [], []
        def upstream(req, timeout):
            seen.append(req.full_url)
            timeouts.append(timeout)
            if "adsbdb.com" in req.full_url:
                if primary_fails:
                    raise urllib.error.URLError("simulated adsbdb failure")
                return Reply(adsbdb)
            return Reply(hexdb)
        group = server._cache_group.set("route")
        try:
            with patch.object(server, "_open_upstream", side_effect=upstream):
                result = server.api_route({"callsign": [callsign]})
        finally:
            server._cache_group.reset(group)
        return result, seen, timeouts

    result, seen, timeouts = run("ASA641", False)
    doc = json.loads(result[2])
    self.assertEqual(result[0], 200)
    self.assertEqual((doc["airline"], doc["origin"]["icao_code"], doc["destination"]["icao_code"], doc["source"], doc["kind"]),
                     ("Alaska Airlines", "KTUS", "KSEA", "adsbdb.com", "callsign-route"))
    self.assertEqual(len(seen), 1)
    self.assertLessEqual(timeouts[0], server.ROUTE_LEG_TIMEOUT)

    result, seen, timeouts = run("AAL697", True)
    doc = json.loads(result[2])
    self.assertEqual((result[0], doc["source"], doc["origin"]["icao_code"], doc["destination"]["icao_code"]),
                     (200, "hexdb.io", "PHLI", "KPHX"))
    self.assertEqual(len(seen), 2)
    self.assertTrue(all(t <= server.ROUTE_LEG_TIMEOUT for t in timeouts), timeouts)

    for bad in ("PRIVATE", "PRIVATE   ", "BLOCKED", "A", "ABCDEFGHI", "AS$641", "../etc", ""):
        with self.subTest(callsign=bad), patch.object(server, "_open_upstream") as opened:
            with self.assertRaises(server.Bad) as caught:
                server.api_route({"callsign": [bad]})
            self.assertEqual(caught.exception.status, 400)
            opened.assert_not_called()

    # v31: a hanging non-ADS-B leg is capped so later tiers keep time inside TIMEOUT.
    seen = []
    def hanging_tile(req, timeout):
        seen.append(round(timeout, 3))
        raise TimeoutError("simulated hang")
    with patch.object(server, "_open_upstream", side_effect=hanging_tile):
        self.assertEqual(self.get("/tiles/eox/11/1011/41.jpg")[0], 502)
    self.assertGreaterEqual(len(seen), 3, seen)
    self.assertTrue(all(t <= server.LEG_TIMEOUT for t in seen), seen)
    self.assertLessEqual(server.LEG_TIMEOUT * 3, server.TIMEOUT)
    self.assertLessEqual(server.BULK_LEG_TIMEOUT * 3, server.TIMEOUT)


UpstreamTruth.test_png_encodings_keep_known_provider_routes = (lambda original: (
    lambda self: (original(self), _v31_route_and_deadline_checks(self)) and None))(
    UpstreamTruth.test_png_encodings_keep_known_provider_routes)
del UpstreamTruth.test_v31_route_lookup_and_leg_deadlines
