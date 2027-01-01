"""v31 final-audit regressions (Codex review on cbcbf1c1 + independent audit).

2. NOAA tgftp TAF fallback issueTime comes from the TAF's own DDHHMMZ issuance group
   (AMD KJFK 202053Z, not the 21:54 file header), with month/year rollover; a TAF
   without a valid issuance group leaves issueTime unset instead of using the file time.
3. MRMS: when today's AWS listing times out / fails, yesterday's AWS listing is skipped
   and AWS discovery is capped, so the IEM archive still gets its turn inside 13 s.
4. IEM METAR fallback failures are caught: primary "no report" + both fallbacks failing
   returns clean [] instead of 502.
"""
import calendar
import json
import threading
import time
import unittest
import urllib.error
import urllib.request
from unittest.mock import patch

import server
import observed_precip as precip


def precip_fixture(stamp):
    import datetime as _dt
    import gzip
    import io
    import struct
    from PIL import Image

    def section(n, d):
        return struct.pack('>IB', len(d) + 5, n) + d
    d = _dt.datetime.fromtimestamp(stamp, _dt.timezone.utc)
    ident = section(1, bytes.fromhex('00a10000ff0103') + struct.pack('>H7B', d.year, d.month, d.day, d.hour, d.minute, d.second, 2, 7))
    product = bytes.fromhex('00000022040000000006010800610000000000000000660000000000ff0100000000')
    rep = bytes.fromhex('00000015050175d7200029c1f00000000000011000')
    im = Image.new('I;16', precip.DIM, 30)
    b = io.BytesIO()
    im.save(b, format='PNG')
    data = ident + precip.GRID + product + rep + section(6, b'\xff') + section(7, b.getvalue()) + b'7777'
    return gzip.compress(b'GRIB\0\0\xd1\x02' + struct.pack('>Q', 16 + len(data)) + data)


def epoch(y, mo, d, h, mi):
    return calendar.timegm((y, mo, d, h, mi, 0))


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
            response = urllib.request.urlopen(self.base + path, timeout=30)
        except urllib.error.HTTPError as exc:
            response = exc
        with response:
            return response.status, response.headers, response.read()


DOWN = server.Bad("upstream unavailable", 502, "down")


class TgftpTafIssueTime(ServerCase):
    def taf(self, station, tgftp):
        def fetch(url, **kw):
            if "aviationweather.gov/api" in url:
                raise DOWN
            if "tgftp" in url:
                return 200, "text/plain", tgftp
            raise AssertionError(url)

        with patch.object(server, "fetch", side_effect=fetch):
            status, _, body = self.get("/api/weather-report?type=taf&ids=" + station)
        self.assertEqual(status, 200)
        return json.loads(body)[0]

    def test_amended_taf_uses_encoded_issue_time_not_file_header(self):
        row = self.taf("KJF1", b"2026/12/20 21:54\nTAF AMD KJFK 202053Z 2021/2118 18009KT P6SM BKN035\n"
                               b"  FM210000 20012KT P6SM OVC025\n")
        self.assertEqual(row["issueTime"], epoch(2026, 12, 20, 20, 53))
        self.assertNotEqual(row["issueTime"], epoch(2026, 12, 20, 21, 54))
        self.assertEqual(row["source"], "NOAA tgftp.nws.noaa.gov")
        self.assertIn("TAF AMD KJFK 202053Z", row["rawTAF"])

    def test_month_and_year_rollover(self):
        row = self.taf("KJF2", b"2027/01/01 00:10\nTAF KJFK 312350Z 0100/0124 18009KT P6SM BKN035\n")
        self.assertEqual(row["issueTime"], epoch(2026, 12, 31, 23, 50))
        row = self.taf("KJF3", b"2026/03/01 00:20\nTAF COR KJFK 282330Z 0100/0124 18009KT P6SM BKN035\n")
        self.assertEqual(row["issueTime"], epoch(2026, 2, 28, 23, 30))
        row = self.taf("KJF4", b"2026/12/31 23:50\nTAF KJFK 010030Z 0100/0124 18009KT P6SM BKN035\n")
        self.assertEqual(row["issueTime"], epoch(2027, 1, 1, 0, 30))

    def test_missing_issue_group_leaves_issue_time_unset(self):
        for body in (b"2026/12/20 21:54\nTAF KJFK 2021/2118 18009KT P6SM BKN035\n",
                     b"2026/12/20 21:54\nTAF KJFK 202099Z 2021/2118 18009KT P6SM BKN035\n",
                     b"TAF KJFK 202053Z 2021/2118 18009KT P6SM BKN035\n"):
            row = self.taf("KJF5", body if body.startswith(b"2026") else b"garbled header\n" + body)
            self.assertIsNone(row["issueTime"], body)
            self.assertIn("rawTAF", row)


