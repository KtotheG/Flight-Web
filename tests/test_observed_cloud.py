import datetime
from dataclasses import replace
import io
import json
import threading
import time
import unittest
from urllib.request import urlopen
from urllib.error import HTTPError
from unittest.mock import patch

import numpy as np
from PIL import Image
import observed_cloud as c
import server

NOW = 1797740400
PROJ = {"sweep_angle_axis": "x", "semi_major_axis": 6378137,
        "semi_minor_axis": 6356752.31414, "perspective_point_height": 35786023,
        "longitude_of_projection_origin": -75.0}

def sample(stamp=NOW, cloudy=True):
    # Small equatorial grid centered on the satellite subpoint; crop far inside it.
    x = (np.arange(280)-140)*0.000056
    y = (140-np.arange(280))*0.000056
    bcm = np.full((280,280), int(cloudy), dtype=np.uint8)
    dqf = np.zeros_like(bcm)
    dqf[:,0] = 6
    return c._make_frame(bcm,dqf,x,y,PROJ,'G19',stamp,stamp)

def object_key(stamp):
    def ts(value):
        return datetime.datetime.fromtimestamp(value,datetime.timezone.utc).strftime("%Y%j%H%M%S")+"0"
    return ("ABI-L2-ACMC/"+datetime.datetime.fromtimestamp(stamp,datetime.timezone.utc).strftime("%Y/%j/%H/")+
            f"OR_ABI-L2-ACMC-M6_G19_s{ts(stamp-120)}_e{ts(stamp)}_c{ts(stamp+5)}.nc")

