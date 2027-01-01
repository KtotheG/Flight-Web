"""Local Flight-Web server with stubbed upstreams for the v31 HOLD browser checks.
Prints its port, then serves until killed. Never contacts real providers."""
import io
import json
import sys
import threading
import time
import urllib.error
from urllib.error import HTTPError

sys.path.insert(0, __import__("os").path.dirname(__import__("os").path.dirname(__file__)))
import server  # noqa: E402

LONG_TYPE = "masked_" + "x" * 30


class Reply(io.BytesIO):
    def __init__(self, body, status=200, ctype="application/json"):
        super().__init__(body)
        self.status = status
        self.headers = {"Content-Type": ctype, "Content-Length": str(len(body))}


def untimed(*rows):
    return Reply(json.dumps({"ac": list(rows)}).encode())


def quota(host, retry):
    return HTTPError("https://%s/" % host, 429, "quota", {"Retry-After": retry}, None)


def parent_tile():
    from PIL import Image
    img = Image.new("RGB", (256, 256))
    px = img.load()
    for x in range(256):
        for y in range(256):
            px[x, y] = (240 if x >= 128 else 10, 240 if y >= 128 else 10, 128)
    out = io.BytesIO()
    img.save(out, format="JPEG", quality=95)
    return out.getvalue()


PARENT = parent_tile()
A = {"hex": "AAA001", "type": LONG_TYPE, "dbFlags": 0}
B = {"hex": "aaa001", "dbFlags": 8}


def upstream(req, timeout):
    url = req.full_url
    host = req.host
    if "/api/route" in url or "adsbdb" in host or "hexdb" in host:
        raise AssertionError("route provider contacted")
    if "gibs.earthdata.nasa.gov" in host:
        return Reply(PARENT, ctype="image/jpeg")
    if "/tiles/" in url or "eox.at" in host or "arcgisonline" in host:
        raise urllib.error.URLError("simulated tier failure")
    # ADS-B scenarios keyed by dist
    dist = int(url.rstrip("/").rsplit("/", 1)[-1]) if "/dist/" in url or "/point/" in url else 0
    leg = 0 if host == "api.adsb.lol" else 1 if host == "api.airplanes.live" else 2
    now = int(time.time())
    table = {
        61: [untimed(A), untimed(B), Reply(json.dumps({"aircraft": [], "now": now}).encode())],
        62: [untimed(B), untimed(A), Reply(json.dumps({"aircraft": [], "now": now}).encode())],
        63: [Reply(b"", 204), Reply(b"", 204), quota("opendata.adsb.fi", "44")],
        64: [Reply(b"", 204), quota("api.airplanes.live", "31"),
             Reply(json.dumps({"aircraft": [{"hex": "abc777"}], "now": now}).encode())],
    }
    item = table.get(dist, [Reply(b"", 204)] * 3)[leg]
    if isinstance(item, BaseException):
        raise item
    return item


server._open_upstream = upstream


# v35 review: each request in this helper is an independent stubbed scenario keyed by
# dist, so start every request outside provider quota cooldowns recorded earlier.
_helper_handle = server.Handler.handle


def _isolated_handle(self):
    server._provider_quota_until.clear()
    return _helper_handle(self)


server.Handler.handle = _isolated_handle
httpd = server.make_server("127.0.0.1", 0)
print(httpd.server_address[1], flush=True)
httpd.serve_forever()
