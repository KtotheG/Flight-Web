"""FC-74 tap-on-airport info: /api/airport aggregates free sources into clean display fields."""
import json
import pathlib
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1]))
import server  # noqa: E402

METAR = {
    "KTUS": [{"icaoId": "KTUS", "obsTime": 1798311180, "temp": 14.4, "dewp": -8.3, "wdir": 0, "wspd": 0, "visib": "10+",
              "altim": 1026.8, "rawOb": "METAR KTUS 261853Z 00000KT 10SM CLR 14/M08 A3032 RMK AO2", "cover": "CLR",
              "clouds": [], "fltCat": "VFR"}],
    "KPHX": [{"icaoId": "KPHX", "obsTime": 1798311060, "temp": 17, "dewp": -9, "wdir": 60, "wspd": 11, "visib": "10+",
              "altim": 1026.4, "rawOb": "METAR KPHX 261851Z 06011KT 10SM CLR 17/M09 A3031", "cover": "CLR",
              "clouds": [], "fltCat": "VFR"}],
    "KSDL": [{"icaoId": "KSDL", "obsTime": 1798311180, "rawOb": "KSDL 261853Z 21003KT 10SM CLR 16/M07 A3033 RMK AO2",
              "source": "NOAA tgftp.nws.noaa.gov"}],
    "KRYN": [{"icaoId": "KRYN", "obsTime": 1798310700, "temp": 16, "dewp": -9, "wdir": 60, "wspd": 5, "visib": "10+",
              "altim": 1026.2, "rawOb": "METAR KRYN 261845Z 06005KT 10SM CLR 16/M09 A3030", "cover": "CLR",
              "clouds": [], "fltCat": "VFR"}],
}
TAF = {
    "KTUS": [{"icaoId": "KTUS", "rawTAF": "TAF KTUS 261723Z 2618/2718 16006KT P6SM SKC",
              "fcsts": [{"timeFrom": 1798308000, "timeTo": 1798311600, "wdir": 160, "wspd": 6, "visib": "6+",
                         "clouds": [{"cover": "SKC"}]}]}],
    "KSDL": [{"icaoId": "KSDL", "rawTAF": "TAF KSDL 261720Z 2618/2718 VRB03KT P6SM SKC", "fcsts": []}],
    "KPHX": [{"icaoId": "KPHX", "rawTAF": "TAF KPHX 261720Z 2618/2724 09005KT P6SM SKC", "fcsts": []}],
}
ATIS = {"KPHX": "ATIS-OBSERVED 2026-12-26T19:31:15Z\nPHX ATIS INFO H 1851Z. 05011KT 10SM CLR 17/M09 A3031."}
AW = {"KTUS": [{"icaoId": "KTUS", "faaId": "TUS", "owner": "P", "tower": "T", "beacon": "B", "services": "S", "magdec": "09E"}]}