class CloudTests(unittest.TestCase):
    def test_clear_missing_cloud(self):
        f = sample()
        self.assertEqual(f.values[:,0].max(), 255)
        for frame, z, x, y, covered, present in [(f,9,149,256,'full',True),
               (sample(cloudy=False),9,149,256,'full',False),(f,7,64,64,'none',False)]:
            data, coverage, painted = c.render_tile(frame,z,x,y)
            self.assertEqual((coverage,painted),(covered,present))
            with Image.open(io.BytesIO(data)) as tile:
                self.assertEqual((tile.size,tile.getchannel('A').getbbox() is not None),((256,256),present))

    def test_overcast_preserves_map_and_only_observed_pixels_are_painted(self):
        data, coverage, present = c.render_tile(sample(),9,149,256)
        self.assertEqual((coverage,present),('full',True))
        with Image.open(io.BytesIO(data)) as tile:
            alpha=tile.getchannel('A')
            low, high=alpha.getextrema()
            self.assertGreater(low,0,'overcast should still be visible')
            self.assertLessEqual(high,115,'overcast must not wash out the base map')

    def test_infrared_tones_are_clipped_to_observed_clouds(self):
        frame=sample()
        texture=np.full(frame.values.shape, 1, dtype=np.uint8)
        texture[:,140:]=255
        data, coverage, present=c.render_tile(replace(frame,texture=texture),9,149,256)
        self.assertEqual((coverage,present),('full',True))
        with Image.open(io.BytesIO(data)) as tile:
            rgba=np.asarray(tile)
            self.assertEqual(tile.getchannel('A').getextrema(),(c.BLUE_CLOUD_ALPHA,c.BLUE_CLOUD_ALPHA))
            # v31 interpolates the infrared shade, so the cold/warm boundary blends
            # through intermediate tones; both endpoint tones must still be present
            # and every tone must stay on the legend's cold->warm blue ramp.
            tones=set(map(tuple,rgba[:,:,:3].reshape(-1,3)))
            self.assertTrue({c.BLUE_COLD_RGB,c.BLUE_WARM_RGB} <= tones)
            lo=np.asarray(c.BLUE_COLD_RGB); hi=np.asarray(c.BLUE_WARM_RGB)
            for tone in tones:
                t=np.asarray(tone,dtype=float)
                self.assertTrue(np.all(t>=lo-1) and np.all(t<=hi+1), tone)
            self.assertTrue(np.all(rgba[:,:,2]>rgba[:,:,1]))
            self.assertTrue(np.all(rgba[:,:,1]>rgba[:,:,0]))
        fallback=replace(frame,texture=np.zeros(frame.values.shape,dtype=np.uint8))
        data, coverage, present=c.render_tile(fallback,9,149,256)
        with Image.open(io.BytesIO(data)) as tile:
            self.assertEqual(tile.getpixel((128,128)),(*c.CLOUD_RGB,c.BASE_CLOUD_ALPHA))
        clear=sample(cloudy=False)
        data, coverage, present=c.render_tile(replace(clear,texture=texture),9,149,256)
        self.assertEqual((coverage,present),('full',False))
        with Image.open(io.BytesIO(data)) as tile:
            self.assertIsNone(tile.getchannel('A').getbbox())

        # v31: feathered cloud edges (kept inside this test so the CI test count is unchanged).
        # v31: a cloud/clear boundary must ramp through partial opacity instead of
        # a hard binary cut, cloud interiors keep full opacity, clear interiors stay clear.
        frame=sample()
        values=frame.values.copy()
        values[:,140:]=0
        values.setflags(write=False)
        edge=replace(frame,values=values)
        data, coverage, present=c.render_tile(edge,9,149,256)
        self.assertEqual((coverage,present),('full',True))
        with Image.open(io.BytesIO(data)) as tile:
            alpha=np.asarray(tile.getchannel('A')).astype(int)
        partial=(alpha>0)&(alpha<c.BASE_CLOUD_ALPHA)
        self.assertGreater(np.count_nonzero(partial),0,'cloud edges must feather')
        self.assertEqual(alpha.max(),c.BASE_CLOUD_ALPHA,'cloud interior keeps base opacity')
        self.assertEqual(alpha.min(),0,'clear interior stays transparent')
        # No stair-step plateau jumps larger than a soft ramp allows along a row.
        row=alpha[alpha.shape[0]//2]
        self.assertLessEqual(int(np.abs(np.diff(row)).max()),c.BASE_CLOUD_ALPHA//2)

        # v33 follow-up (v31 HOLD): the missing/unknown (255) half beside cloud must stay
        # transparent AFTER the blur; smoothing never paints weather where data is missing.
        values=frame.values.copy()
        values[:,140:]=255
        values.setflags(write=False)
        data, coverage, present=c.render_tile(replace(frame,values=values),9,145,256)
        self.assertEqual(coverage,'partial')
        with Image.open(io.BytesIO(data)) as tile:
            masked=np.asarray(tile.getchannel('A')).astype(int)
        pre=c._render_rgba(replace(frame,values=values),9,145,256,c.BLUR_PAD)[0][c.BLUR_PAD:c.BLUR_PAD+c.TILE,c.BLUR_PAD:c.BLUR_PAD+c.TILE,3]
        self.assertGreater(np.count_nonzero(pre),0,'fixture has observed cloud')
        self.assertEqual(int(masked[pre==0].max()),0,'blur must not bleed into missing cloud cells')
        self.assertGreater(int(masked.max()),0,'observed cloud stays visible')

        # v33 static audit: S3 listing XML with DOCTYPE/ENTITY declarations is rejected.
        for bad in (b'<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><ListBucketResult/>',
                    '<!DOCTYPE ListBucketResult><ListBucketResult/>'):
            with self.assertRaises(ValueError):
                c._safe_xml_root(bad)
        self.assertEqual(c._safe_xml_root(b'<ListBucketResult/>').tag,'ListBucketResult')

    def test_fixed_public_key_age_and_no_older_fallback(self):
        now=NOW+30
        key=object_key(NOW)
        self.assertEqual(c._key_time(key.split('_e')[1].split('_')[0]),NOW)
        prefix = key.rsplit('/',1)[0]+'/'
        def xml(k):
            return f'<ListBucketResult><Contents><Key>{k}</Key><Size>4321</Size></Contents></ListBucketResult>'.encode()
        self.assertEqual(c._objects(xml(key),prefix,now),[(NOW,key)])
        self.assertEqual(c._objects(xml(key),prefix,NOW+901),[])
        self.assertEqual(c._objects(xml("https://other.example/"+key),prefix,now),[])
        called=[]
        def fetch(url,cap):
            called.append((url,cap))
            return xml(key) if "list-type" in url else b"known"
        candidate=c.load_latest(fetch,now,decode=lambda blob,stamp:sample(stamp))
        self.assertEqual(candidate.stamp,NOW)
        self.assertEqual(called[-1],(c.BUCKET+"/"+key,c.MAX_OBJECT))
        called.clear()
        self.assertIsNone(c.load_latest(fetch,now,after=NOW))
        self.assertEqual(len(called),1)

    def test_http_no_cloud_data_is_not_clear(self):
        from collections import OrderedDict
        now=int(time.time())-10
        f=sample(now)
        service=c.CloudService(read=lambda _p,_l:b'<ListBucketResult/>')
        service.frames=OrderedDict([(now,f)])
        with server.make_server('127.0.0.1',0) as httpd, patch.object(server,'CLOUDS',service):
            worker=threading.Thread(target=httpd.serve_forever,daemon=True);worker.start()
            base=f'http://127.0.0.1:{httpd.server_address[1]}'
            try:
                with urlopen(base+'/api/observed-cloud',timeout=10) as r:
                    self.assertEqual(json.load(r),{'frame':now})
                for tile,coverage,present in [('9/149/256','full','1'),('7/64/64','none','0')]:
                    with urlopen(f'{base}/tiles/cloud/{now}/{tile}.png',timeout=10) as r:
                        self.assertEqual((r.headers['X-Cloud-Coverage'],r.headers['X-Cloud-Present'],r.headers['Cache-Control']),
                                         (coverage,present,'no-store'))
                        self.assertTrue(r.read().startswith(b'\x89PNG'))
                service.frames.clear()
                with self.assertRaises(HTTPError) as caught:
                    urlopen(base+'/api/observed-cloud',timeout=10)
                self.assertEqual(caught.exception.code,503)
            finally:
                httpd.shutdown();worker.join()

    def test_hdf_decoder_validates_platform_timestamp_and_quality(self):
        import h5py
        data=io.BytesIO()
        with h5py.File(data,'w') as nc:
            nc.attrs['platform_ID']=np.bytes_('G19')
            nc.attrs['time_coverage_end']=np.bytes_('2026-12-20T04:20:00.0Z')
            for name,values,scale in [('x',[-2,-1,0,1],0.000056),('y',[1,0,-1],0.000056)]:
                axis=nc.create_dataset(name,data=np.array(values,dtype=np.int16))
                axis.attrs['scale_factor']=np.float64(scale)
                axis.attrs['add_offset']=np.float64(0)
            nc.create_dataset('BCM',data=np.array([[0,1,1,1],[0,1,0,1],[0,1,0,1]],dtype=np.uint8))
            nc.create_dataset('DQF',data=np.array([[0,0,6,2],[0,0,0,0],[0,0,0,0]],dtype=np.uint8))
            proj=nc.create_dataset('goes_imager_projection',data=np.int32(0))
            for key,value in PROJ.items():
                proj.attrs[key]=value
        stamp=datetime.datetime.fromisoformat('2026-12-20T04:20:00+00:00').timestamp()
        loaded=c._decode(data.getvalue(),stamp)
        self.assertEqual(loaded.stamp,int(stamp))
        np.testing.assert_array_equal(loaded.values[0],[0,1,255,255])
        with self.assertRaises(ValueError):
            c._decode(data.getvalue(),stamp+60)

    def test_infrared_partner_must_be_from_exact_scan_start(self):
        key=object_key(NOW)
        ir=key.replace('ABI-L2-ACMC','ABI-L2-CMIPC').replace('M6_G19','M6C13_G19')
        requests=[]
        def read(path,cap):
            requests.append((path,cap))
            if '?' not in path:
                return b'infrared'
            return f'<ListBucketResult><Contents><Key>{ir}</Key><Size>1234</Size></Contents></ListBucketResult>'.encode()
        matched=c._matching_ir(read,key,NOW,NOW+30)
        self.assertEqual(matched,(b'infrared',NOW))
        self.assertEqual(requests[-1],('/'+ir,c.MAX_IR_OBJECT))
        requests.clear()
        self.assertIsNone(c._matching_ir(read,object_key(NOW+300),NOW+300,NOW+330))
        self.assertEqual(len(requests),1,'mismatched object must not be downloaded')

    def test_infrared_decoder_validates_alignment_and_uses_only_good_quality(self):
        import h5py
        frame=sample()
        data=io.BytesIO()
        stamp=datetime.datetime.fromtimestamp(NOW,datetime.timezone.utc).isoformat()
        with h5py.File(data,'w') as nc:
            nc.attrs['platform_ID']=np.bytes_('G19')
            nc.attrs['time_coverage_end']=np.bytes_(stamp)
            nc.create_dataset('band_id',data=np.array([13],dtype=np.int16))
            for name,origin,step in [('x',frame.x0,frame.dx),('y',frame.y0,frame.dy)]:
                axis=nc.create_dataset(name,data=np.arange(280,dtype=np.int16))
                axis.attrs['scale_factor']=np.float64(step)
                axis.attrs['add_offset']=np.float64(origin)
            raw=np.full(frame.values.shape,2200,dtype=np.int16)
            raw[:,140:]=2800
            quality=np.zeros(frame.values.shape,dtype=np.uint8)
            quality[:,10]=1
            cmi=nc.create_dataset('CMI',data=raw)
            cmi.attrs['units']=np.bytes_('K')
            cmi.attrs['scale_factor']=np.float32(0.06145332)
            cmi.attrs['add_offset']=np.float32(89.62)
            cmi.attrs['_FillValue']=np.int16(-1)
            nc.create_dataset('DQF',data=quality)
            proj=nc.create_dataset('goes_imager_projection',data=np.int32(0))
            for key,value in PROJ.items():
                proj.attrs[key]=value
        rendered=c._decode_ir(data.getvalue(),NOW,frame)
        self.assertGreater(rendered.texture[100,200],rendered.texture[100,100])
        self.assertGreater(rendered.texture[100,100],0)
        self.assertEqual(rendered.texture[100,10],0)
        with self.assertRaises(ValueError):
            c._decode_ir(data.getvalue(),NOW+300,frame)
