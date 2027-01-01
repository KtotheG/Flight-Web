"""v31 fallback-audit regressions (Codex review on 6d0e2936 + independent audit).

1. photo/lights/radar tile cascades finish inside the browser's 8 s TILE_TIMEOUT_MS
2. MRMS precipitation tries the AWS source before listing the IEM archive
3. radar fallback tiles: short cache TTL + explicit fallback/unverified-time headers
4. GOES-18 source tracking: no redundant re-download, no mixed-satellite overwrite
5. METAR/TAF fallback keeps report time + real source, short CSV rows skipped,
   empty TAF stays "no report returned"
"""
import base64
import json
import re
import threading
import time
import unittest
import urllib.error
import urllib.request
from dataclasses import dataclass


@dataclass
class FakeFrame:
    stamp: int
    source: str = "GOES-19"
from unittest.mock import patch

import server
import observed_cloud as cloud
import observed_precip as precip

PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC")
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 16 + b"\xff\xda\x00\x08" + b"\x00" * 8 + b"\xff\xd9"


class Reply:
    def __init__(self, body, ctype="image/png", status=200):
        import io
        self._buf = io.BytesIO(body)
        self.status = status
        self.headers = {"Content-Type": ctype, "Content-Length": str(len(body))}

    def read1(self, n):
        return self._buf.read(n)

    read = read1

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def close(self):
        pass


class ServerCase(unittest.TestCase):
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
            response = urllib.request.urlopen(self.base + path, timeout=20)
        except urllib.error.HTTPError as exc:
            response = exc
        with response:
            return response.status, response.headers, response.read()


def browser_tile_timeout():
    text = open(server.WEB_ROOT + "/app.js", encoding="utf-8").read()
    return int(re.search(r"TILE_TIMEOUT_MS\s*=\s*(\d+)", text).group(1)) / 1000


class TileCascadeBudget(ServerCase):
    def test_budget_constants_fit_browser_tile_timeout(self):
        limit = browser_tile_timeout()
        self.assertEqual(limit, 8)
        self.assertLessEqual(3 * server.TILE_LEG_TIMEOUT, server.TILE_CASCADE_BUDGET)
        self.assertLess(server.TILE_CASCADE_BUDGET, limit - 0.5)

    def _hanging_cascade(self, path, hosts, good_host, body, ctype):
        """Each failing tier hangs until its own deadline; record leg budgets and total time."""
        legs = []

        def upstream(req, timeout):
            url = req.full_url
            deadline = server._request_deadline.get()
            legs.append((url, None if deadline is None else deadline - time.monotonic()))
            if good_host in url:
                return Reply(body, ctype)
            # Hang for the whole leg budget the server granted this request.
            time.sleep(max(0.0, min(timeout, deadline - time.monotonic())) if deadline else timeout)
            raise urllib.error.URLError("simulated hang")

        start = time.monotonic()
        with patch.object(server, "_open_upstream", side_effect=upstream):
            status, headers, data = self.get(path)
        return status, data, legs, time.monotonic() - start

    def test_photo_third_source_arrives_before_browser_timeout(self):
        status, data, legs, elapsed = self._hanging_cascade(
            "/tiles/eox/6/11/21.jpg", None, "gibs.earthdata.nasa.gov", JPEG, "image/jpeg")
        self.assertEqual(status, 200, legs)
        self.assertEqual(len(legs), 3, legs)
        for url, budget in legs:
            self.assertIsNotNone(budget, url)
            self.assertLessEqual(budget, server.TILE_LEG_TIMEOUT + 0.05, (url, budget))
        self.assertLess(elapsed, browser_tile_timeout() - 0.5, (elapsed, legs))

    def test_radar_third_source_arrives_before_browser_timeout(self):
        status, data, legs, elapsed = self._hanging_cascade(
            "/tiles/rain/v2/radar/3bbf7547a9f1/256/6/12/41/2/1_1.png", None, "opengeo.ncep.noaa.gov", PNG, "image/png")
        self.assertEqual((status, data), (200, PNG), legs)
        self.assertEqual(len(legs), 3, legs)
        self.assertLess(elapsed, browser_tile_timeout() - 0.5, (elapsed, legs))

    def test_lights_cascade_bounded(self):
        status, data, legs, elapsed = self._hanging_cascade(
            "/tiles/lights/6/26/12.png", None, "2012-01-01", PNG, "image/png")
        self.assertEqual(status, 200, legs)
        self.assertLess(elapsed, browser_tile_timeout() - 0.5, (elapsed, legs))


