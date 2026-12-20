"""Observed NOAA GOES-19 CONUS ACMC (strict good-quality BCM) to Web Mercator PNG."""
from collections import OrderedDict
from dataclasses import dataclass, replace
from datetime import datetime, timedelta, timezone
import io
import math
import re
import struct
import threading
import time
from urllib.parse import quote, urlencode
from urllib.request import Request, build_opener, HTTPRedirectHandler
import xml.etree.ElementTree as ET
import zlib

SOURCE = "NOAA GOES-19 ABI"
BUCKET = "https://noaa-goes19.s3.amazonaws.com"
PRODUCT = "ABI-L2-ACMC"
MAX_AGE = 900
MIN_REFRESH = 90
MAX_OBJECT = 8 * 1024 * 1024
MAX_LIST = 96 * 1024
MAX_Z = 9
TILE = 256
CLOUD_RGB = (100, 153, 214)  # faint blue when the cloud mask has no coincident C13
BASE_CLOUD_ALPHA = 52
BLUE_COLD_RGB = (62, 139, 236)
BLUE_WARM_RGB = (202, 237, 255)
BLUE_CLOUD_ALPHA = 108
COLOR_MIN_K = 217.0
COLOR_MAX_K = 285.0
MAX_IR_OBJECT = 5 * 1024 * 1024
HDF5 = b"\x89HDF\r\n\x1a\n"
IR_RE = re.compile(r"OR_ABI-L2-CMIPC-M[346]C13_G19_s(\d{14})_e(\d{14})_c(\d{14})\.nc")
FILE_RE = re.compile(r"OR_ABI-L2-ACMC-M[346]_G19_s(\d{14})_e(\d{14})_c(\d{14})\.nc")


def _key_time(stamp):
    return datetime.strptime(stamp[:13], "%Y%j%H%M%S").replace(tzinfo=timezone.utc).timestamp() + int(stamp[-1]) / 10


def _hour_prefix(moment):
    return f"{PRODUCT}/{moment:%Y/%j/%H}/"


def _objects(xml, prefix, now):
    root = ET.fromstring(xml)
    if root.tag.rsplit("}", 1)[-1] != "ListBucketResult":
        raise ValueError("invalid NOAA list")
    result = []
    for node in root.findall("{*}Contents"):
        key = node.findtext("{*}Key", "")
        size = node.findtext("{*}Size", "")
        if not key.startswith(prefix) or not size.isdecimal() or len(size) > 10 or not 0 < int(size) <= MAX_OBJECT:
            continue
        match = FILE_RE.fullmatch(key[len(prefix):])
        if not match:
            continue
        start, end, created = (_key_time(t) for t in match.groups())
        if 0 < end-start <= 360 and end <= created <= now + 30 and 0 <= now-end <= MAX_AGE:
            result.append((end, key))
    return result


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def _public_get(path, limit):
    # Fixed NOAA host and internally formed keys only; no client query forwarded.
    deadline = time.monotonic() + 8
    response = build_opener(_NoRedirect()).open(Request(BUCKET + path, headers={"User-Agent": "AirspacePersonal/1.0"}), timeout=8)
    with response:
        advertised = response.headers.get("Content-Length", "")
        if advertised.isdecimal() and (len(advertised) > 10 or int(advertised) > limit):
            raise ValueError("oversized NOAA response")
        body = bytearray()
        while len(body) <= limit:
            if time.monotonic() >= deadline:
                raise TimeoutError("NOAA response exceeded deadline")
            part = response.read1(min(65536, limit + 1 - len(body)))
            if not part:
                if not body or time.monotonic() >= deadline or advertised.isdecimal() and len(body) != int(advertised):
                    raise ValueError("incomplete NOAA response")
                return bytes(body)
            body.extend(part)
    raise ValueError("oversized NOAA response")


@dataclass(frozen=True)
class Frame:
    stamp: int
    values: object  # uint8[y,x]: 0 known clear, 1 observed cloud, 255 missing
    x0: float
    y0: float
    dx: float
    dy: float
    lon0: float
    a: float
    b: float
    h: float
    texture: object = None  # Optional uint8 shade: 0=unavailable, 1=coldest, 255=warmest.


