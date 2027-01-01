"""FC-83 regression tests: transparent FAA Sectional voids, z=7 sectional composite,
and single-source X-Tile-Source / src= pinning on /tiles/eox/."""
import io
import unittest
from unittest.mock import patch
from PIL import Image

import server


def _make_jpeg(rgb_fn, size=256):
    im = Image.new("RGB", (size, size))
    px = im.load()
    for y in range(size):
        for x in range(size):
            px[x, y] = rgb_fn(x, y)
    buf = io.BytesIO()
    im.save(buf, format="JPEG", quality=95)
    return buf.getvalue()


class TestFc83BasemapConsistency(unittest.TestCase):
    def setUp(self):
        with server._cache_lock:
            for entries in server._cache.values():
                entries.clear()
            for k in server._cache_bytes:
                server._cache_bytes[k] = 0

    def test_sectional_all_white_void_becomes_1x1_transparent_png(self):
        raw = _make_jpeg(lambda x, y: (253, 253, 253))
        status, ctype, body = server._sectional_transparent_voids(raw)
        self.assertEqual(status, 200)
        self.assertEqual(ctype, "image/png")
        self.assertEqual(body, server.TRANSPARENT_1X1_PNG)

    def test_sectional_border_void_becomes_rgba_png_preserving_interior_white(self):
        # Top half: green chart with a small interior white box (must stay opaque!)
        # Bottom half: solid #FDFDFD void touching bottom/side edges (must become alpha=0)
        def px(x, y):
            if y >= 128:
                return (253, 253, 253)
            if 40 <= x <= 80 and 40 <= y <= 80:
                return (255, 255, 255)
            return (160, 175, 130)
        raw = _make_jpeg(px)
        status, ctype, body = server._sectional_transparent_voids(raw)
        self.assertEqual(status, 200)
        self.assertEqual(ctype, "image/png")
        im = Image.open(io.BytesIO(body)).convert("RGBA")
        # Void region in bottom half must be transparent
        self.assertEqual(im.getpixel((128, 220))[3], 0)
        # Interior chart must be opaque
        self.assertEqual(im.getpixel((10, 10))[3], 255)
        # Interior white box surrounded by chart must stay opaque (not punched out!)
        self.assertEqual(im.getpixel((60, 60))[3], 255)

    def test_sectional_interior_tile_stays_jpeg(self):
        raw = _make_jpeg(lambda x, y: (180, 170, 130))
        status, ctype, body = server._sectional_transparent_voids(raw)
        self.assertEqual((status, ctype, body), (200, "image/jpeg", raw))

    def test_sectional_z7_composite_and_bounds(self):
        white_jpg = _make_jpeg(lambda x, y: (253, 253, 253))
        chart_jpg = _make_jpeg(lambda x, y: (180, 170, 130))
        with patch.object(server, "_fetch_validated", return_value=(200, "image/jpeg", white_jpg)):
            res = server.tile_route("/tiles/sectional/7/53/24", "v=sec2")
            self.assertEqual(res[:2], (200, "image/png"))
            self.assertEqual(res[2], server.TRANSPARENT_1X1_PNG)
        with patch.object(server, "_fetch_validated", return_value=(200, "image/jpeg", chart_jpg)):
            res = server.tile_route("/tiles/sectional/7/51/24", "v=sec2")
            self.assertEqual(res[:2], (200, "image/png"))
            im = Image.open(io.BytesIO(res[2]))
            self.assertEqual(im.size, (256, 256))
        with self.assertRaises(server.Bad):
            server.tile_route("/tiles/sectional/6/25/12", "v=sec2")

    def test_eox_tile_source_header_and_pinning(self):
        esri_jpg = _make_jpeg(lambda x, y: (20, 60, 80))
        eox_jpg = _make_jpeg(lambda x, y: (40, 80, 50))
        def fake_fetch(url, norm, ttl=86400):
            if "arcgisonline" in url:
                return (200, "image/jpeg", esri_jpg)
            if "eox.at" in url:
                return (200, "image/jpeg", eox_jpg)
            raise server.Bad("upstream unavailable", 502)
        with patch.object(server, "_fetch_validated", side_effect=fake_fetch):
            r1 = server.tile_route("/tiles/eox/7/51/24.jpg", "v=esri1")
            self.assertEqual(r1[0], 200)
            self.assertEqual(r1[3]["tile_source"], "arcgis-world-imagery")
            r2 = server.tile_route("/tiles/eox/7/51/24.jpg", "v=esri1&src=eox-s2cloudless")
            self.assertEqual(r2[0], 200)
            self.assertEqual(r2[3]["tile_source"], "eox-s2cloudless")
            self.assertEqual(r2[2], eox_jpg)
        with self.assertRaises(server.Bad):
            server._parse_photo_tile_query("v=esri1&src=evil")
        with self.assertRaises(server.Bad):
            server._parse_photo_tile_query("v=esri2")


if __name__ == "__main__":
    unittest.main()
