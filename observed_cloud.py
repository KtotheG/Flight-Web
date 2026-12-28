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



RENDER_WAIT = 2.0  # seconds a tile request may wait for a render slot

def _safe_xml_root(xml):
    """v33 static audit (B314/S314): parse NOAA S3 listing XML only after rejecting
    any DOCTYPE or ENTITY declaration, so external-entity and entity-expansion
    payloads are refused before ElementTree sees them. S3 ListBucketResult never
    carries a DTD."""
    probe = xml if isinstance(xml, (bytes, bytearray)) else str(xml).encode("utf-8", "replace")
    upper = bytes(probe).upper().replace(b"\x00", b"")  # also catches UTF-16 encoded declarations
    if b"<!DOCTYPE" in upper or b"<!ENTITY" in upper:
        raise ValueError("XML document type or entity declarations are not allowed")
    return ET.fromstring(xml)  # noqa: S314 # nosec B314 - guarded above: DOCTYPE/ENTITY declarations rejected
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
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
IR_RE = re.compile(r"OR_ABI-L2-CMIPC-M[346]C13_G19_s(\d{14})_e(\d{14})_c(\d{14})\.nc")
FILE_RE = re.compile(r"OR_ABI-L2-ACMC-M[346]_G19_s(\d{14})_e(\d{14})_c(\d{14})\.nc")


def _key_time(stamp):
    return datetime.strptime(stamp[:13], "%Y%j%H%M%S").replace(tzinfo=timezone.utc).timestamp() + int(stamp[-1]) / 10


def _hour_prefix(moment):
    return f"{PRODUCT}/{moment:%Y/%j/%H}/"


def _objects(xml, prefix, now):
    root = _safe_xml_root(xml)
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
    depth: object = None  # Optional float32 cloud optical depth (COD), NaN where unavailable.
    source: str = "GOES-19"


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
    if _text(platform) not in ("G19", "G18") or not 0 <= abs(ended - expected_end) < 1:
        raise ValueError("wrong NOAA frame")
    if bcm.ndim != 2 or bcm.shape != dqf.shape or bcm.shape != (len(y), len(x)):
        raise ValueError("invalid NOAA grid dimensions")
    if bcm.shape[0] < 2 or bcm.shape[1] < 2 or bcm.size > 5_000_000:
        raise ValueError("NOAA grid outside budget")
    if _text(projection["sweep_angle_axis"]) != "x":
        raise ValueError("unexpected NOAA sweep axis")
    a,b,height,longitude = (float(_attribute_scalar(projection[k])) for k in ("semi_major_axis","semi_minor_axis","perspective_point_height","longitude_of_projection_origin"))
    if not (6350000 <= b <= 6365000 and 6370000 <= a <= 6400000 and 35700000 <= height <= 35900000 and ((-76 <= longitude <= -74) if _text(platform) == "G19" else (-138 <= longitude <= -136))):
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


def _fractional_index(frame, lat, lon):
    """GOES ABI fixed-grid transform returning continuous (unrounded) sample coordinates."""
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
    return view, (y_angle-frame.y0)/frame.dy, (x_angle-frame.x0)/frame.dx


FEATHER_LO, FEATHER_HI = 0.2, 0.8
DEPTH_MIN_FACTOR = 0.45  # thinnest observed cloud keeps 45% of its opacity  # cloud-fraction range mapped smoothly to opacity


def _smoothstep(t):
    import numpy as np
    t = np.clip(t, 0.0, 1.0)
    return t*t*(3-2*t)


def _blur(field, sigma):
    """Separable Gaussian blur (numpy only) to round off satellite-grid stair steps."""
    import numpy as np
    radius = max(1, int(round(3*sigma)))
    k = np.exp(-0.5*(np.arange(-radius, radius+1)/sigma)**2)
    k /= k.sum()
    out = field
    for axis in (0, 1):
        pad = [(0, 0), (0, 0)]
        pad[axis] = (radius, radius)
        padded = np.pad(out, pad, mode='edge')
        acc = np.zeros_like(out)
        for i, w in enumerate(k):
            sl = [slice(None), slice(None)]
            sl[axis] = slice(i, i + out.shape[axis])
            acc += w*padded[tuple(sl)]
        out = acc
    return out