class MrmsOrder(ServerCase):
    def test_aws_download_precedes_iem_listing(self):
        day = time.gmtime()
        aws_key = "CONUS/PrecipRate_00.00/%s/MRMS_PrecipRate_00.00_%s.grib2.gz" % (
            time.strftime("%Y%m%d", day), time.strftime("%Y%m%d-%H%M%S", day))
        seen = []

        def fetch(url, **kw):
            seen.append(url)
            if "mrms.ncep.noaa.gov" in url:
                raise server.Bad("upstream unavailable", 502, "primary down")
            if "noaa-mrms-pds" in url and "list-type" in url:
                return 200, "application/xml", ("<ListBucketResult><Key>%s</Key></ListBucketResult>" % aws_key).encode()
            if "noaa-mrms-pds" in url:
                return 200, "application/octet-stream", b"aws-payload"
            if "mtarchive" in url:
                raise AssertionError("IEM listed before AWS download: %r" % seen)
            raise AssertionError(url)

        errors = []
        got = []
        with patch.object(server, "fetch", side_effect=fetch):
            for url in server._lazy_mrms_sources(errors):
                got.append(url)
                if "mrms.ncep.noaa.gov" in url:
                    continue
                break  # AWS download succeeds: stop, as read_mrms does
        self.assertIn("noaa-mrms-pds.s3.amazonaws.com/" + aws_key, got[-1])
        self.assertFalse(any("mtarchive" in u for u in seen), seen)

    def test_iem_listed_only_after_aws_fails(self):
        seen = []

        def fetch(url, **kw):
            seen.append(url)
            if "mrms.ncep.noaa.gov" in url:
                return 502, "", b""
            if "noaa-mrms-pds" in url and "list-type" in url:
                return 200, "application/xml", b"<ListBucketResult/>"
            if "mtarchive" in url:
                return 200, "text/html", b"<html></html>"
            return 502, "", b""

        with patch.object(server, "PRECIP", precip.PrecipCache()), patch.object(server, "fetch", side_effect=fetch):
            status, _, _ = self.get("/api/observed-precip")
        self.assertEqual(status, 503)
        first_iem = next(i for i, u in enumerate(seen) if "mtarchive" in u)
        self.assertTrue(any("noaa-mrms-pds" in u for u in seen[:first_iem]), seen)

    def test_v33_stale_or_undecodable_primary_grib_continues_fallback(self):
        # v33 follow-up (v31 HOLD): an HTTP 200 primary that is stale or undecodable must not
        # stop the cascade; the fresh AWS copy is served instead.
        from test_v31_final_audit_regression import precip_fixture
        now = int(time.time())
        fresh = precip_fixture(now - 60)
        stale = precip_fixture(now - 7200)
        day = time.gmtime()
        aws_key = "CONUS/PrecipRate_00.00/%s/MRMS_PrecipRate_00.00_%s.grib2.gz" % (
            time.strftime("%Y%m%d", day), time.strftime("%Y%m%d-%H%M%S", day))
        for label, primary in (("stale", stale), ("undecodable", b"not-a-grib")):
            with self.subTest(primary=label):
                seen = []

                def fetch(url, **kw):
                    seen.append(url)
                    if "mrms.ncep.noaa.gov" in url:
                        return 200, "application/octet-stream", primary
                    if "noaa-mrms-pds" in url and "list-type" in url:
                        return 200, "application/xml", ("<ListBucketResult><Key>%s</Key></ListBucketResult>" % aws_key).encode()
                    if "noaa-mrms-pds" in url:
                        return 200, "application/octet-stream", fresh
                    raise AssertionError(url)

                with patch.object(server, "PRECIP", precip.PrecipCache()), patch.object(server, "fetch", side_effect=fetch):
                    status, _, body = self.get("/api/observed-precip")
                self.assertEqual(status, 200, (label, seen, body))
                self.assertEqual(json.loads(body)["frame"], precip.decode_grib(fresh, time.time()).stamp)
                self.assertTrue(any("noaa-mrms-pds" in u and "list-type" not in u for u in seen), seen)
        # A fresh decodable primary still wins without touching fallbacks.
        seen = []

        def fetch_primary(url, **kw):
            seen.append(url)
            if "mrms.ncep.noaa.gov" in url:
                return 200, "application/octet-stream", fresh
            raise AssertionError(url)

        with patch.object(server, "PRECIP", precip.PrecipCache()), patch.object(server, "fetch", side_effect=fetch_primary):
            status, _, _ = self.get("/api/observed-precip")
        self.assertEqual(status, 200)
        self.assertEqual(len(seen), 1, seen)

    def test_precip_cascade_budget_under_browser_deadline(self):
        self.assertLess(server.PRECIP_CASCADE_BUDGET, 15)
        budgets = []

        def fetch(url, **kw):
            deadline = server._request_deadline.get()
            budgets.append(None if deadline is None else deadline - time.monotonic())
            raise server.Bad("upstream unavailable", 502, "down")

        with patch.object(server, "PRECIP", precip.PrecipCache()), patch.object(server, "fetch", side_effect=fetch):
            self.get("/api/observed-precip")
        self.assertTrue(budgets)
        for b in budgets:
            self.assertIsNotNone(b)
            self.assertLessEqual(b, server.PRECIP_CASCADE_BUDGET + 0.05, budgets)


