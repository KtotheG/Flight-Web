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
            status, headers, data = self.get(path)
            self.assertEqual(status, 502)
            self.assertIn("no-store", headers["Cache-Control"])
            self.assertNotIn(b"Maintenance", data)
            self.assertEqual(self.get(path)[0], 502)
            for _ in range(2):
                status, headers, data = self.get(path)
                self.assertEqual((status, headers["Content-Type"], data), (200, "image/png", PNG))
                self.assertIn("max-age=3600", headers["Cache-Control"])
            self.assertEqual(OPEN.call_count, 4)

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