class MrmsAwsDoesNotStarveIem(ServerCase):
    def test_aws_today_listing_timeout_skips_yesterday_and_iem_succeeds(self):
        seen = []
        state = {"iem": False}

        # v33: cascade candidates are decoded before acceptance, so the fixture is a real fresh GRIB.
        payload = precip_fixture(int(time.time()) - 60)

        def latest(fetch_fn):
            state["iem"] = fetch_fn() == payload
            return None

        def fetch(url, **kw):
            deadline = server._request_deadline.get()
            seen.append((url, None if deadline is None else deadline - time.monotonic()))
            if "mrms.ncep.noaa.gov" in url:
                raise DOWN
            if "noaa-mrms-pds" in url and "list-type" in url:
                # Hang until this leg's deadline, like a stalled S3 listing.
                if deadline is not None:
                    time.sleep(max(0.0, min(4.0, deadline - time.monotonic())))
                raise server.Bad("upstream unavailable", 502, "aws listing timeout")
            if "mtarchive" in url and url.endswith(".grib2.gz"):
                return 200, "application/octet-stream", payload
            if "mtarchive" in url:
                day = time.strftime("%Y%m%d", time.gmtime())
                name = "PrecipRate_00.00_%s-120000.grib2.gz" % day
                return 200, "text/html", ('<a href="%s">x</a>' % name).encode()
            raise AssertionError(url)

        started = time.monotonic()
        with patch.object(server, "PRECIP") as cache, patch.object(server, "fetch", side_effect=fetch):
            cache.latest.side_effect = latest
            cache.current.return_value = None
            status, _, _ = self.get("/api/observed-precip")
        elapsed = time.monotonic() - started
        urls = [u for u, _ in seen]
        aws = [u for u in urls if "noaa-mrms-pds" in u and "list-type" in u]
        self.assertEqual(len(aws), 1, urls)  # yesterday's AWS listing skipped after today's failure
        self.assertTrue(any("mtarchive" in u for u in urls), urls)
        self.assertTrue(state["iem"], (status, urls))
        self.assertLess(elapsed, 13.0, (elapsed, urls))
        for url, remaining in seen:
            if "mtarchive" in url:
                self.assertIsNotNone(remaining)
                self.assertGreater(remaining, 1.0, seen)

    def test_successful_empty_today_listing_still_checks_yesterday(self):
        seen = []
        yesterday = time.strftime("%Y%m%d", time.gmtime(time.time() - 86400))
        key = "CONUS/PrecipRate_00.00/%s/MRMS_PrecipRate_00.00_%s-235800.grib2.gz" % (yesterday, yesterday)

        def fetch(url, **kw):
            seen.append(url)
            if "list-type" in url and yesterday in url:
                return 200, "application/xml", ("<ListBucketResult><Key>%s</Key></ListBucketResult>" % key).encode()
            if "list-type" in url:
                return 200, "application/xml", b"<ListBucketResult/>"
            raise AssertionError(url)

        with patch.object(server, "fetch", side_effect=fetch):
            found = server._mrms_aws_source()
        self.assertEqual(found, "https://noaa-mrms-pds.s3.amazonaws.com/" + key)
        self.assertEqual(len(seen), 2, seen)


class IemMetarFallbackFailure(ServerCase):
    def report(self, primary, tgftp_exc=True, iem_exc=True):
        seen = []

        def fetch(url, **kw):
            seen.append(url)
            if "aviationweather.gov/api" in url:
                if isinstance(primary, Exception):
                    raise primary
                return primary
            if "tgftp" in url:
                raise DOWN
            if "asos.py" in url:
                raise server.Bad("upstream unavailable", 502, "iem down")
            raise AssertionError(url)

        with patch.object(server, "fetch", side_effect=fetch):
            status, _, body = self.get("/api/weather-report?type=metar&ids=KFB7")
        return status, body, seen

    def test_primary_no_report_and_both_fallbacks_fail_returns_empty_list(self):
        for primary in ((200, "application/json", b"[]"), (204, "application/json", b"")):
            status, body, seen = self.report(primary)
            self.assertEqual((status, body), (200, b"[]"), (primary, seen))
            self.assertTrue(any("asos.py" in u for u in seen), seen)
            self.assertTrue(any("tgftp" in u for u in seen), seen)

    def test_primary_failure_and_both_fallbacks_fail_stays_unavailable(self):
        status, body, seen = self.report(DOWN)
        self.assertEqual(status, 502, seen)


if __name__ == "__main__":
    unittest.main()