class AirportInfo(unittest.TestCase):
    def setUp(self):
        server._AIRPORT_INFO_CACHE.clear()

    def fake_report(self, fail=()):
        def api_report(p):
            kind, ids = p["type"][0], p["ids"][0]
            if kind in fail:
                raise server.Bad("report unavailable", 502, "all report sources unavailable")
            if kind == "metar":
                return 200, "application/json", json.dumps(METAR.get(ids, [])).encode()
            if kind == "taf":
                return 200, "application/json", json.dumps(TAF.get(ids, [])).encode()
            if kind == "atis":
                if ids in ATIS:
                    return 200, "text/plain; charset=utf-8", ATIS[ids].encode()
                return 204, "text/plain; charset=utf-8", b""
            raise AssertionError(kind)
        return api_report

    def fake_fetch(self, url, **kw):
        if "api/data/airport" in url:
            ids = url.split("ids=")[1].split("&")[0]
            return 200, "application/json", json.dumps(AW.get(ids, [])).encode()
        raise AssertionError("unexpected upstream " + url)

    def call(self, code, fail=()):
        with patch.object(server, "api_report", self.fake_report(fail)), patch.object(server, "fetch", self.fake_fetch):
            return server.api_airport({"code": [code]})

    def body(self, code, fail=()):
        status, ctype, body = self.call(code, fail)
        self.assertEqual(status, 200)
        self.assertEqual(ctype, "application/json")
        return json.loads(body)

    def assert_clean(self, obj, path=""):
        if isinstance(obj, dict):
            for k, v in obj.items():
                self.assert_clean(v, path + "." + k)
        elif isinstance(obj, list):
            for i, v in enumerate(obj):
                self.assert_clean(v, path + "[%d]" % i)
        elif isinstance(obj, str):
            self.assertNotIn(obj.strip(), ("{}", "[]", "null", "undefined", "None"), path)
            self.assertFalse(obj.strip().startswith("{"), path + " raw JSON leak: " + obj)

    def test_major_airport_ktus(self):
        d = self.body("KTUS")
        self.assertEqual(d["name"], "Tucson International Airport")
        self.assertEqual((d["city"], d["region"], d["iata"]), ("Tucson", "AZ", "TUS"))
        self.assertEqual(d["elevation_ft"], 2643)
        self.assertTrue(d["metar"]["available"])
        self.assertEqual(d["metar"]["category"], "VFR")
        self.assertEqual(d["metar"]["wind"], "Calm")
        self.assertEqual(d["metar"]["altimeter"], "30.32 inHg")
        self.assertIn("METAR KTUS", d["metar"]["raw"])
        self.assertTrue(d["taf"]["available"])
        self.assertTrue(d["taf"]["periods"])
        self.assertFalse(d["atis"]["available"])
        self.assertIn("Listen on ATIS 123.8 MHz", d["atis"]["note"])
        self.assertTrue(any(r["id"] == "12/30" and r["length_ft"] == 10996 for r in d["runways"]))
        types = [f["type"] for f in d["frequencies"]]
        for t in ("ATIS", "Tower", "Ground", "Clearance delivery", "Approach/Departure"):
            self.assertIn(t, types)
        labels = [s["label"] for s in d["supplemental"]]
        self.assertIn("Tower", labels)
        self.assertIn("Beacon", labels)
        self.assertTrue(all(l["url"].startswith("https://") for l in d["links"]))
        self.assert_clean(d)

    def test_kphx_live_datis(self):
        d = self.body("KPHX")
        self.assertTrue(d["atis"]["available"])
        self.assertIn("PHX ATIS INFO H", d["atis"]["text"])
        self.assertEqual(d["city"], "Phoenix")
        self.assert_clean(d)

    def test_small_fields_without_datis_or_taf(self):
        d = self.body("KRYN")
        self.assertEqual(d["name"], "Ryan Field")
        self.assertFalse(d["atis"]["available"])
        self.assertIn("does not publish FAA Digital ATIS", d["atis"]["note"])
        self.assertIn("AWOS 133.35", d["atis"]["note"])
        self.assertFalse(d["taf"]["available"])
        self.assertEqual(d["taf"]["note"], "KRYN does not publish a TAF.")
        self.assertTrue(d["metar"]["available"])
        self.assertEqual(len(d["runways"]), 3)
        self.assert_clean(d)

    def test_raw_only_fallback_metar_is_decoded(self):
        d = self.body("KSDL")
        m = d["metar"]
        self.assertTrue(m["available"])
        self.assertEqual(m["wind"], "210 deg at 3 kt")
        self.assertEqual(m["visibility"], "10 SM")
        self.assertEqual(m["sky"], "Clear")
        self.assertEqual(m["category"], "VFR")
        self.assertTrue(m["temperature"].startswith("16 C"))
        self.assert_clean(d)

    def test_iata_code_resolves(self):
        d = self.body("tus")
        self.assertEqual(d["code"], "KTUS")

    def test_invalid_codes_rejected(self):
        for bad in ("", "KT", "KTOOLONG", "../x", "KT US", "<b>", "KT-S"):
            with self.assertRaises(server.Bad) as cm:
                self.call(bad)
            self.assertEqual(cm.exception.status, 400, bad)
        with self.assertRaises(server.Bad):
            server.api_airport({})
        with self.assertRaises(server.Bad):
            server.api_airport({"code": ["KTUS"], "url": ["http://169.254.169.254/"]})

    def test_unknown_airport_404(self):
        status, _, body = self.call("ZZZZ")
        self.assertEqual(status, 404)
        self.assertEqual(json.loads(body), {"error": "airport unknown"})

    def test_upstream_failures_stay_clean(self):
        d = self.body("KTUS", fail=("metar", "taf", "atis"))
        self.assertFalse(d["metar"]["available"])
        self.assertEqual(d["metar"]["note"], "METAR temporarily unavailable.")
        self.assertEqual(d["taf"]["note"], "TAF temporarily unavailable.")
        self.assertFalse(d["atis"]["available"])
        self.assertTrue(d["runways"])
        self.assert_clean(d)

    def test_route_registered(self):
        self.assertIs(server.API_ROUTES["/api/airport"], server.api_airport)

    def test_http_route_has_cache_group(self):
        # The HTTP handler sets the cache group from the path; fetch() indexes the
        # per-group cache with it, so an unregistered group breaks every upstream leg.
        group = server._route_group("/api/airport")
        self.assertIn(group, server.CACHE_BUDGET)
        self.assertIn(group, server._cache)

    def test_cache_reuses_response(self):
        calls = []
        real = self.fake_report()

        def counting(p):
            calls.append(p["type"][0])
            return real(p)
        with patch.object(server, "api_report", counting), patch.object(server, "fetch", self.fake_fetch):
            server.api_airport({"code": ["KPHX"]})
            n = len(calls)
            server.api_airport({"code": ["KPHX"]})
            self.assertEqual(len(calls), n)


if __name__ == "__main__":
    unittest.main()