class RadarFallbackProvenance(ServerCase):
    def _radar(self, path, fail_rainviewer=True, fail_iem=False):
        def upstream(req, timeout):
            url = req.full_url
            if "tilecache.rainviewer.com" in url:
                if fail_rainviewer:
                    raise urllib.error.URLError("rainviewer down")
                return Reply(PNG)
            if "mesonet.agron.iastate.edu" in url:
                if fail_iem:
                    raise urllib.error.URLError("iem down")
                return Reply(PNG)
            if "opengeo.ncep.noaa.gov" in url:
                return Reply(PNG)
            raise AssertionError(url)
        with patch.object(server, "_open_upstream", side_effect=upstream):
            return self.get(path)

    def test_rainviewer_success_unchanged(self):
        status, headers, body = self._radar("/tiles/rain/v2/radar/3bbf7547a9a1/256/6/12/25/2/1_1.png", fail_rainviewer=False)
        self.assertEqual((status, body), (200, PNG))
        self.assertIn("max-age=3600", headers["Cache-Control"])
        self.assertIsNone(headers.get("X-Radar-Fallback"))
        self.assertIsNone(headers.get("Server-Timing"))

    def test_iem_fallback_marked_and_short_lived(self):
        status, headers, body = self._radar("/tiles/rain/v2/radar/3bbf7547a9a2/256/6/12/25/2/1_1.png")
        self.assertEqual((status, body), (200, PNG))
        self.assertEqual(headers.get("X-Radar-Fallback"), "1")
        self.assertEqual(headers.get("X-Radar-Source"), "iem-nexrad-n0q")
        self.assertEqual(headers.get("X-Radar-Time"), "unverified")
        self.assertIn("radar-fallback", headers.get("Server-Timing") or "")
        age = int(re.search(r"max-age=(\d+)", headers["Cache-Control"]).group(1))
        self.assertLessEqual(age, 120)
        self.assertLessEqual(server.RADAR_FALLBACK_TTL, 120)

    def test_noaa_fallback_marked(self):
        status, headers, body = self._radar("/tiles/rain/v2/radar/3bbf7547a9a3/256/6/12/42/2/1_1.png", fail_iem=True)
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("X-Radar-Source"), "noaa-mrms-bref")

    def test_fallback_server_cache_expires_quickly_for_later_frames(self):
        expiries = []
        real_put = server._cache_put

        def put(group, key, expiry, result, *a, **kw):
            expiries.append(expiry - time.monotonic())
            return real_put(group, key, expiry, result, *a, **kw)

        with patch.object(server, "_cache_put", side_effect=put):
            self._radar("/tiles/rain/v2/radar/3bbf7547a9a4/256/6/14/25/2/1_1.png")
        # The frame-independent IEM URL is cached only briefly, so later RainViewer
        # frames cannot keep showing the same fallback pixels for 600 s.
        self.assertTrue(expiries)
        self.assertLessEqual(max(expiries), server.RADAR_FALLBACK_TTL + 1, expiries)