def _attribute_scalar(value):
    import numpy as np
    v = np.asarray(value)
    if v.size != 1:
        raise ValueError("expected scalar NOAA metadata")
    return v.reshape(-1)[0].item()


def _text(value):
    value = _attribute_scalar(value)
    if isinstance(value, bytes):
        return value.decode("ascii")
    return str(value)


def _make_frame(bcm, dqf, x, y, projection, platform, ended, expected_end):
    import numpy as np
    if _text(platform) != "G19" or not 0 <= abs(ended - expected_end) < 1:
        raise ValueError("wrong NOAA frame")
    if bcm.ndim != 2 or bcm.shape != dqf.shape or bcm.shape != (len(y), len(x)):
        raise ValueError("invalid NOAA grid dimensions")
    if bcm.shape[0] < 2 or bcm.shape[1] < 2 or bcm.size > 5_000_000:
        raise ValueError("NOAA grid outside budget")
    if _text(projection["sweep_angle_axis"]) != "x":
        raise ValueError("unexpected NOAA sweep axis")
    a,b,height,longitude = (float(_attribute_scalar(projection[k])) for k in ("semi_major_axis","semi_minor_axis","perspective_point_height","longitude_of_projection_origin"))
    if not (6350000 <= b <= 6365000 and 6370000 <= a <= 6400000 and 35700000 <= height <= 35900000 and -76 <= longitude <= -74):
        raise ValueError("unexpected NOAA projection")
    dx, dy = float(np.median(np.diff(x))), float(np.median(np.diff(y)))
    if (not 5.5e-5 <= dx <= 5.7e-5 or not -5.7e-5 <= dy <= -5.5e-5 or
            not np.allclose(np.diff(x), dx, rtol=0, atol=1e-10) or
            not np.allclose(np.diff(y), dy, rtol=0, atol=1e-10) or
            not np.all(np.isfinite(x)) or not np.all(np.isfinite(y))):
        raise ValueError("unexpected NOAA scan spacing")
    good = (dqf == 0) & ((bcm == 0) | (bcm == 1))
    if not np.any(good):
        raise ValueError("NOAA frame has no good-quality pixels")
    values = np.where(good, bcm, 255).astype(np.uint8)
    values.setflags(write=False)
    return Frame(int(ended), values, float(x[0]), float(y[0]), dx, dy, math.radians(longitude), a, b, height+a)


def _decode(blob, expected_end):
    import h5py
    import numpy as np
    if not blob.startswith(HDF5):
        raise ValueError("NOAA object is not NetCDF4")
    with h5py.File(io.BytesIO(blob), "r") as nc:
        bcm, dqf = nc["BCM"], nc["DQF"]
        if bcm.ndim != 2 or bcm.size > 5_000_000 or dqf.shape != bcm.shape or bcm.dtype.itemsize > 2 or dqf.dtype.itemsize > 2:
            raise ValueError("NOAA grid outside budget")
        coords = []
        for name, size in (("x", bcm.shape[1]), ("y", bcm.shape[0])):
            v = nc[name]
            if v.shape != (size,):
                raise ValueError("unexpected NOAA axis size")
            coords.append(np.asarray(v, dtype=np.float64) * float(_attribute_scalar(v.attrs["scale_factor"])) + float(_attribute_scalar(v.attrs["add_offset"])))
        end = datetime.fromisoformat(_text(nc.attrs["time_coverage_end"]).replace("Z", "+00:00"))
        if end.tzinfo is None:
            raise ValueError("missing NOAA timezone")
        return _make_frame(bcm[:], dqf[:], *coords, nc["goes_imager_projection"].attrs,
                           nc.attrs["platform_ID"], end.timestamp(), expected_end)


