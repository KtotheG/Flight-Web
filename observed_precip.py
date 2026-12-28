"""NOAA MRMS Surface Precipitation Rate (CONUS, GRIB2 PNG subset)."""
import datetime
import gzip
import io
import math
import struct
import threading
import time
import zlib
from collections import OrderedDict
from dataclasses import dataclass
from PIL import Image

SOURCE = 'https://mrms.ncep.noaa.gov/2D/PrecipRate/MRMS_PrecipRate.latest.grib2.gz'
MAX_COMPRESSED = 4 * 1024 * 1024
MAX_GRIB = 6 * 1024 * 1024
MAX_AGE = 600
MAX_ZOOM = 9
DIM = (7000, 3500)
GRID = bytes.fromhex('0000004803000175d720000000000201006128ee01006152b0010060ff2700001b5800000dac00000001000f4240034728380db59908300131408911e18f76000027100000271000')
RGBA = tuple(bytes.fromhex(s) for s in ('00000000','60c5ff90','21a1ecae','1bbb89c0','ffdb45cc','ff8539d8','e54252e4'))
THRESHOLDS = (.5, 2, 5, 15, 35)

@dataclass(frozen=True)
class Frame:
    stamp: int
    image: Image.Image
    ref: float
    exponent: int
    decimal: int

@dataclass(frozen=True)
class Tile:
    png: bytes
    coverage: str
    wet: bool

def _require(ok):
    if not ok:
        raise ValueError('invalid NOAA precipitation frame')

def _signed(data):
    raw = int.from_bytes(data, 'big')
    sign = 1 << (8 * len(data) - 1)
    return -(raw ^ sign) if raw & sign else raw

def _fresh(stamp, now):
    return -60 <= now - stamp <= MAX_AGE

def fresh(stamp, now):
    """v34: public freshness check (MAX_AGE window) used before leaving the source loop."""
    return _fresh(stamp, now)


def decode_grib(data, now):
    _require(0 < len(data) <= MAX_COMPRESSED)
    try:
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as inf:
            grib = inf.read(MAX_GRIB + 1)
    except (OSError, EOFError, zlib.error) as exc:
        raise ValueError('invalid NOAA precipitation compression') from exc
    _require(20 <= len(grib) <= MAX_GRIB and grib[:8] == b'GRIB\0\0\xd1\x02' and
             int.from_bytes(grib[8:16], 'big') == len(grib) and grib[-4:] == b'7777')
    sections = {}
    cursor = 16
    for number in (1, 3, 4, 5, 6, 7):
        _require(cursor + 5 <= len(grib) - 4)
        length = int.from_bytes(grib[cursor:cursor + 4], 'big')
        _require(length >= 5 and cursor + length <= len(grib) - 4 and grib[cursor + 4] == number)
        sections[number] = grib[cursor:cursor + length]
        cursor += length
    _require(cursor == len(grib) - 4)
    ident, product, packed = sections[1], sections[4], sections[5]
    _require(len(ident) == 21 and ident[5:9] == b'\x00\xa1\x00\x00' and ident[11] == 3)
    stamp = int(datetime.datetime(int.from_bytes(ident[12:14], 'big'), *ident[14:19],
                                  tzinfo=datetime.timezone.utc).timestamp())
    _require(_fresh(stamp, now) and sections[3] == GRID)
    _require(len(product) == 34 and product[5:11] == b'\x00\x00\x00\x00\x06\x01' and product[17:22] == b'\0\0\0\0\0')
    _require(len(packed) == 21 and packed[5:11] == b'\x01\x75\xd7\x20\x00\x29' and
             packed[19:21] == b'\x10\x00' and sections[6][5:] == b'\xff')
    ref = struct.unpack('>f', packed[11:15])[0]
    exponent, decimal = _signed(packed[15:17]), _signed(packed[17:19])
    _require(math.isfinite(ref) and abs(ref) <= 10000 and abs(exponent) <= 16 and abs(decimal) <= 6)
    png = sections[7][5:]
    _require(png[:8] == b'\x89PNG\r\n\x1a\n' and png[12:16] == b'IHDR' and
             png[16:24] == struct.pack('>II', *DIM) and png[24:29] == b'\x10\0\0\0\0')
    try:
        with Image.open(io.BytesIO(png), formats=['PNG']) as checked:
            _require(checked.size == DIM and checked.mode == 'I;16')
            checked.verify()
        image = Image.open(io.BytesIO(png), formats=['PNG'])
        image.load()
    except OSError as exc:
        raise ValueError('invalid NOAA precipitation pixels') from exc
    return Frame(stamp, image, ref, exponent, decimal)

PRECIP_BLUR_PAD = 12


def _precip_blur(field, sigma):
    """Separable Gaussian blur (numpy only) to round off MRMS-grid stair steps."""
    import numpy as np
    radius = max(1, int(round(3 * sigma)))
    k = np.exp(-0.5 * (np.arange(-radius, radius + 1) / sigma) ** 2)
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
            acc += w * padded[tuple(sl)]
        out = acc
    return out