def _render_rgba(frame, z, x, y, pad=0, with_mask=False):
    """Render one Web Mercator tile.

    v31: the binary 2 km cloud mask is resampled with bilinear interpolation of
    the cloud fraction plus a smooth opacity curve, and the infrared shade is
    interpolated the same way, so cloud edges become soft and continuous instead
    of stair-stepped nearest-neighbour blocks. Coverage status and whole-tile
    presence still come from the nearest categorical sample, unchanged.
    """
    import numpy as np
    if not all(type(v) is int for v in (z,x,y)) or not 0 <= z <= MAX_Z or not (0 <= x < 2**z and 0 <= y < 2**z):
        raise ValueError("cloud tile outside bounds")
    size = TILE + 2*pad
    axis = (np.arange(-pad, TILE+pad)+0.5)/TILE
    span = 2**z
    lon = ((x+axis)/span * 2*np.pi-np.pi)[None,:]
    lat = np.arctan(np.sinh(np.pi*(1-2*(y+axis)/span)))[:,None]
    valid, iy, ix = _grid_index(frame,lat,lon)
    value = np.where(valid, frame.values[iy,ix], 255)
    centre = value[pad:pad+TILE, pad:pad+TILE]
    known = np.count_nonzero(centre != 255)
    cloud = centre == 1
    coverage = "none" if not known else "full" if known == centre.size else "partial"
    rgba = np.zeros((size,size,4), dtype=np.uint8)
    view, fy, fx = _fractional_index(frame, lat, lon)
    rows, cols = frame.values.shape
    fy = np.broadcast_to(fy, (size,size)); fx = np.broadcast_to(fx, (size,size))
    view = np.broadcast_to(view, (size,size))
    y0 = np.floor(fy).astype(np.int32); x0 = np.floor(fx).astype(np.int32)
    wy = (fy-y0).astype(np.float32); wx = (fx-x0).astype(np.float32)
    inside = view & (fy >= -0.5) & (fy <= rows-0.5) & (fx >= -0.5) & (fx <= cols-0.5)
    corners = []
    depth_corners = []
    for dy, dx in ((0,0),(0,1),(1,0),(1,1)):
        yy = np.clip(y0+dy, 0, rows-1); xx = np.clip(x0+dx, 0, cols-1)
        tex = None if frame.texture is None else frame.texture[yy,xx]
        corners.append((frame.values[yy,xx], tex, ((wy if dy else 1-wy) * (wx if dx else 1-wx)).astype(np.float32)))
        depth_corners.append(np.zeros((size,size),dtype=np.float32) if frame.depth is None else frame.depth[yy,xx])
    known_w = sum(w*(v != 255) for v, _, w in corners)
    cloud_w = sum(w*(v == 1) for v, _, w in corners)
    fraction = np.where(known_w > 1e-6, cloud_w/np.maximum(known_w, 1e-6), 0.0)
    # Pixels whose nearest sample is unknown stay transparent (never invent cloud there).
    paintable = inside & (value != 255) & (known_w > 1e-6)
    opacity = _smoothstep((fraction-FEATHER_LO)/(FEATHER_HI-FEATHER_LO))
    opacity = np.where(paintable, opacity, 0.0).astype(np.float32)
    if frame.texture is None:
        rgb = np.broadcast_to(np.asarray(CLOUD_RGB, dtype=np.float32), (size,size,3))
        base_alpha = np.full((size,size), float(BASE_CLOUD_ALPHA), dtype=np.float32)
    else:
        shade_w = sum(w*((v == 1) & (t > 0)) for v, t, w in corners)
        shade_sum = sum(w*np.where((v == 1) & (t > 0), t, 0).astype(np.float32) for v, t, w in corners)
        has_shade = shade_w > 1e-6
        shade = np.where(has_shade, shade_sum/np.maximum(shade_w, 1e-6), 0.0)
        tone = np.clip((shade-1)/254, 0, 1)[...,None]
        cold = np.asarray(BLUE_COLD_RGB, dtype=np.float32); warm = np.asarray(BLUE_WARM_RGB, dtype=np.float32)
        rgb = np.where(has_shade[...,None], cold + (warm-cold)*tone, np.asarray(CLOUD_RGB, dtype=np.float32))
        base_alpha = np.where(has_shade, float(BLUE_CLOUD_ALPHA), float(BASE_CLOUD_ALPHA)).astype(np.float32)
    if frame.depth is not None:
        # v31: optical depth gives natural cloud density: thin wisps stay
        # translucent, thick cloud decks become denser and brighter.
        depth_w = sum(w*np.where((v == 1) & np.isfinite(d), d, 0).astype(np.float32)
                      for (v, _, w), d in zip(corners, depth_corners))
        depth_s = sum(w*((v == 1) & np.isfinite(d)) for (v, _, w), d in zip(corners, depth_corners))
        has_depth = depth_s > 1e-6
        cod = np.where(has_depth, depth_w/np.maximum(depth_s, 1e-6), 0.0)
        density = np.clip(np.log1p(np.maximum(cod, 0.0))/np.log1p(30.0), 0.0, 1.0)
        factor = np.where(has_depth, DEPTH_MIN_FACTOR + (1.0-DEPTH_MIN_FACTOR)*density, 1.0)
        opacity = opacity*factor.astype(np.float32)
        lift = np.where(has_depth, 0.22*density, 0.0)[...,None]
        rgb = rgb + (255.0-rgb)*lift  # luminous cores for thick clouds
    alpha = np.rint(base_alpha*opacity).astype(np.uint8)
    drawn = alpha > 0
    rgba[...,:3] = np.where(drawn[...,None], np.rint(rgb), 0).astype(np.uint8)
    rgba[...,3] = alpha
    if with_mask:
        return rgba, coverage, bool(np.any(cloud)), paintable
    return rgba, coverage, bool(np.any(cloud))