class Goes18SourceTracking(unittest.TestCase):
    def _service(self, state):
        reads = []

        def read(path, limit):
            reads.append(path)
            if path.startswith("g18:/?"):
                if state.get("g18") is None:
                    return b"<ListBucketResult/>"
                return ("<ListBucketResult><Key>%s</Key></ListBucketResult>" % state["g18_key"]).encode()
            if path.startswith("g18:/"):
                return b"G18BLOB"
            if path.startswith("/?"):
                if state.get("g19") is None:
                    return b"<ListBucketResult/>"
                return ("<ListBucketResult><Key>%s</Key></ListBucketResult>" % state["g19_key"]).encode()
            return b"G19BLOB"

        svc = cloud.CloudService(read=read, decode=lambda blob, end: FakeFrame(int(end), "GOES-18" if blob == b"G18BLOB" else "GOES-19"),
                                 clock=lambda: state["now"], mono=lambda: state["mono"], enhance=False)
        return svc, reads

    def _refresh(self, svc, state):
        state["mono"] += cloud.MIN_REFRESH + 1
        return svc.frame()

    def setUp(self):
        self.p1 = patch.object(cloud, "_objects", side_effect=lambda xml, prefix, now: self.listing("g19"))
        self.p2 = patch.object(cloud, "_goes18_objects", side_effect=lambda xml, prefix, now: self.listing("g18"))
        self.p1.start(); self.p2.start()
        self.addCleanup(self.p1.stop); self.addCleanup(self.p2.stop)
        self.state = {"now": 1797800000.0, "mono": 1000.0, "g19": None, "g18": None,
                      "g19_key": "k19", "g18_key": "k18"}

    def listing(self, which):
        end = self.state.get(which)
        return [] if end is None else [(end, self.state[which + "_key"])]

    def test_same_goes18_frame_not_redownloaded_every_refresh(self):
        st = self.state
        st["g18"] = st["now"] - 120
        svc, reads = self._service(st)
        self.assertEqual(svc.frame(), int(st["g18"]))
        self.assertEqual(svc.source, "18")
        downloads = sum(1 for r in reads if r.startswith("g18:/") and not r.startswith("g18:/?"))
        self.assertEqual(downloads, 1)
        for _ in range(3):
            self.assertEqual(self._refresh(svc, st), int(st["g18"]))
        downloads = sum(1 for r in reads if r.startswith("g18:/") and not r.startswith("g18:/?"))
        self.assertEqual(downloads, 1, reads)
        # A genuinely newer GOES-18 scan is downloaded.
        st["g18"] = st["now"] - 60
        st["g18_key"] = "k18b"
        self.assertEqual(self._refresh(svc, st), int(st["g18"]))
        downloads = sum(1 for r in reads if r.startswith("g18:/") and not r.startswith("g18:/?"))
        self.assertEqual(downloads, 2, reads)

    def test_goes18_does_not_overwrite_same_time_goes19(self):
        st = self.state
        st["g19"] = st["now"] - 120
        svc, reads = self._service(st)
        self.assertEqual(svc.frame(), int(st["g19"]))
        self.assertEqual(svc.source, "19")
        svc.tiles[(int(st["g19"]), 3, 1, 1)] = (b"tile19", "full", True)
        st["g19"] = None  # GOES-19 listing now empty
        st["g18"] = st["now"] - 120  # same timestamp from GOES-18
        self.assertEqual(self._refresh(svc, st), int(st["now"] - 120))
        self.assertEqual(svc.source, "19")
        self.assertEqual(svc.frames[int(st["now"] - 120)].source, "GOES-19")
        self.assertIn((int(st["now"] - 120), 3, 1, 1), svc.tiles)
        self.assertFalse(any(r.startswith("g18:/") and not r.startswith("g18:/?") for r in reads), reads)

    def test_older_goes18_does_not_replace_newer_goes19(self):
        st = self.state
        st["g19"] = st["now"] - 60
        svc, reads = self._service(st)
        svc.frame()
        st["g19"] = None
        st["g18"] = st["now"] - 300
        self._refresh(svc, st)
        self.assertEqual(svc.source, "19")
        self.assertFalse(any(r.startswith("g18:/") and not r.startswith("g18:/?") for r in reads), reads)

    def test_newer_goes19_returns_after_goes18(self):
        st = self.state
        st["g18"] = st["now"] - 300
        svc, reads = self._service(st)
        svc.frame()
        self.assertEqual(svc.source, "18")
        st["g19"] = st["now"] - 60
        self.assertEqual(self._refresh(svc, st), int(st["g19"]))
        self.assertEqual(svc.source, "19")