def render_tile(frame, z, x, y):
    """v31 polish: render with a margin, blur premultiplied colour and opacity,
    and crop, so ~1 km MRMS stair steps become smooth precipitation edges with
    no seams between neighbouring tiles. Coverage/wet flags stay categorical."""
    import numpy as np
    if not (1 <= z <= MAX_ZOOM and 0 <= x < 2**z and 0 <= y < 2**z):
        raise ValueError('invalid tile coordinate')
    span = 2**z * 256
    pad = PRECIP_BLUR_PAD
    idx = np.arange(-pad, 256 + pad) + 0.5
    columns = np.rint(((((x * 256 + idx) / span * 360 + 180) % 360) - 230.005) * 100).astype(int)
    rows = np.rint((54.995 - np.degrees(np.arctan(np.sinh(np.pi * (1 - 2 * (y * 256 + idx) / span))))) * 100).astype(int)
    image = np.asarray(frame.image)
    factor = 2.0 ** frame.exponent
    decimals = 10.0 ** (-frame.decimal)
    col_ok = (columns >= 0) & (columns < DIM[0])
    row_ok = (rows >= 0) & (rows < DIM[1])
    raw = image[np.clip(rows, 0, DIM[1] - 1)][:, np.clip(columns, 0, DIM[0] - 1)].astype(np.float64)
    rate = (raw * factor + frame.ref) * decimals
    inside = row_ok[:, None] & col_ok[None, :]
    valid = inside & (rate >= 0)
    wet_mask = valid & (rate > 0)
    colour_index = 1 + sum((rate >= t).astype(int) for t in THRESHOLDS)
    palette = np.asarray([list(c) for c in RGBA], dtype=np.float32)
    src = np.zeros(rate.shape + (4,), dtype=np.float32)
    src[wet_mask] = palette[np.clip(colour_index, 0, len(RGBA) - 1)[wet_mask]]
    a = src[..., 3] / 255.0
    prem = src[..., :3] * a[..., None]
    sigma = 1.0 + 0.8 * max(0, z - 6)
    a_b = _precip_blur(a, sigma)
    prem_b = np.stack([_precip_blur(prem[..., c], sigma) for c in range(3)], axis=-1)
    safe = a_b > 1e-3
    colour = np.where(safe[..., None], prem_b / np.maximum(a_b, 1e-3)[..., None], 0.0)
    out = np.zeros(rate.shape + (4,), dtype=np.uint8)
    out[..., :3] = np.clip(np.rint(colour), 0, 255).astype(np.uint8)
    out[..., 3] = np.clip(np.rint(a_b * 255.0), 0, 255).astype(np.uint8)
    out[out[..., 3] == 0] = 0
    # v33 follow-up (v31 HOLD): re-apply the validity mask AFTER the blur so
    # precipitation never bleeds into missing (negative-rate / out-of-domain) cells.
    out[~valid] = 0
    out = out[pad:pad + 256, pad:pad + 256]
    buf = io.BytesIO()
    Image.fromarray(out, 'RGBA').save(buf, format='PNG')
    seen = int(valid[pad:pad + 256, pad:pad + 256].sum())
    wet = bool(wet_mask[pad:pad + 256, pad:pad + 256].any())
    coverage = 'none' if not seen else ('full' if seen == 256 ** 2 else 'partial')
    return Tile(buf.getvalue(), coverage, wet)


class PrecipCache:
    def __init__(self):
        self._refresh = threading.Lock()
        self._lock = threading.Lock()
        self._slots = threading.BoundedSemaphore(2)
        self._frame = None
        self._prior = None
        self._prior_until = 0
        self._next_refresh = -math.inf
        self._tiles = OrderedDict()
        self._decoded = None  # v34: (payload bytes, frame) decoded by the source cascade

    def remember_decoded(self, data, frame):
        with self._lock:
            self._decoded = (data, frame)

    def current(self, now=None, stamp=None):
        if now is None:
            now = time.time()
        with self._lock:
            if self._prior and (now > self._prior_until or not _fresh(self._prior.stamp, now)):
                self._prior = None
            found = self._frame
            if stamp is not None and (not found or found.stamp != stamp):
                found = self._prior
                if found is not None and found.stamp != stamp:
                    found = None
        return found if found and _fresh(found.stamp, now) else None

    def latest(self, fetch, now=None, monotonic=None):
        clock = time.time if now is None else lambda: now
        elapsed = time.monotonic() if monotonic is None else monotonic
        if not self._refresh.acquire(blocking=False):
            return self.current(clock())
        try:
            if elapsed >= self._next_refresh:
                self._next_refresh = elapsed + 45
                try:
                    payload = fetch()
                    with self._lock:
                        remembered, self._decoded = self._decoded, None
                    if remembered is not None and remembered[0] is payload:
                        # v34: reuse the frame decoded by the source cascade.
                        frame = remembered[1]
                        if not _fresh(frame.stamp, clock()):
                            raise ValueError('MRMS frame expired')
                    else:
                        frame = decode_grib(payload, clock())
                except (ValueError, OSError, OverflowError):
                    return self.current(clock())
                with self._lock:
                    if self._frame is None or frame.stamp > self._frame.stamp:
                        self._prior = self._frame
                        self._prior_until = clock() + 120
                        self._frame = frame
                        allowed = {f.stamp for f in (self._prior, frame) if f is not None}
                        self._tiles = OrderedDict((k, v) for k, v in self._tiles.items() if k[0] in allowed)
            return self.current(clock())
        finally:
            self._refresh.release()

    def tile(self, frame, z, x, y):
        key = (frame.stamp, z, x, y)
        with self._lock:
            hit = self._tiles.get(key)
            if hit is not None:
                self._tiles.move_to_end(key)
                return hit
        # FC-77: wait briefly for a render slot instead of an immediate 429.
        if not self._slots.acquire(timeout=2.0):
            return None
        try:
            generated = render_tile(frame, z, x, y)
            with self._lock:
                if self._frame is frame or self._prior is frame:
                    self._tiles[key] = generated
                    self._tiles.move_to_end(key)
                    while len(self._tiles) > 64:
                        self._tiles.popitem(last=False)
            return generated
        finally:
            self._slots.release()