BLUR_PAD = 10


def render_tile(frame, z, x, y):
    """Render one Web Mercator tile with v31 smoothing.

    The tile is computed with a margin, softly blurred (premultiplied colour and
    opacity) and cropped, so GOES fixed-grid stair steps dissolve into smooth
    cloud edges without seams between neighbouring tiles. Coverage and presence
    still come from the nearest categorical sample.
    """
    import numpy as np
    rgba, coverage, present, paintable = _render_rgba(frame, z, x, y, BLUR_PAD, with_mask=True)
    a = rgba[...,3].astype(np.float32)/255.0
    prem = rgba[...,:3].astype(np.float32)*a[...,None]
    # Blur radius grows as tiles resolve finer detail than the 2 km source grid.
    sigma = 1.2 + 0.9*max(0, z-6)
    a_b = _blur(a, sigma)
    prem_b = np.stack([_blur(prem[...,c], sigma) for c in range(3)], axis=-1)
    out = np.zeros((TILE,TILE,4), dtype=np.uint8)
    safe = a_b > 1e-3
    colour = np.where(safe[...,None], prem_b/np.maximum(a_b, 1e-3)[...,None], 0.0)
    p = BLUR_PAD
    out[...,:3] = np.clip(np.rint(colour), 0, 255).astype(np.uint8)[p:p+TILE, p:p+TILE]
    out[...,3] = np.clip(np.rint(a_b*255.0), 0, 255).astype(np.uint8)[p:p+TILE, p:p+TILE]
    out[out[...,3] == 0] = 0
    # v33 follow-up (v31 HOLD): re-apply the validity mask AFTER the blur so
    # smoothing never bleeds cloud into cells whose measurement is missing.
    missing = ~paintable[p:p+TILE, p:p+TILE]
    out[missing] = 0
    lines = np.zeros((TILE,TILE*4+1),dtype=np.uint8)
    lines[:,1:] = out.reshape(TILE,TILE*4)
    png = PNG_SIGNATURE + _chunk(b"IHDR", struct.pack(">IIBBBBB",TILE,TILE,8,6,0,0,0))
    png += _chunk(b"IDAT", zlib.compress(lines.tobytes(),3)) + _chunk(b"IEND", b"")
    return png, coverage, present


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
    root = _safe_xml_root(read("/?"+query, MAX_LIST))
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


def _satellite_read(read, bucket):
    """Wrap the GOES-19 reader so secondary GOES-18 paths ('g18:/...') reach the GOES-18 bucket."""
    def wrapped(path, limit):
        if path.startswith('g18:'):
            return read(bucket + path[4:], limit)
        return read(path, limit)
    return wrapped