def _grid_index(frame, lat, lon):
    """GOES ABI x-sweep fixed-grid forward transform and nearest categorical sample."""
    import numpy as np
    eccentricity = 1 - (frame.b/frame.a)**2
    sin_lat, cos_lat = np.sin(lat), np.cos(lat)
    normal = frame.a / np.sqrt(1 - eccentricity*sin_lat**2)
    x = normal*cos_lat*np.cos(lon-frame.lon0)
    y = normal*cos_lat*np.sin(lon-frame.lon0)
    z = normal*(1-eccentricity)*sin_lat
    sx = frame.h-x
    view = (sx*x - y*y) / frame.a**2 - z*z/frame.b**2 > 0
    x_angle = np.arctan2(y, np.hypot(sx,z))
    y_angle = np.arctan2(z,sx)
    ix = np.rint((x_angle-frame.x0)/frame.dx).astype(np.int32)
    iy = np.rint((y_angle-frame.y0)/frame.dy).astype(np.int32)
    rows, cols = frame.values.shape
    valid = view & (ix>=0) & (ix<cols) & (iy>=0) & (iy<rows)
    return valid, np.clip(iy,0,rows-1), np.clip(ix,0,cols-1)


def _sample(frame, lat, lon):
    import numpy as np
    valid, iy, ix = _grid_index(frame, lat, lon)
    return np.where(valid, frame.values[iy, ix], 255).astype(np.uint8)


def _chunk(kind, data):
    return struct.pack(">I", len(data))+kind+data+struct.pack(">I", zlib.crc32(kind+data))


def render_tile(frame, z, x, y):
    import numpy as np
    if not all(type(v) is int for v in (z,x,y)) or not 0 <= z <= MAX_Z or not (0 <= x < 2**z and 0 <= y < 2**z):
        raise ValueError("cloud tile outside bounds")
    axis = (np.arange(TILE)+0.5)/TILE
    span = 2**z
    lon = ((x+axis)/span * 2*np.pi-np.pi)[None,:]
    lat = np.arctan(np.sinh(np.pi*(1-2*(y+axis)/span)))[:,None]
    valid, iy, ix = _grid_index(frame,lat,lon)
    value = np.where(valid, frame.values[iy,ix], 255)
    known = np.count_nonzero(value != 255)
    cloud = value == 1
    coverage = "none" if not known else "full" if known == value.size else "partial"
    rgba = np.zeros((TILE,TILE,4), dtype=np.uint8)
    rgba[cloud] = (*CLOUD_RGB, BASE_CLOUD_ALPHA)
    if frame.texture is not None:
        shade = frame.texture[iy,ix]
        textured = cloud & (shade > 0)
        if np.any(textured):
            fraction = (shade[textured].astype(np.float32)-1) / 254
            cold = np.asarray(BLUE_COLD_RGB,dtype=np.float32)
            warm = np.asarray(BLUE_WARM_RGB,dtype=np.float32)
            rgba[:,:,:3][textured] = np.rint(cold + (warm-cold)*fraction[:,None]).astype(np.uint8)
            rgba[:,:,3][textured] = BLUE_CLOUD_ALPHA
    lines = np.zeros((TILE,TILE*4+1),dtype=np.uint8)
    lines[:,1:] = rgba.reshape(TILE,TILE*4)
    png = b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", struct.pack(">IIBBBBB",TILE,TILE,8,6,0,0,0))
    png += _chunk(b"IDAT", zlib.compress(lines.tobytes(),3)) + _chunk(b"IEND", b"")
    return png, coverage, bool(np.any(cloud))


def _matching_ir(read, key, end, now):
    maskprefix, filename = key.rsplit("/", 1)
    match = FILE_RE.fullmatch(filename)
    if not match:
        return None
    start = match[1]
    prefix = maskprefix.replace(PRODUCT, "ABI-L2-CMIPC", 1) + "/"
    stem = filename.replace("ABI-L2-ACMC", "ABI-L2-CMIPC", 1).replace("_G19_s", "C13_G19_s", 1)
    select = prefix + stem.split("_e", 1)[0] + "_e"
    query = urlencode({"list-type":"2", "prefix":select, "max-keys":4})
    root = ET.fromstring(read("/?"+query, MAX_LIST))
    matches = []
    for node in root.findall("{*}Contents"):
        path = node.findtext("{*}Key", "")
        size = node.findtext("{*}Size", "")
        candidate = IR_RE.fullmatch(path[len(prefix):]) if path.startswith(select) else None
        if (not candidate or candidate[1] != start or not size.isdecimal() or len(size) > 8
                or not 0 < int(size) <= MAX_IR_OBJECT):
            continue
        ended, created = (_key_time(candidate[i]) for i in (2,3))
        if abs(ended-end) <= 2 and ended <= created <= now+30:
            matches.append((abs(ended-end), path, ended))
    if not matches:
        return None
    _, path, ended = min(matches)
    return read("/"+quote(path,safe="/"), MAX_IR_OBJECT), ended