class ReportFallbacks(ServerCase):
    def _report(self, kind, station, primary, tgftp=None, iem=None):
        seen = []

        def fetch(url, **kw):
            seen.append(url)
            if "aviationweather.gov/api" in url:
                if isinstance(primary, Exception):
                    raise primary
                return primary
            if "tgftp" in url:
                if tgftp is None:
                    raise server.Bad("upstream unavailable", 502, "404")
                return 200, "text/plain", tgftp
            if "asos.py" in url:
                if iem is None:
                    raise server.Bad("upstream unavailable", 502, "iem down")
                return 200, "text/plain", iem
            raise AssertionError(url)

        with patch.object(server, "fetch", side_effect=fetch):
            status, _, body = self.get("/api/weather-report?type=%s&ids=%s" % (kind, station))
        return status, body, seen

    DOWN = server.Bad("upstream unavailable", 502, "down")

    def test_tgftp_metar_keeps_date_line_time_and_source(self):
        status, body, _ = self._report("metar", "KFB1", self.DOWN,
                                      tgftp=b"2026/12/20 20:00\nKFB1 202000Z 14003KT 10SM CLR 22/M06 A3003\n")
        row = json.loads(body)[0]
        self.assertEqual(status, 200)
        self.assertEqual(row["obsTime"], 1797796800)
        self.assertEqual(row["source"], "NOAA tgftp.nws.noaa.gov")
        self.assertEqual(row["rawOb"], "KFB1 202000Z 14003KT 10SM CLR 22/M06 A3003")

    def test_tgftp_taf_keeps_issue_time_and_source(self):
        status, body, _ = self._report("taf", "KFB2", self.DOWN,
                                      tgftp=b"2026/12/20 19:30\nTAF KFB2 201730Z 2018/2118 14005KT P6SM SKC\n")
        row = json.loads(body)[0]
        # Final audit (Codex r4995446866): issueTime is the TAF's encoded 201730Z issuance.
        self.assertEqual(row["issueTime"], 1797787800)
        self.assertEqual(row["source"], "NOAA tgftp.nws.noaa.gov")
        self.assertIn("TAF KFB2", row["rawTAF"])

    def test_iem_metar_keeps_valid_time_and_source(self):
        status, body, _ = self._report("metar", "KFB3", self.DOWN,
                                      iem=b"station,valid,metar\nFB3,2026-12-20 19:55,KFB3 201955Z IEM\n")
        row = json.loads(body)[0]
        self.assertEqual((row["obsTime"], row["source"], row["rawOb"]),
                         (1797796500, "Iowa Environmental Mesonet ASOS", "KFB3 201955Z IEM"))

    def test_empty_taf_stays_no_report_without_extra_calls(self):
        for primary in ((200, "application/json", b"[]"), (204, "application/json", b"")):
            status, body, seen = self._report("taf", "KFB4", primary,
                                             tgftp=b"2026/12/20 19:30\nTAF OLD\n")
            self.assertEqual((status, body), (200, b"[]"), primary)
            self.assertEqual(len(seen), 1, seen)

    def test_empty_metar_primary_still_tries_fallbacks(self):
        status, body, seen = self._report("metar", "KFB5", (200, "application/json", b"[]"),
                                         tgftp=b"2026/12/20 20:00\nKFB5 202000Z CLR\n")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)[0]["rawOb"], "KFB5 202000Z CLR")

    def test_short_csv_row_skipped_not_aborting_source(self):
        csv_body = ("raw_text,station_id,observation_time,latitude,longitude\n"
                    "KTU9,32.1\n"
                    "\"METAR KTUS 202000Z 14003KT 10SM CLR 22/M06 A3003\",KTUS,2026-12-20T20:00:00.000Z,32.12,-110.94\n").encode()
        seen = []

        def fetch(url, **kw):
            seen.append(url)
            if "aviationweather.gov/api" in url:
                raise server.Bad("upstream unavailable", 502, "down")
            if "metars.cache.csv" in url:
                return 200, "text/csv", csv_body
            raise AssertionError("fell through to IEM: %r" % seen)

        with patch.object(server, "fetch", side_effect=fetch):
            status, _, body = self.get("/api/metar?bbox=31.0,-112.0,33.0,-109.0")
        self.assertEqual(status, 200, seen)
        self.assertEqual([r["icaoId"] for r in json.loads(body)], ["KTUS"])
        self.assertFalse(any("currents.json" in u for u in seen), seen)


if __name__ == "__main__":
    unittest.main()