def _goes18_objects(xml, prefix, now):
    root = _safe_xml_root(xml)
    if root.tag.rsplit('}', 1)[-1] != 'ListBucketResult':
        raise ValueError('invalid NOAA list')
    result = []
    pattern = re.compile(r'OR_ABI-L2-ACMC-M[346]_G18_s(\d{14})_e(\d{14})_c(\d{14})\.nc')
    for node in root.findall('{*}Contents'):
        key = node.findtext('{*}Key', '')
        size = node.findtext('{*}Size', '')
        if not key.startswith(prefix) or not size.isdecimal() or len(size) > 10 or not 0 < int(size) <= MAX_OBJECT:
            continue
        match = pattern.fullmatch(key[len(prefix):])
        if not match:
            continue
        start, end, created = (_key_time(t) for t in match.groups())
        if 0 < end-start <= 360 and end <= created <= now + 30 and 0 <= now-end <= MAX_AGE:
            result.append((end, key))
    return result

COD_RE = re.compile(r'OR_ABI-L2-CODC-M[346]_G(19|18)_s(\d{14})_e(\d{14})_c(\d{14})\.nc')
BUCKET18 = 'https://noaa-goes18.s3.amazonaws.com'
MAX_COD_OBJECT = 8 * 1024 * 1024


def _matching_cod(read, key, end, now, satellite='19'):
    """Find the same-scan CONUS cloud optical depth file (free NOAA, no key).

    COD is published a few minutes after the cloud mask, so when the same-scan
    file is not out yet, use the newest earlier COD within 20 minutes."""
    m = re.search(r'_s(\d{14})_e', key)
    if not m:
        return None
    start = m.group(1)
    start_t = _key_time(start)
    best = None
    for moment in (datetime.fromtimestamp(start_t, timezone.utc), datetime.fromtimestamp(start_t - 3600, timezone.utc)):
        prefix = 'ABI-L2-CODC/' + moment.strftime('%Y/%j/%H') + '/'
        query = urlencode({'list-type': '2', 'prefix': prefix, 'max-keys': 16})
        try:
            root = _safe_xml_root(read('/?' + query, MAX_LIST))
        except Exception:
            continue
        for node in root.findall('{*}Contents'):
            path = node.findtext('{*}Key', '')
            size = node.findtext('{*}Size', '')
            cand = COD_RE.fullmatch(path[len(prefix):]) if path.startswith(prefix) else None
            if not cand or cand.group(1) != satellite or not size.isdecimal() or not 0 < int(size) <= MAX_COD_OBJECT:
                continue
            cod_start = _key_time(cand.group(2))
            lag = start_t - cod_start
            if -60 <= lag <= 1200 and (best is None or abs(lag) < best[0]):
                best = (abs(lag), path)
        if best is not None and best[0] < 1:
            break
    if best is None:
        return None
    return read('/' + quote(best[1], safe='/'), MAX_COD_OBJECT)


def _decode_cod(blob, frame):
    import h5py
    import numpy as np
    if not blob.startswith(HDF5):
        raise ValueError('invalid COD object')
    with h5py.File(io.BytesIO(blob), 'r') as nc:
        cod = nc['COD']
        if cod.shape != frame.values.shape:
            raise ValueError('COD grid does not match mask')
        for axis, origin, step in (('x', frame.x0, frame.dx), ('y', frame.y0, frame.dy)):
            d = nc[axis]
            coords = (np.asarray(d, dtype=np.float64) * float(_attribute_scalar(d.attrs['scale_factor']))
                      + float(_attribute_scalar(d.attrs['add_offset'])))
            if coords.shape != (frame.values.shape[1 if axis == 'x' else 0],) or not np.allclose(
                    coords, origin + step * np.arange(coords.shape[0]), rtol=0, atol=2e-8):
                raise ValueError('COD samples do not align with mask')
        raw = cod[:]
        scale = float(np.asarray(cod.attrs['scale_factor']).reshape(-1)[0])
        fill = np.asarray(cod.attrs.get('_FillValue', 65535)).reshape(-1)[0]
        depth = raw.astype(np.float32) * scale
        depth[raw == fill] = np.nan
        depth.setflags(write=False)
        return replace(frame, depth=depth)