def _decode_ir(blob, expected_end, frame):
    import h5py
    import numpy as np
    if not blob.startswith(HDF5):
        raise ValueError("invalid C13 object")
    with h5py.File(io.BytesIO(blob), "r") as nc:
        ended = datetime.fromisoformat(_text(nc.attrs["time_coverage_end"]).replace("Z","+00:00"))
        band = _attribute_scalar(nc["band_id"][()])
        if (_text(nc.attrs["platform_ID"]) != "G19" or ended.tzinfo is None
                or abs(ended.timestamp()-expected_end) >= 1 or band != 13):
            raise ValueError("C13 not from matched scan")
        projection=nc["goes_imager_projection"].attrs
        expected = {"semi_major_axis":frame.a, "semi_minor_axis":frame.b,
                    "perspective_point_height":frame.h-frame.a,
                    "longitude_of_projection_origin":math.degrees(frame.lon0)}
        if _text(projection["sweep_angle_axis"]) != "x" or any(
            not math.isclose(float(_attribute_scalar(projection[k])), value, abs_tol=1e-5)
            for k,value in expected.items()):
            raise ValueError("C13 projection does not match mask")
        for axis, expected_size, origin, step in (
                ("x",frame.values.shape[1],frame.x0,frame.dx),
                ("y",frame.values.shape[0],frame.y0,frame.dy)):
            dataset = nc[axis]
            if dataset.shape != (expected_size,):
                raise ValueError("C13 grid does not match mask")
            coords = (np.asarray(dataset,dtype=np.float64)*float(_attribute_scalar(dataset.attrs["scale_factor"]))
                      +float(_attribute_scalar(dataset.attrs["add_offset"])))
            if not np.allclose(coords,origin+step*np.arange(expected_size),rtol=0,atol=2e-8):
                raise ValueError("C13 samples do not align with mask")
        cmi, dqf = nc["CMI"], nc["DQF"]
        if (cmi.shape != frame.values.shape or dqf.shape != cmi.shape or cmi.dtype.kind not in "iu"
                or cmi.dtype.itemsize > 2 or dqf.dtype.itemsize > 2 or _text(cmi.attrs["units"]) != "K"):
            raise ValueError("invalid C13 fields")
        raw, quality = cmi[:], dqf[:]
        scale = float(_attribute_scalar(cmi.attrs["scale_factor"]))
        offset = float(_attribute_scalar(cmi.attrs["add_offset"]))
        fill = _attribute_scalar(cmi.attrs["_FillValue"])
        if not (0 < scale <= 1 and -200 <= offset <= 400):
            raise ValueError("invalid C13 scale")
        # Only the binary cloud mask decides where to draw. Good infrared samples
        # modulate shading within that mask; this is not optical depth or amount.
        kelvin = raw.astype(np.float32)*scale+offset
        valid = (quality == 0) & (raw != fill) & (kelvin >= 170) & (kelvin <= 330) & (frame.values == 1)
        if not np.any(valid):
            return frame
        shade = np.zeros(frame.values.shape, dtype=np.uint8)
        fraction = np.clip((kelvin[valid]-COLOR_MIN_K)/(COLOR_MAX_K-COLOR_MIN_K),0,1)
        shade[valid] = 1 + np.rint(fraction*254).astype(np.uint8)
        shade.setflags(write=False)
        return replace(frame,texture=shade)


