import datetime
import gzip
import io
import math
import struct
import unittest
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
                with patch.object(server, "PRECIP", p.PrecipCache()), patch.object(server, "fetch", return_value=(502, "", b"")):
                    with self.assertRaises(HTTPError) as ctx:
                        urlopen(base + "/api/observed-precip", timeout=10)
                    self.assertEqual(ctx.exception.code, 503)
            finally:
                httpd.shutdown()
                thread.join()