def _goes18_newest(read, now):
    """Newest GOES-18 CONUS cloud-mask listing (end, key) without downloading it."""
    hour = datetime.fromtimestamp(now, timezone.utc)
    for date in (hour, hour - timedelta(hours=1)):
        prefix = _hour_prefix(date)
        query = urlencode({'list-type': '2', 'prefix': prefix, 'max-keys': 24})
        listing = read('g18:/?' + query, MAX_LIST)
        matches = _goes18_objects(listing, prefix, now)
        if matches:
            end, key = max(matches)
            return end, key
        if hour.minute >= 15:
            break
    return None


def _goes18_fetch(read, key, end, decode=None):
    blob = read('g18:/' + quote(key, safe='/'), MAX_OBJECT)
    frame = replace((decode or _decode)(blob, end), source='GOES-18')
    return frame, key, end


def _goes18_latest(read, now):
    """Secondary cloud-mask source: GOES-18 (West) CONUS cloud mask."""
    newest = _goes18_newest(read, now)
    if newest is None:
        return None
    return _goes18_fetch(read, newest[1], newest[0])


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
        # Satellite ("19"/"18") that produced each cached frame stamp.
        self.sources = {}
        self.source = None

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
        satellite = "19"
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
        except Exception:
            matches, decoded = [], None
        if not matches and decoded is None:
            # v31: secondary free cloud-mask source, GOES-18 (West) CONUS ACMC.
            try:
                newest18 = _goes18_newest(self.read, now)
                if newest18 is not None:
                    end18, key18 = newest18
                    with self.lock:
                        current = self._latest(self.clock())
                    # Only download GOES-18 when it is strictly newer than the cached
                    # frame. The same or an older GOES-18 scan is never re-downloaded,
                    # and GOES-18 never replaces a GOES-19 frame with the same time.
                    if current is None or int(end18) > current:
                        frame18, key18, end18 = _goes18_fetch(self.read, key18, end18, self.decode)
                        decoded, key, end, satellite = frame18, "g18:/" + key18, end18, "18"
                        matches = [(end18, key18)]
            except Exception:
                decoded = None
        try:
            if self.enhance and decoded is not None:
                reader = self.read if satellite == "19" else (lambda path, limit: self.read("g18:" + path, limit))
                try:
                    if satellite == "19":
                        infrared = _matching_ir(reader, key, end, now)
                        if infrared is not None:
                            decoded = _decode_ir(*infrared, decoded)
                except Exception:
                    pass
                try:
                    cod = _matching_cod(reader, key.replace("g18:/", "", 1), end, now, satellite)
                    if cod is not None:
                        decoded = _decode_cod(cod, decoded)
                except Exception:
                    pass
        except Exception:
            # Optional cloud layer fails closed, never displays a synthetic or
            # stale replacement; the rest of the main app remains functional.
            pass
        finally:
            with self.lock:
                self.refreshing = False
                if decoded is not None:
                    previous = self.frames.get(decoded.stamp)
                    if previous is not None and self.sources.get(decoded.stamp, "19") != satellite:
                        # Never mix tiles rendered from two satellites under one stamp.
                        for tile_key in tuple(self.tiles):
                            if tile_key[0] == decoded.stamp:
                                self.tiles.pop(tile_key, None)
                    self.frames[decoded.stamp] = decoded
                    self.sources[decoded.stamp] = satellite
                now = self.clock()
                for stamp in tuple(self.frames):
                    if not 0 <= now-stamp <= MAX_AGE:
                        self.frames.pop(stamp,None)
                while len(self.frames)>2:
                    self.frames.popitem(last=False)
                for stamp in tuple(self.sources):
                    if stamp not in self.frames:
                        self.sources.pop(stamp, None)
                latest = self._latest(now)
                self.source = self.sources.get(latest) if latest is not None else None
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
        # FC-77: a cold open asks for ~72 cloud tiles at once; wait briefly for a render
        # slot instead of answering 429 (each 429 costs a retry and edge request budget).
        if not self.render_slots.acquire(timeout=RENDER_WAIT):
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