def load_latest(fetch, now, after=None, decode=_decode):
    """fetch(fixed full URL, byte cap) -> bytes; return latest good Frame or None."""
    hour = datetime.fromtimestamp(now,timezone.utc)
    for date in (hour,hour-timedelta(hours=1)):
        prefix = _hour_prefix(date)
        query = urlencode({"list-type":"2","prefix":prefix,"max-keys":24})
        matches = _objects(fetch(BUCKET+"/?"+query,MAX_LIST),prefix,now)
        if matches:
            end,key = max(matches)
            if after is not None and int(end) <= after:
                return None
            return decode(fetch(BUCKET+"/"+quote(key,safe="/"),MAX_OBJECT),end)
        if hour.minute >= 15:
            break
    return None


class CloudService:
    def __init__(self, read=_public_get, decode=_decode, clock=time.time, mono=time.monotonic, enhance=True):
        self.read, self.decode, self.clock, self.mono = read, decode, clock, mono
        self.enhance = enhance
        self.lock = threading.Lock()
        self.render_slots = threading.BoundedSemaphore(3)
        self.refreshing = False
        self.retry = 0
        self.frames = OrderedDict()
        self.tiles = OrderedDict()

    def frame(self):
        """Return the latest still-current observed end timestamp; None if unavailable."""
        now = self.clock()
        with self.lock:
            if self.refreshing or self.mono() < self.retry:
                return self._latest(now)
            self.refreshing = True
            self.retry = self.mono() + MIN_REFRESH
            existing = self._latest(now)
        decoded = None
        try:
            hour = datetime.fromtimestamp(now,timezone.utc)
            matches = []
            for date in (hour,hour-timedelta(hours=1)):
                prefix = _hour_prefix(date)
                query = urlencode({"list-type":"2","prefix":prefix,"max-keys":24})
                matches = _objects(self.read("/?"+query,MAX_LIST),prefix,now)
                if matches or hour.minute >= 15:
                    break
            if matches:
                end,key = max(matches)
                if existing is None or int(end) > existing:
                    decoded = self.decode(self.read("/"+quote(key,safe="/"),MAX_OBJECT),end)
                    if self.enhance and decoded is not None:
                        infrared = _matching_ir(self.read, key, end, now)
                        if infrared is not None:
                            decoded = _decode_ir(*infrared, decoded)
        except Exception:
            # Optional cloud layer fails closed, never displays a synthetic or
            # stale replacement; the rest of the main app remains functional.
            pass
        finally:
            with self.lock:
                self.refreshing = False
                if decoded is not None:
                    self.frames[decoded.stamp] = decoded
                now = self.clock()
                for stamp in tuple(self.frames):
                    if not 0 <= now-stamp <= MAX_AGE:
                        self.frames.pop(stamp,None)
                while len(self.frames)>2:
                    self.frames.popitem(last=False)
                for key in tuple(self.tiles):
                    if key[0] not in self.frames:
                        self.tiles.pop(key,None)
                return self._latest(now)

    def _latest(self, now):
        return max((s for s in self.frames if 0<=now-s<=MAX_AGE),default=None)

    def tile(self, stamp, z, x, y):
        """Return (png bytes, coverage, cloud-present), None if frame unavailable;
        BlockingIOError if all bounded render slots are occupied."""
        with self.lock:
            frame = self.frames.get(stamp)
            if not frame or not 0 <= self.clock()-stamp <= MAX_AGE:
                return None
            key = stamp,z,x,y
            if key in self.tiles:
                self.tiles.move_to_end(key)
                return self.tiles[key]
        if not self.render_slots.acquire(blocking=False):
            raise BlockingIOError("cloud tile renderer busy")
        try:
            value = render_tile(frame,z,x,y)
        finally:
            self.render_slots.release()
        with self.lock:
            if stamp not in self.frames or not 0 <= self.clock()-stamp <= MAX_AGE:
                return None
            self.tiles[key] = value
            if len(self.tiles)>128:
                self.tiles.popitem(last=False)
        return value


SERVICE = CloudService()
