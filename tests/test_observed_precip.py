import datetime
import gzip
import io
import math
import struct
import unittest
import numpy as np
from PIL import Image
import observed_precip as p

T=1797740400

def section(n,d): return struct.pack('>IB',len(d)+5,n)+d

def frame(stamp=T):
    d=datetime.datetime.fromtimestamp(stamp,datetime.timezone.utc)
    ident=section(1,bytes.fromhex('00a10000ff0103')+struct.pack('>H7B',d.year,d.month,d.day,d.hour,d.minute,d.second,2,7))
    product=bytes.fromhex('00000022040000000006010800610000000000000000660000000000ff0100000000')
    rep=bytes.fromhex('00000015050175d7200029c1f00000000000011000')
    im=Image.new('I;16',p.DIM,30); im.paste(54,(620,850,860,1060)); im.paste(0,(6620,3000,7000,3500))
    b=io.BytesIO(); im.save(b,format='PNG')
    data=ident+p.GRID+product+rep+section(6,b'\xff')+section(7,b.getvalue())+b'7777'
    return gzip.compress(b'GRIB\0\0\xd1\x02'+struct.pack('>Q',16+len(data))+data)

def addr(lat,lon):
    return (9,int((lon+180)/360*512),int((1-math.asinh(math.tan(math.radians(lat)))/math.pi)/2*512))

class ObservedPrecipTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls): cls.raw=frame()
    def test_wet_dry_missing(self):
        f=p.decode_grib(self.raw,T+20)
        self.assertEqual(f.stamp,T)
        for lat,lon,coverage,wet in [(45.59,-122.59,'full',True),(32.12,-110.94,'full',False),(24,-62,'none',False)]:
            result=p.render_tile(f,*addr(lat,lon))
            self.assertEqual((result.coverage,result.wet),(coverage,wet))
            with Image.open(io.BytesIO(result.png)) as im:
                self.assertEqual((im.mode,im.size,im.getchannel('A').getbbox() is not None),('RGBA',(256,256),wet))

        # v33 follow-up (v31 HOLD): wet cells beside negative-rate (missing) cells; after the
        # blur the missing side stays fully transparent while measured rain stays visible.
        from dataclasses import replace as _replace
        z,x,y=addr(45.59,-122.59)
        span=2**z*256; pad=p.PRECIP_BLUR_PAD
        idx=np.arange(-pad,256+pad)+0.5
        cols=np.rint(((((x*256+idx)/span*360+180)%360)-230.005)*100).astype(int)
        rows=np.rint((54.995-np.degrees(np.arctan(np.sinh(np.pi*(1-2*(y*256+idx)/span)))))*100).astype(int)
        cut=(cols.min()+cols.max())//2
        img=np.array(f.image)
        img[rows.min():rows.max()+1,:cut+1]=0          # negative rate -> missing
        img[rows.min():rows.max()+1,cut+1:cols.max()+1]=54  # wet
        mixed=p.render_tile(_replace(f,image=Image.fromarray(img)),z,x,y)
        self.assertEqual(mixed.coverage,'partial')
        with Image.open(io.BytesIO(mixed.png)) as im:
            alpha=np.asarray(im.getchannel('A')).astype(int)
        missing=cols[pad:pad+256]<=cut
        self.assertTrue(missing.any() and (~missing).any())
        self.assertEqual(int(alpha[:,missing].max()),0,'blur must not bleed precip into missing cells')
        self.assertGreater(int(alpha[:,~missing].max()),0,'measured precipitation stays visible')
    def test_reject(self):
        wrong=bytearray(gzip.decompress(self.raw)); wrong[16+21+72+10]=0
        for body,now in [(self.raw,T+601),(self.raw,T-61),(self.raw[:-2],T),(gzip.compress(wrong),T)]:
            with self.assertRaises(ValueError): p.decode_grib(body,now)
    def test_bounded_cache(self):
        c=p.PrecipCache(); c.latest(lambda:self.raw,now=T+30,monotonic=1)
        def fail(): raise OSError('offline')
        self.assertEqual(c.latest(fail,now=T+60,monotonic=60).stamp,T)
        self.assertIsNone(c.latest(fail,now=T+601,monotonic=120))

    def test_http_endpoints(self):
        import json
        import threading
        import time
        from unittest.mock import patch
        from urllib.request import urlopen
        from urllib.error import HTTPError
        import server
        wanted = int(time.time()) - 30
        payload = frame(wanted)
        calls = []

        def fake_fetch(url, **kw):
            self.assertEqual(url, p.SOURCE)
            self.assertEqual(kw["max_bytes"], p.MAX_COMPRESSED)
            calls.append(url)
            return 200, "application/octet-stream", payload

        with server.make_server("127.0.0.1", 0) as httpd, \
             patch.object(server, "fetch", fake_fetch), patch.object(server, "PRECIP", p.PrecipCache()):
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()
            base = "http://127.0.0.1:" + str(httpd.server_address[1])
            try:
                with urlopen(base + "/api/observed-precip", timeout=10) as r:
                    self.assertEqual(json.load(r), {"frame": wanted})
                for lat, lon, coverage, wet in [(45.59,-122.59,'full','1'), (32.12,-110.94,'full','0'), (24,-62,'none','0')]:
                    z,x,y = addr(lat,lon)
                    with urlopen(f"{base}/tiles/precip/{wanted}/{z}/{x}/{y}.png", timeout=10) as r:
                        self.assertEqual(r.headers["X-Precip-Coverage"], coverage)
                        self.assertEqual(r.headers["X-Precip-Wet"], wet)
                        self.assertEqual(r.headers["Cache-Control"], "no-store")
                        self.assertTrue(r.read().startswith(b"\x89PNG\r\n\x1a\n"))
                self.assertEqual(len(calls), 1, "map tiles never cause upstream requests")
                with self.assertRaises(HTTPError) as ctx:
                    urlopen(f"{base}/tiles/precip/{wanted-10}/9/81/183.png", timeout=10)
                self.assertEqual(ctx.exception.code, 404)
                # v31: MRMS primary (NCEP) -> secondary (NOAA on AWS) -> tertiary (IEM archive).
                day = datetime.datetime.fromtimestamp(wanted, datetime.timezone.utc)
                aws_key = "CONUS/PrecipRate_00.00/%s/MRMS_PrecipRate_00.00_%s.grib2.gz" % (day.strftime("%Y%m%d"), day.strftime("%Y%m%d-%H%M%S"))
                iem_name = "PrecipRate_00.00_%s.grib2.gz" % day.strftime("%Y%m%d-%H%M%S")
                for failing in (1, 2, 3):
                    seen = []

                    def tiered(url, failing=failing, seen=seen, **kw):
                        seen.append(url)
                        if "noaa-mrms-pds" in url and "list-type" in url:
                            tier, body = 1, ("<ListBucketResult><Key>%s</Key></ListBucketResult>" % aws_key).encode()
                        elif "mtarchive.geol.iastate.edu" in url and url.endswith("/"):
                            tier, body = 2, ('<a href="%s">x</a>' % iem_name).encode()
                        elif "noaa-mrms-pds" in url:
                            tier, body = 1, payload
                        elif "mtarchive.geol.iastate.edu" in url:
                            tier, body = 2, payload
                        else:
                            tier, body = 0, payload
                        if tier < failing:
                            return 502, "", b""
                        return 200, "application/octet-stream", body

                    with patch.object(server, "PRECIP", p.PrecipCache()), patch.object(server, "fetch", tiered):
                        try:
                            with urlopen(base + "/api/observed-precip", timeout=10) as r:
                                result = (r.status, json.load(r))
                        except HTTPError as err:
                            result = (err.code, None)
                    if failing < 3:
                        self.assertEqual(result, (200, {"frame": wanted}), (failing, seen))
                        served = [u for u in seen if "list-type" not in u and not u.endswith("/")]
                        self.assertIn("mrms.ncep.noaa.gov", served[0], seen)
                        winner = "noaa-mrms-pds" if failing == 1 else "mtarchive.geol.iastate.edu"
                        self.assertIn(winner, served[-1], seen)
                        if failing == 2:
                            self.assertFalse(any("noaa-mrms-pds" in u and "list-type" not in u for u in served), seen)
                    else:
                        self.assertEqual(result[0], 503, seen)
            finally:
                httpd.shutdown()
                thread.join()
