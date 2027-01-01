#!/usr/bin/env python3
"""Airspace Personal web: static PWA server + tiny same-origin CORS proxy.

Python 3 standard library only. Serves ./web and proxies the free, no-key data
sources used by the app so Safari never hits cross-origin (CORS) restrictions:

  /api/adsb?lat=&lon=&dist=          api.adsb.lol live aircraft
  /api/aircraft?lat=&lon=&dist=      same live aircraft feed
  /api/metar?bbox=s,w,n,e            aviationweather.gov METAR stations (JSON)
  /api/weather?latitude=..&...       api.open-meteo.com forecast grid
  /api/weather-report?type=&ids=     METAR / TAF / ASOS / AWOS / ATIS text
  /api/rainviewer                    api.rainviewer.com weather-maps.json
  /api/geocode?q=                    Nominatim, Open-Meteo geocoding fallback
  /tiles/eox/{z}/{y}/{x}.jpg[?v=esri1]  Satellite photo: Esri World Imagery, EOX Sentinel-2, NASA Blue Marble
  /tiles/lights/{z}/{y}/{x}.png      NASA GIBS VIIRS Black Marble night lights
  /tiles/sectional/{z}/{y}/{x}       FAA VFR Sectional (ArcGIS, same as the 7B)
  /tiles/rain/v2/radar/{hash}/256/{z}/{x}/{y}/2/1_1.png   RainViewer radar
  /healthz                           {"ok": true}
"""
from collections import OrderedDict
from contextvars import ContextVar
import base64
import gzip
import hashlib
import ipaddress
import http.client
import socket
import json
import math
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

import observed_cloud as cloud
import observed_precip as precip
import flight_times
import tile_sources

HERE = os.path.dirname(os.path.abspath(__file__))
WEB_ROOT = os.path.join(HERE, "web")
# App shell. Container builds stamp every file with the same 2018 mtime, so
# If-Modified-Since must not produce a 304. Freshness is the content hash.
SHELL_FILES = {
    "/": "index.html",
    "/index.html": "index.html",
    "/app.js": "app.js",
    "/app.css": "app.css",
    "/config.js": "config.js",
    "/sw.js": "sw.js",
    "/manifest.json": "manifest.json",
}
SHELL_NO_STORE = {"/", "/index.html", "/sw.js"}
USER_AGENT = "Flight-Web/1.0 (personal Airspace Personal PWA; github.com/KtotheG/Flight-Web)"
TIMEOUT = 20
# Leave transport headroom inside the browser's 15-second body deadline.
ADSB_TOTAL_TIMEOUT = 13
ADSB_PRIMARY_TIMEOUT = 4
ADSB_SECONDARY_TIMEOUT = 4
# v31: per-leg caps so a hanging source fails over quickly to the next free source.
LEG_TIMEOUT = 4
BULK_LEG_TIMEOUT = 5
# Fallback audit: the whole photo/lights/radar tile cascade must finish inside the
# browser's 8 s TILE_TIMEOUT_MS, so each tile leg gets ~2.3 s and the cascade has a
# strict 7 s total deadline (worst case 3 x 2.3 s = 6.9 s plus local work).
TILE_LEG_TIMEOUT = 2.3
TILE_CASCADE_BUDGET = 7.0
# Radar tiles served by the IEM/NOAA fallback carry no RainViewer frame time: cache
# them briefly and mark them so the browser never labels them with a frame time.
RADAR_FALLBACK_TTL = 90
# MRMS precipitation fallbacks (listing + download) stay inside the browser's 15 s API deadline.
PRECIP_CASCADE_BUDGET = 13.0
MAX_BYTES = 4 * 1024 * 1024
KiB = 1024
BODY_CAP = {"aircraft": 4 * 1024 * KiB, "metar": 2 * 1024 * KiB,
            "weather": 1 * 1024 * KiB, "weather-report": 768 * KiB,
            "rainviewer": 256 * KiB, "geocode": 128 * KiB,
            "eox": 1536 * KiB, "lights": 1024 * KiB,
            "sectional": 1536 * KiB, "rain": 256 * KiB,
            "observed-cloud": cloud.MAX_OBJECT}
ACTIVE_BODY_LIMIT = 32 * 1024 * KiB
_request_deadline = ContextVar("request_deadline", default=None)
_body_lease = ContextVar("body_lease", default=None)
_socket_timers = ContextVar("socket_timers", default=None)


class BodyBudget:
    def __init__(self, limit):
        self.limit = limit
        self.used = 0
        self.lock = threading.Lock()

    def reserve(self, amount):
        with self.lock:
            if self.used + amount > self.limit:
                return False
            self.used += amount
            return True

    def release(self, amount):
        with self.lock:
            self.used -= amount


_body_budget = BodyBudget(ACTIVE_BODY_LIMIT)



def _leg_deadline(seconds):
    """Context manager capping one fallback leg without extending the outer deadline."""
    from contextlib import contextmanager
    @contextmanager
    def cap():
        now = time.monotonic()
        outer = _request_deadline.get()
        deadline = now + seconds
        if outer is not None:
            deadline = min(deadline, outer)
        token = _request_deadline.set(deadline)
        try:
            yield
        finally:
            _request_deadline.reset(token)
    return cap()

def _remaining(default):
    deadline = _request_deadline.get()
    wait = default if deadline is None else min(default, deadline - time.monotonic())
    if wait <= 0:
        raise TimeoutError("relay deadline")
    return wait


def _stop_socket(sock):
    try:
        sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass


class _DeadlineHTTPSConnection(http.client.HTTPSConnection):
    def connect(self):
        self.timeout = _remaining(self.timeout)
        super().connect()
        try:
            wait = _remaining(self.timeout)
            timer = threading.Timer(wait, _stop_socket, args=(self.sock,))
            timer.daemon = True
            _socket_timers.get().append(timer)
            timer.start()
        except BaseException:
            self.close()
            raise


class _SameOriginRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        old = urllib.parse.urlsplit(req.full_url)
        new = urllib.parse.urlsplit(newurl)
        if new.scheme != "https" or old.netloc != new.netloc:
            return None
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class _DeadlineHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):
        return self.do_open(_DeadlineHTTPSConnection, req, context=self._context)


def _open_upstream(req, timeout):
    return urllib.request.build_opener(_DeadlineHTTPSHandler(), _SameOriginRedirect()).open(req, timeout=timeout)

# One iPad panning the map stays under these. Enough to stop an open proxy loop.
API_LIMIT = 90
TILE_LIMIT = 600
RATE_WINDOW = 10.0
MAX_INFLIGHT = 64
_NUM = re.compile(r"^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$")

# Budgets count payload bytes plus conservative per-entry metadata allowance;
# not a measurement of process memory. Finite groups prevent route-key growth.
MiB = 1024 * 1024
CACHE_BUDGET = {"aircraft": 4 * MiB, "metar": 4 * MiB, "weather": 4 * MiB,
                "weather-report": 2 * MiB, "rainviewer": MiB, "geocode": MiB,
                "eox": 12 * MiB, "lights": 8 * MiB, "sectional": 12 * MiB,
                "rain": 8 * MiB, "route": MiB, "airport": 2 * MiB,
                "observed-precip": 2 * MiB}
# Request log labels stay as the route name. The shared fetch cache must use a
# group that exists in CACHE_BUDGET, otherwise _cache_get raises KeyError and
# the caller treats the lookup as a miss. /api/flight-times reuses the route
# cache so hexdb airport coordinates are shared with /api/route.
_CACHE_GROUP_ALIAS = {"flight-times": "route"}


def _cache_group_for_route(group):
    """Cache group for a request, or None when this route does not use the shared cache."""
    if group is None:
        return None
    group = _CACHE_GROUP_ALIAS.get(group, group)
    return group if group in CACHE_BUDGET else None
CACHE_ENTRY_LIMIT = 512
_cache_group = ContextVar("cache_group", default=None)
_cache = {group: OrderedDict() for group in CACHE_BUDGET}
_cache_bytes = dict.fromkeys(CACHE_BUDGET, 0)
_cache_sweep = dict.fromkeys(CACHE_BUDGET, 0.0)
_cache_lock = threading.Lock()
_nominatim_lock = threading.Lock()
_nominatim_last = [0.0]
_buckets = OrderedDict()
MAX_RATE_BUCKETS = 4000
_bucket_lock = threading.Lock()
_inflight = 0
_inflight_lock = threading.Lock()


class Bad(Exception):
    def __init__(self, message, status=400, detail=None, retry_after=None):
        super().__init__(message)
        self.status = status
        self.detail = detail or message
        self.retry_after = retry_after
        # v35 round 9: always present so quota notice handling can never raise AttributeError.
        self.privacy_notices = None


def _log(detail):
    if os.environ.get("FLIGHT_WEB_QUIET"):
        return
    sys.stderr.write("flight-web: %s\n" % detail)
    sys.stderr.flush()


def _only(params, allowed):
    if any(k not in allowed for k in params):
        raise Bad("unexpected parameter")
    for vals in params.values():
        if len(vals) != 1:
            raise Bad("unexpected parameter")


def _client_ip(handler):
    """Use socket peer only. Forwarding headers have no trust boundary here."""
    try:
        peer = ipaddress.ip_address(handler.client_address[0])
        return str(getattr(peer, "ipv4_mapped", None) or peer)
    except (TypeError, ValueError, IndexError):
        return "unknown"


def _rate_retry(peer, kind):
    limit = TILE_LIMIT if kind == "tile" else API_LIMIT
    key = (peer, kind)
    with _bucket_lock:
        now = time.monotonic()
        # Fixed windows are insertion-ordered by start time; hits do not move them.
        while _buckets and now - next(iter(_buckets.values()))[0] >= RATE_WINDOW:
            _buckets.popitem(last=False)
        bucket = _buckets.get(key)
        if bucket is None:
            if len(_buckets) >= MAX_RATE_BUCKETS:
                return max(1, math.ceil(RATE_WINDOW - now + next(iter(_buckets.values()))[0]))
            bucket = [now, 0]
            _buckets[key] = bucket
        if bucket[1] >= limit:
            return max(1, math.ceil(RATE_WINDOW - now + bucket[0]))
        bucket[1] += 1
    return None


def _cache_remove(group, key):
    entry = _cache[group].pop(key)
    _cache_bytes[group] -= entry[2]


def _cache_get(group, key, now):
    with _cache_lock:
        entries = _cache[group]
        if now >= _cache_sweep[group]:
            for old, entry in list(entries.items()):
                if entry[0] <= now:
                    _cache_remove(group, old)
            _cache_sweep[group] = now + 10
        hit = entries.get(key)
        if hit is None:
            return None
        if hit[0] <= now or (hit[3] is not None and not _aircraft_time_current(hit[3])):
            _cache_remove(group, key)
            return None
        entries.move_to_end(key)
        return hit[1]


def _cache_put(group, key, expiry, result, source_time=None):
    weight = len(result[2]) + len(result[1].encode("utf-8")) + len(key) + 256
    budget = CACHE_BUDGET[group]
    if weight > budget or expiry <= time.monotonic():
        return
    with _cache_lock:
        entries = _cache[group]
        if key in entries:
            _cache_remove(group, key)
        while entries and (_cache_bytes[group] + weight > budget or len(entries) >= CACHE_ENTRY_LIMIT):
            _cache_remove(group, next(iter(entries)))
        entries[key] = expiry, result, weight, source_time
        _cache_bytes[group] += weight


def _num(params, name, lo, hi):
    try:
        raw = params[name][0]
    except (KeyError, IndexError):
        raise Bad("missing or invalid " + name)
    if not _NUM.fullmatch(raw):
        raise Bad("missing or invalid " + name)
    v = float(raw)
    if not math.isfinite(v) or v < lo or v > hi:
        raise Bad(name + " out of range")
    return v


def _coord_list(raw, limit):
    parts = raw.split(",")
    if not parts or len(parts) > 110:
        raise Bad("too many points" if len(parts) > 110 else "invalid coordinate")
    out = []
    for part in parts:
        if not _NUM.fullmatch(part):
            raise Bad("invalid coordinate")
        f = float(part)
        if not math.isfinite(f) or abs(f) > limit:
            raise Bad("coordinate out of range")
        out.append(f)
    return out


def _acquire():
    global _inflight
    with _inflight_lock:
        if _inflight >= MAX_INFLIGHT:
            return False
        _inflight += 1
        return True


def _release():
    global _inflight
    with _inflight_lock:
        _inflight -= 1


def _reject_json_constant(value):
    raise ValueError("non-JSON constant")


def _aircraft_time_current(timestamp):
    return 0 <= time.time() - timestamp <= 30


def _adsb_schema(body):
    doc = json.loads(body.decode("utf-8-sig"), parse_constant=_reject_json_constant)
    if isinstance(doc, dict) and not isinstance(doc.get("ac"), list) and isinstance(doc.get("aircraft"), list):
        doc["ac"] = doc["aircraft"]  # adsb.fi names the list "aircraft"
    if not isinstance(doc, dict) or not isinstance(doc.get("ac"), list) or any(
            not isinstance(row, dict) for row in doc["ac"]):
        raise ValueError("invalid aircraft schema")
    return doc


_PRIVACY_HEX = re.compile(r"~?[0-9a-f]{6}", re.I)
_PRIVACY_KIND = re.compile(r"(?:^|[_ -])(?:other|trackfile|temporary|masked|non[-_]?icao|icao[_ -]nt)(?:$|[_ -])", re.I)
_PRIVACY_LABEL = re.compile(r"^(?:BLOCKED|MASKED|REDACTED|PRIVATE|LADD|PIA)(?:\b|[_-])", re.I)


def _privacy_restricted(row):
    """Mirror of the browser's aircraftPrivacyRestricted for well-formed identities."""
    hexid = row.get("hex")
    if not isinstance(hexid, str) or not _PRIVACY_HEX.fullmatch(hexid):
        return False
    if hexid.startswith("~"):
        return True
    flags = row.get("dbFlags")
    if type(flags) is int and flags & 13:
        return True
    kind = row["type"].strip() if isinstance(row.get("type"), str) else ""
    label = row["flight"].strip() if isinstance(row.get("flight"), str) else ""
    return bool(_PRIVACY_KIND.search(kind) or _PRIVACY_LABEL.search(label))


class _PrivacyNotices(list):
    """Restriction notices plus a fail-closed overflow flag."""
    overflow = False


def _privacy_notices(body):
    """Validated restriction-only notices from a rejected aircraft body.

    Only identity and restriction markers are kept; untimed positions and any
    other fields are dropped so fallback never accepts untimed positions.
    More than 512 distinct restricted identities sets .overflow so the relay
    can fail closed instead of silently dropping later restricted IDs."""
    notices = _PrivacyNotices()
    try:
        doc = _adsb_schema(body)
    except (ValueError, RecursionError, UnicodeDecodeError):
        return notices
    seen = {}
    for row in doc["ac"]:
        if not _privacy_restricted(row):
            continue
        key = row["hex"].lower()
        # v31: keep a bounded restriction signal even when the original label
        # is padded or longer than 32 characters, and merge later duplicates.
        notice = {"hex": row["hex"]}
        flags = row.get("dbFlags")
        if type(flags) is int and (flags & 13):
            notice["dbFlags"] = flags & 13
        kind = row.get("type")
        if isinstance(kind, str):
            kind = kind.strip()
            if kind and len(kind) <= 32 and _PRIVACY_KIND.search(kind):
                notice["type"] = kind
        label = row.get("flight")
        if isinstance(label, str):
            label = label.strip()
            if label and _PRIVACY_LABEL.search(label):
                notice["flight"] = "PRIVATE"
        _ensure_notice_restricted(notice)
        if key in seen:
            prior = seen[key]
            _combine_privacy_notice(prior, notice)
            continue
        if len(notices) >= 512:
            notices.overflow = True
            seen[key] = notice
            continue
        seen[key] = notice
        notices.append(notice)
    return notices


def _ensure_notice_restricted(notice):
    """v31 HOLD: every compacted notice must stay recognizably restricted.

    A restricted row whose only marker is dropped by compaction (for example a
    privacy type longer than 32 characters with dbFlags 0) would otherwise be
    delivered as {hex, dbFlags: 0} and Replay would miss the revocation."""
    if not _privacy_restricted(notice):
        flags = notice.get("dbFlags")
        notice["dbFlags"] = (flags | 8) if type(flags) is int else 8


def _combine_privacy_notice(prior, notice):
    """Merge a duplicate notice, keeping only canonical restriction bits and markers."""
    pflags = prior.get("dbFlags")
    nflags = notice.get("dbFlags")
    merged_flags = ((pflags & 13) if type(pflags) is int else 0) | ((nflags & 13) if type(nflags) is int else 0)
    if merged_flags:
        prior["dbFlags"] = merged_flags
    else:
        prior.pop("dbFlags", None)
    pkind = prior.get("type")
    if not (isinstance(pkind, str) and pkind.strip() and len(pkind.strip()) <= 32 and _PRIVACY_KIND.search(pkind.strip())):
        prior.pop("type", None)
    nkind = notice.get("type")
    if "type" not in prior and isinstance(nkind, str):
        nkind = nkind.strip()
        if nkind and len(nkind) <= 32 and _PRIVACY_KIND.search(nkind):
            prior["type"] = nkind
    plabel = prior.get("flight")
    if isinstance(plabel, str) and _PRIVACY_LABEL.search(plabel.strip()):
        prior["flight"] = "PRIVATE"
    else:
        prior.pop("flight", None)
    nlabel = notice.get("flight")
    if isinstance(nlabel, str) and _PRIVACY_LABEL.search(nlabel.strip()):
        prior["flight"] = "PRIVATE"
    _ensure_notice_restricted(prior)


def _merge_privacy_notices(*groups):
    merged = _PrivacyNotices()
    seen = {}
    for group in groups:
        if getattr(group, "overflow", False):
            merged.overflow = True
        for notice in group or []:
            copy = dict(notice)
            key = copy["hex"].lower()
            if key in seen:
                _combine_privacy_notice(seen[key], copy)
                continue
            if len(merged) >= 512:
                merged.overflow = True
                continue
            seen[key] = copy
            merged.append(copy)
    return merged


def _privacy_payload(notices):
    doc = {"ac": list(notices)}
    if getattr(notices, "overflow", False):
        # Bounded fail-closed signal: more restricted IDs existed than fit.
        doc["privacyReset"] = True
    return json.dumps(doc, separators=(",", ":")).encode("utf-8")


def _with_privacy_notices(result, notices):
    if (not notices and not getattr(notices, "overflow", False)) or result[0] != 200:
        return result
    try:
        doc = _adsb_schema(result[2])
    except (ValueError, RecursionError, UnicodeDecodeError):
        return result
    restricted_present = {r["hex"].lower() for r in doc["ac"]
                          if isinstance(r.get("hex"), str) and _privacy_restricted(r)}
    extra = [n for n in notices if n["hex"].lower() not in restricted_present]
    overflow = getattr(notices, "overflow", False)
    if not extra and not overflow:
        return result
    doc = dict(doc)
    doc["ac"] = list(doc["ac"]) + extra
    if overflow:
        doc["privacyReset"] = True
    return result[0], result[1], json.dumps(doc, separators=(",", ":")).encode("utf-8")


def _validate_adsb_json(body):
    try:
        doc = _adsb_schema(body)
        timestamp = doc.get("now")
        if type(timestamp) not in (int, float) or not (1e9 <= timestamp < 1e16):
            raise ValueError("missing or invalid aircraft source time")
        if timestamp >= 1e12:
            timestamp /= 1000
        if not _aircraft_time_current(timestamp):
            raise ValueError("aircraft source time is not current")
        return timestamp
    except (ValueError, RecursionError):
        raise Bad("upstream unavailable", 502, "invalid aircraft response") from None


# v35 review: per-provider quota cooldowns. When an ADS-B provider answers 429,
# remember its Retry-After deadline so later scans skip that provider (without
# contacting it) until the hold expires, while healthy providers keep serving.
_provider_quota_until = {}
_provider_quota_lock = threading.Lock()
_provider_quota_notices = {}  # provider key -> (deadline, compact notices, overflow)
LOCAL_CAPACITY_DETAILS = ("inflight cap", "active body budget")


def _provider_key(url):
    return urllib.parse.urlsplit(url).hostname or url


def _provider_quota_remaining(url):
    key = _provider_key(url)
    with _provider_quota_lock:
        until = _provider_quota_until.get(key)
        if until is None:
            return 0
        left = until - time.monotonic()
        if left <= 0:
            _provider_quota_until.pop(key, None)
            _provider_quota_notices.pop(key, None)
            return 0
        return left


def _note_provider_quota(url, retry_after):
    seconds = _retry_after_seconds(retry_after)
    if seconds is None:
        seconds = 60
    # v35 Qodex round 2: keep the provider's full parsed Retry-After; capping at
    # one day would let later scans contact the provider before its deadline.
    seconds = max(1, seconds)
    key = _provider_key(url)
    now = time.monotonic()
    until = now + seconds
    with _provider_quota_lock:
        prev_until = _provider_quota_until.get(key, 0)
        if prev_until <= now:
            _provider_quota_notices.pop(key, None)
        if until > prev_until:
            _provider_quota_until[key] = until
            item = _provider_quota_notices.get(key)
            if item is not None:
                _provider_quota_notices[key] = (max(item[0], until), item[1])


def _store_provider_notices(url, notices):
    key = _provider_key(url)
    compact = _PrivacyNotices()
    compact.extend([dict(n) for n in (notices or [])][:512])
    compact.overflow = bool(getattr(notices, "overflow", False))
    now = time.monotonic()
    with _provider_quota_lock:
        deadline = _provider_quota_until.get(key, 0)
        if deadline <= now:
            _provider_quota_notices.pop(key, None)
            return
        existing = _provider_quota_notices.get(key)
        if existing is not None and existing[0] > now:
            prior = _PrivacyNotices([dict(n) for n in existing[1]])
            prior.overflow = bool(getattr(existing[1], "overflow", False))
            merged = _merge_privacy_notices(prior, compact)
        else:
            merged = compact
        if merged or merged.overflow:
            _provider_quota_notices[key] = (deadline, merged)


def _cooldown_provider_notices(url):
    key = _provider_key(url)
    now = time.monotonic()
    with _provider_quota_lock:
        item = _provider_quota_notices.get(key)
        if item is None:
            return None
        if now >= _provider_quota_until.get(key, 0) or now >= item[0]:
            _provider_quota_notices.pop(key, None)
            return None
        # v35 Qodex PR #17: return copies so failover merging cannot mutate stored notices.
        notices = _PrivacyNotices(dict(notice) for notice in item[1])
        notices.overflow = item[1].overflow
        return notices


_ADSB_PROVIDER_BY_HOST = {
    "api.adsb.lol": "adsb.lol",
    "api.airplanes.live": "airplanes.live",
    "opendata.adsb.fi": "adsb.fi",
}
_ADSB_NOTICE_SOURCE_ORDER = ("airplanes.live", "adsb.fi", "adsb.lol")


def _active_provider_notices_by_name():
    """Return fresh copies of all non-expired stored provider notices keyed by provider name."""
    now = time.monotonic()
    active = {}
    with _provider_quota_lock:
        for key, item in list(_provider_quota_notices.items()):
            if now >= _provider_quota_until.get(key, 0) or now >= item[0]:
                _provider_quota_notices.pop(key, None)
                continue
            copy = _PrivacyNotices(dict(notice) for notice in item[1])
            copy.overflow = bool(getattr(item[1], "overflow", False))
            if copy or copy.overflow:
                active[_ADSB_PROVIDER_BY_HOST.get(key, key)] = copy
    return active


def _provider_quota_retry(err):
    """Return provider's own Retry-After iff err is a provider quota 429 (not local capacity)."""
    if err is None or getattr(err, "status", None) != 429:
        return None
    if getattr(err, "detail", None) in LOCAL_CAPACITY_DETAILS:
        return None
    return err.retry_after or "60"


def _finalize_adsb_response(scan_result=None, source=None, notices=None,
                            provider_errors=None, final_error=None):
    """Unified api_adsb response finalizer for all paths (scan, notice-only, all-failed).

    Invariants:
    1. Every active stored provider notice is gathered independently of provider selection
       and merged as fresh copies into every 200 response (scan or notice-only).
    2. Retry-After on a 200 response is attached ONLY when the provider named in source
       itself returned a provider quota rejection (429), using that provider's own cooldown.
    3. When all legs fail without notices, raise local-capacity 429 directly if that stopped
       failover, otherwise surface the longest provider quota 429 or final_error.
    """
    errors = provider_errors or {}
    active_by_provider = _active_provider_notices_by_name()
    all_notices = _merge_privacy_notices(notices or [], *active_by_provider.values())

    if scan_result is not None:
        delivered = _with_privacy_notices(scan_result, all_notices)
        hold = _provider_quota_retry(errors.get(source))
        if hold is not None:
            return (*delivered[:3], source, hold)
        return (*delivered[:3], source)

    if all_notices or all_notices.overflow:
        def _supplied_notices(provider):
            err = errors.get(provider)
            err_n = getattr(err, "privacy_notices", None)
            if err_n or getattr(err_n, "overflow", False):
                return True
            return provider in active_by_provider

        chosen = None
        for provider in _ADSB_NOTICE_SOURCE_ORDER:
            if _supplied_notices(provider) and _provider_quota_retry(errors.get(provider)) is not None:
                chosen = provider
                break
        if chosen is None:
            for provider in _ADSB_NOTICE_SOURCE_ORDER:
                if _supplied_notices(provider):
                    chosen = provider
                    break
        if chosen is None:
            chosen = source or "adsb.lol"

        body = _privacy_payload(all_notices)
        hold = _provider_quota_retry(errors.get(chosen))
        # v35 round 9 (Qodex PR #21): a notice-only 200 must not turn one provider's hold into a
        # browser-wide polling delay while another relay provider failed without a quota hold
        # (e.g. both backups 502) and can be retried. Provider holds stay in the relay.
        retryable = any(_provider_quota_retry(err) is None for err in errors.values()
                        if not (getattr(err, "status", None) == 429
                                and getattr(err, "detail", None) in LOCAL_CAPACITY_DETAILS))
        if hold is not None and not retryable:
            return (200, "application/json", body, chosen, hold)
        return (200, "application/json", body, chosen)

    if final_error is not None and getattr(final_error, "status", None) == 429 and             getattr(final_error, "detail", None) in LOCAL_CAPACITY_DETAILS:
        raise final_error

    longest_hold = None
    for err in list(errors.values()) + ([final_error] if final_error is not None else []):
        retry = _provider_quota_retry(err)
        if retry is not None:
            longest_hold = retry if longest_hold is None else _longer_retry_after(longest_hold, retry)
    if longest_hold is not None:
        raise Bad("too many requests", 429, "aircraft provider quota", longest_hold)
    raise final_error


def fetch(url, ttl=0, data=None, headers=None, max_bytes=MAX_BYTES, honor_quota=False):
    """GET (or POST if data) with a small in-memory TTL cache. Returns (status, ctype, body)."""
    group = _cache_group.get()
    max_bytes = min(max_bytes, BODY_CAP.get(group, MAX_BYTES))
    now = time.monotonic()
    if honor_quota:
        held = _provider_quota_remaining(url)
        if held > 0:
            held_error = Bad("too many requests", 429, "aircraft provider quota", str(int(math.ceil(held))))
            held_notices = _cooldown_provider_notices(url) if group == "aircraft" else None
            if held_notices is not None:
                held_error.privacy_notices = held_notices
            raise held_error
    if ttl and group is not None:
        key = hashlib.sha256(url.encode() + b"\0" + (b"G" if data is None else b"P" + data)).digest()
        hit = _cache_get(group, key, now)
        if hit is not None:
            return hit
    if not _acquire():
        raise Bad("too many requests", 429, "inflight cap")
    # Reserve body staging and final-copy allowances before reading. A
    # successfully buffered leg stays charged until the handler finishes.
    charge = 2 * (max_bytes + 1) + 64 * KiB
    if not _body_budget.reserve(charge):
        _release()
        raise Bad("too many requests", 429, "active body budget", "1")
    lease = _body_lease.get()
    completed_body = False
    source_time = None
    own_deadline = (_request_deadline.set(now + TIMEOUT) if _request_deadline.get() is None else None)
    timers = []
    timer_token = _socket_timers.set(timers)
    try:
        h = {"User-Agent": USER_AGENT, "Accept": "*/*"}
        if headers:
            h.update(headers)
        req = urllib.request.Request(url, data=data, headers=h)
        with _open_upstream(req, timeout=_remaining(TIMEOUT)) as resp:
            _remaining(TIMEOUT)
            raw_size = resp.headers.get("Content-Length")
            if raw_size and raw_size.isascii() and raw_size.isdecimal() and (
                    len(raw_size) > 12 or int(raw_size) > max_bytes):
                raise Bad("upstream unavailable", 502, "upstream response too large")
            parts = []
            count = 0
            while True:
                _remaining(TIMEOUT)
                chunk = resp.read1(min(64 * KiB, max_bytes + 1 - count))
                _remaining(TIMEOUT)
                if not chunk:
                    break
                parts.append(chunk)
                count += len(chunk)
                if count > max_bytes:
                    raise Bad("upstream unavailable", 502, "upstream response too large")
            if raw_size and raw_size.isascii() and raw_size.isdecimal() and int(raw_size) != count:
                raise Bad("upstream unavailable", 502, "incomplete upstream response")
            result = (resp.status, resp.headers.get("Content-Type", "application/octet-stream"), b"".join(parts))
            if group == "aircraft" and result[0] == 204:
                raise Bad("upstream unavailable", 502, "bodyless aircraft response")
            if group == "aircraft" and result[0] == 200:
                try:
                    source_time = _validate_adsb_json(result[2])
                except Bad as invalid:
                    invalid.privacy_notices = _privacy_notices(result[2])
                    raise
                _remaining(TIMEOUT)
            completed_body = True
    except urllib.error.HTTPError as e:
        if e.code == 429 and honor_quota:
            retry = (e.headers.get("Retry-After", "") if e.headers else "").strip()
            if not re.fullmatch(r"(?:[0-9]{1,9}|[A-Z][a-z]{2}, [0-9]{2} [A-Z][a-z]{2} [0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2} GMT)", retry):
                retry = "60"
            if _retry_after_seconds(retry) is None:
                retry = "60"
            _note_provider_quota(url, retry)
            quota_body = None
            if group == "aircraft":
                # v35 Qodex PR #13: read the 429 body before closing it, within the same
                # size and deadline limits as a normal body.
                try:
                    parts429, count429 = [], 0
                    while True:
                        _remaining(TIMEOUT)
                        chunk = e.read(min(64 * KiB, max_bytes + 1 - count429))
                        _remaining(TIMEOUT)
                        if not chunk:
                            break
                        parts429.append(chunk)
                        count429 += len(chunk)
                        if count429 > max_bytes:
                            parts429 = []
                            break
                    # v35 round 9 (Qodex PR #21): a quota body that ends before its advertised
                    # Content-Length is incomplete; ignore it (the quota hold is already stored).
                    quota_len = e.headers.get("Content-Length") if e.headers else None
                    if (parts429 and quota_len and quota_len.strip().isascii() and quota_len.strip().isdecimal()
                            and count429 < int(quota_len.strip())):
                        parts429 = []
                    quota_body = b"".join(parts429)
                    parts429 = []
                    del parts429
                except Exception:
                    quota_body = None
            e.close()
            quota = Bad("too many requests", 429, "aircraft provider quota", retry)
            if quota_body:
                # v35 Qodex PR #13: attach only validated restriction notices so
                # api_adsb keeps them across backup failover.
                try:
                    quota.privacy_notices = _privacy_notices(quota_body)
                    # v35 round 9: store inside the guard so extraction/storage failures never 500.
                    _store_provider_notices(url, quota.privacy_notices)
                except Exception as exc:
                    print("privacy notice extraction failed:", type(exc).__name__, file=sys.stderr)
            quota_body = None
            raise quota from None
        e.close()
        if e.code == 204 and group != "aircraft":
            result = (204, "application/json", b"")
        elif e.code == 204:
            # A bodyless aircraft response carries no scan; try the backup.
            raise Bad("upstream unavailable", 502, "bodyless aircraft response") from None
        else:
            raise Bad("upstream unavailable", 502, "upstream HTTP %d" % e.code)
    except (urllib.error.URLError, OSError, http.client.HTTPException):
        raise Bad("upstream unavailable", 502, "upstream unreachable")
    finally:
        for timer in timers:
            timer.cancel()
        _socket_timers.reset(timer_token)
        if own_deadline is not None:
            _request_deadline.reset(own_deadline)
        if completed_body and lease is not None:
            # Keep only actual payload plus its small bookkeeping once
            # staging chunks are gone, rather than retaining the full cap.
            retained = len(result[2]) + 256
            lease.append(retained)
            del parts
            _body_budget.release(charge - retained)
        else:
            _body_budget.release(charge)
        _release()
    if ttl and group is not None and result[0] == 200:
        _cache_put(group, key, now + ttl, result, source_time)
    return result


# ---------------------------------------------------------------- API routes
def _adsbfi_as_ac(result):
    """Rewrite an adsb.fi payload ({aircraft:[...]}) to the {ac:[...]} shape the browser reads."""
    status, ctype, body = result[0], result[1], result[2]
    try:
        doc = json.loads(body.decode("utf-8-sig"))
    except ValueError:
        return result
    if isinstance(doc, dict) and "ac" not in doc and isinstance(doc.get("aircraft"), list):
        doc["ac"] = doc.pop("aircraft")
        body = json.dumps(doc, separators=(",", ":")).encode()
    return (status, ctype, body)


def _retry_after_seconds(value):
    """Seconds of a Retry-After value (delta-seconds or HTTP-date); None if unparseable."""
    text = str(value or "").strip()
    if re.fullmatch(r"[0-9]{1,9}", text):
        return int(text)
    try:
        from email.utils import parsedate_to_datetime
        moment = parsedate_to_datetime(text)
        # v35 Qodex PR #13: keep fractional seconds; truncating let the relay contact a
        # quota-limited provider up to ~1 s before its HTTP-date deadline.
        return max(0.0, moment.timestamp() - time.time())
    except Exception:
        return None


def _longer_retry_after(a, b):
    """v33 follow-up: the Retry-After with the later deadline; an unparseable
    value never shortens a known one."""
    sa, sb = _retry_after_seconds(a), _retry_after_seconds(b)
    if sa is None:
        return b if sb is not None else (a or b)
    if sb is None:
        return a
    return a if sa >= sb else b


def api_adsb(p):
    _only(p, {"lat", "lon", "dist"})
    lat, lon = _num(p, "lat", -90, 90), _num(p, "lon", -180, 180)
    dist_raw = p.get("dist", [""])[0]
    if not re.fullmatch(r"\d{1,3}", dist_raw):
        raise Bad("missing or invalid dist")
    dist = int(dist_raw)
    if dist < 1 or dist > 250:
        raise Bad("dist out of range")
    primary = "https://api.adsb.lol/v2/lat/%.4f/lon/%.4f/dist/%d" % (lat, lon, dist)
    now = time.monotonic()
    outer_deadline = _request_deadline.get()
    total_deadline = now + ADSB_TOTAL_TIMEOUT
    if outer_deadline is not None:
        total_deadline = min(total_deadline, outer_deadline)
    total_token = _request_deadline.set(total_deadline)
    group_token = _cache_group.set("aircraft")
    try:
        # Cap the primary leg while leaving time for the alternate. Keep
        # a proportionate fallback window if it is already short.
        primary_deadline = min(now + ADSB_PRIMARY_TIMEOUT, now + (total_deadline - now) * (ADSB_PRIMARY_TIMEOUT / ADSB_TOTAL_TIMEOUT))
        leg_token = _request_deadline.set(primary_deadline)
        notices = _PrivacyNotices()
        provider_errors = {}
        try:
            primary_result = fetch(primary, ttl=3, honor_quota=True)
            if primary_result[0] != 204:
                return _finalize_adsb_response(
                    scan_result=primary_result, source="adsb.lol",
                    notices=notices, provider_errors=provider_errors)
            # Defensive: a bodyless aircraft response is never a scan.
            primary_error = Bad("upstream unavailable", 502, "bodyless aircraft response")
            primary_error.provider = "adsb.lol"
            provider_errors["adsb.lol"] = primary_error
        except Bad as e:
            # v35: a primary provider quota rejection (429) or any other primary
            # failure must still fail over to airplanes.live and adsb.fi instead
            # of reporting the aircraft feed unavailable while backups are healthy.
            if e.status not in (502, 429):
                raise
            # v35 review: a local relay capacity rejection (in-flight cap / body
            # budget) is not a provider failure; return it instead of spending the
            # same shared capacity on backup legs.
            if e.status == 429 and e.detail in LOCAL_CAPACITY_DETAILS:
                return _finalize_adsb_response(
                    notices=notices, provider_errors=provider_errors, final_error=e)
            e.provider = "adsb.lol"
            provider_errors["adsb.lol"] = e
            notices = _merge_privacy_notices(notices, getattr(e, "privacy_notices", None) or [])
        finally:
            _request_deadline.reset(leg_token)
        remaining = total_deadline - time.monotonic()
        secondary_deadline = min(time.monotonic() + ADSB_SECONDARY_TIMEOUT,
                                 time.monotonic() + max(0.2, remaining * ADSB_SECONDARY_TIMEOUT / (ADSB_SECONDARY_TIMEOUT + 5)))
        secondary_token = _request_deadline.set(min(secondary_deadline, total_deadline))
        try:
            backup = fetch("https://api.airplanes.live/v2/point/%.4f/%.4f/%d" % (lat, lon, dist),
                           ttl=3, honor_quota=True)
            if backup[0] == 204:
                raise Bad("upstream unavailable", 502, "bodyless aircraft response")
        except Bad as backup_error:
            backup_error.provider = "airplanes.live"
            provider_errors["airplanes.live"] = backup_error
            notices = _merge_privacy_notices(notices, getattr(backup_error, "privacy_notices", None) or [])
            _request_deadline.reset(secondary_token)
            secondary_token = None
            if backup_error.status == 429 and backup_error.detail in LOCAL_CAPACITY_DETAILS:
                # v35 Qodex round 2: stop failover on a local capacity rejection, but
                # still deliver restriction notices already collected.
                return _finalize_adsb_response(
                    notices=notices, provider_errors=provider_errors, final_error=backup_error)
            # v31: tertiary free ADS-B source (adsb.fi) before reporting aircraft unavailable.
            try:
                third = fetch("https://opendata.adsb.fi/api/v2/lat/%.4f/lon/%.4f/dist/%d" % (lat, lon, dist),
                              ttl=3, honor_quota=True)
                if third[0] == 204:
                    raise Bad("upstream unavailable", 502, "bodyless aircraft response")
                third = _adsbfi_as_ac(third)
            except Bad as third_error:
                third_error.provider = "adsb.fi"
                provider_errors["adsb.fi"] = third_error
                notices = _merge_privacy_notices(notices, getattr(third_error, "privacy_notices", None) or [])
                return _finalize_adsb_response(
                    notices=notices, provider_errors=provider_errors, final_error=third_error)
            else:
                return _finalize_adsb_response(
                    scan_result=third, source="adsb.fi",
                    notices=notices, provider_errors=provider_errors)
        if secondary_token is not None:
            _request_deadline.reset(secondary_token)
        return _finalize_adsb_response(
            scan_result=backup, source="airplanes.live",
            notices=notices, provider_errors=provider_errors)
    finally:
        _cache_group.reset(group_token)
        _request_deadline.reset(total_token)


def api_metar(p):
    _only(p, {"bbox"})
    try:
        raw = p["bbox"][0].split(",")
    except (KeyError, IndexError):
        raise Bad("bbox must be south,west,north,east")
    if len(raw) != 4 or any(not _NUM.fullmatch(x) for x in raw):
        raise Bad("bbox must be south,west,north,east")
    s, w, n, e = (float(x) for x in raw)
    if not (-90 <= s < n <= 90 and -180 <= w <= 180 and -180 <= e <= 180):
        raise Bad("bbox out of range")
    url = "https://aviationweather.gov/api/data/metar?bbox=%.3f,%.3f,%.3f,%.3f&format=json" % (s, w, n, e)
    try:
        with _leg_deadline(LEG_TIMEOUT):
            primary = fetch(url, ttl=120)
        if primary[0] in (200, 204):
            return primary
    except Bad as exc:
        if exc.status == 429:
            raise
    # v31: never accept "unavailable" before the secondary and tertiary free sources.
    for source in (_metar_from_csv, _metar_from_iem):
        try:
            rows = source(s, w, n, e)
        except Bad:
            continue
        except Exception:
            continue
        if rows:
            return 200, "application/json", json.dumps(rows).encode()
    raise Bad("upstream unavailable", 502, "all METAR sources unavailable")


_WX_KEYS = {"latitude", "longitude", "current", "hourly", "temperature_unit", "wind_speed_unit",
            "precipitation_unit", "timezone", "forecast_days", "past_days"}
_WX_ENUM = {
    "temperature_unit": {"celsius", "fahrenheit"},
    "wind_speed_unit": {"kmh", "ms", "mph", "kn"},
    "precipitation_unit": {"mm", "inch"},
}
_WX_VAR = re.compile(r"[a-z0-9_]{1,48}")
_TZ = re.compile(r"[A-Za-z0-9+\-]{1,32}(?:/[A-Za-z0-9+\-_]{1,32}){0,2}")


def _wx_vars(raw, name):
    parts = raw.split(",")
    if not 1 <= len(parts) <= 16 or any(not _WX_VAR.fullmatch(part) for part in parts):
        raise Bad("invalid " + name)
    return ",".join(parts)


def api_weather(p):
    _only(p, _WX_KEYS)
    if "latitude" not in p or "longitude" not in p:
        raise Bad("latitude and longitude required")
    lats = _coord_list(p["latitude"][0], 90)
    lons = _coord_list(p["longitude"][0], 180)
    if len(lats) != len(lons):
        raise Bad("latitude and longitude count mismatch")
    q = {"latitude": ",".join("%.4f" % v for v in lats), "longitude": ",".join("%.4f" % v for v in lons)}
    for name in ("current", "hourly"):
        if name in p:
            q[name] = _wx_vars(p[name][0], name)
    for name, allowed in _WX_ENUM.items():
        if name in p:
            if p[name][0] not in allowed:
                raise Bad("invalid " + name)
            q[name] = p[name][0]
    if "timezone" in p:
        if not _TZ.fullmatch(p["timezone"][0]):
            raise Bad("invalid timezone")
        q["timezone"] = p["timezone"][0]
    if "forecast_days" in p:
        raw = p["forecast_days"][0]
        if not re.fullmatch(r"\d{1,2}", raw) or not 1 <= int(raw) <= 16:
            raise Bad("invalid forecast_days")
        q["forecast_days"] = raw
    if "past_days" in p:
        raw = p["past_days"][0]
        if not re.fullmatch(r"\d{1,2}", raw) or not 0 <= int(raw) <= 92:
            raise Bad("invalid past_days")
        q["past_days"] = raw
    return fetch("https://api.open-meteo.com/v1/forecast?" + urllib.parse.urlencode(q), ttl=300)


def _station(p):
    try:
        ids = p["ids"][0].upper()
    except (KeyError, IndexError):
        raise Bad("ids must be a 4-character station code")
    if not re.fullmatch(r"[A-Z0-9]{4}", ids):
        raise Bad("ids must be a 4-character station code")
    return ids


def _fetch_validated(url, normalize, ttl, data=None, headers=None):
    """Cache only a protocol payload that this route accepted."""
    group = _cache_group.get()
    now = time.monotonic()
    if group is not None:
        key = hashlib.sha256(b"validated\0" + url.encode() + b"\0" +
                             (b"G" if data is None else b"P" + data)).digest()
        hit = _cache_get(group, key, now)
        if hit is not None:
            return hit
    result = normalize(*fetch(url, data=data, headers=headers))
    if group is not None and result[0] == 200:
        _cache_put(group, key, now + ttl, result)
    return result


def _atis_clean(text):
    return re.sub(r"^[\s\-]+", "", text).strip()


def _atis_records(doc, out, depth=0):
    """Collect D-ATIS records from an object, an array, or arrival/departure wrappers."""
    if depth > 4:
        return
    if isinstance(doc, list):
        for item in doc:
            _atis_records(item, out, depth + 1)
    elif isinstance(doc, dict):
        if isinstance(doc.get("text"), str) and doc["text"].strip():
            out.append(doc)
            return
        for key in ("arrival", "departure", "combined", "atis", "data", "datis"):
            if key in doc:
                _atis_records(doc[key], out, depth + 1)
        for key, value in doc.items():
            if key not in ("arrival", "departure", "combined", "atis", "data", "datis") and isinstance(value, (dict, list)):
                _atis_records(value, out, depth + 1)


def _atis_normalize(part):
    """v32: ATIS Relay returns D-ATIS as a JSON object (or arrival+departure object /
    array) encoded as text, and {} for airports without FAA Digital ATIS. Convert to
    clean readable text; return "" for a valid but empty JSON payload, None when the
    part is not JSON (plain ATIS text passes through unchanged)."""
    stripped = part.strip()
    if not stripped.startswith(("{", "[", '"')):
        return None
    try:
        doc = json.loads(stripped)
    except ValueError:
        return None
    if isinstance(doc, str):
        inner = doc.strip()
        if inner.startswith(("{", "[")):
            nested = _atis_normalize(inner)
            return nested
        return _atis_clean(doc) if doc.strip() else ""
    if not isinstance(doc, (dict, list)):
        return None
    records = []
    _atis_records(doc, records)
    if not records:
        return ""
    blocks, stamps, part_lines = [], [], []
    multi = len(records) > 1
    for rec in records:
        text = _atis_clean(rec["text"])
        kind = str(rec.get("display_type") or "").strip().lower()
        if multi or kind in ("arrival", "departure"):
            label = {"arrival": "ARRIVAL ATIS", "departure": "DEPARTURE ATIS"}.get(kind, "ATIS")
            letter = rec.get("letter") or rec.get("atis_code")
            if isinstance(letter, str) and re.fullmatch(r"[A-Za-z]", letter.strip()) and ("INFO " + letter.strip().upper()) not in text.upper():
                label += " INFO " + letter.strip().upper()
            text = label + "\n" + text
        blocks.append(text)
        stamp = rec.get("observed_at")
        if isinstance(stamp, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})", stamp.strip()):
            stamp = stamp.strip() if re.search(r"(?:Z|[+-]\d{2}:\d{2})$", stamp.strip()) else stamp.strip() + "Z"
            stamps.append(stamp)
            kind = str(rec.get("display_type") or "").strip().lower()
            if kind not in ("arrival", "departure"):
                kind = _atis_part_kind(text)
            if kind in ("arrival", "departure"):
                part_lines.append("ATIS-PART %s %s" % (kind.upper(), stamp))
    body = "\n\n".join(blocks)
    if part_lines and (multi or len(part_lines) > 0) and any(True for _ in part_lines):
        body = "\n".join(dict.fromkeys(part_lines)) + "\n" + body
    newest = _atis_newest_stamp(stamps)
    if newest:
        # Machine-readable issue time on its own first line; the web client reads it
        # for the freshness label and does not display it.
        body = "ATIS-OBSERVED " + newest + "\n" + body
    return body


def _atis_instant(stamp):
    """v33 HOLD: parsed UTC instant of an ISO observation time (offsets honoured), or None."""
    from datetime import datetime, timezone
    try:
        text = stamp.strip()
        if text.endswith(("Z", "z")):
            text = text[:-1] + "+00:00"
        moment = datetime.fromisoformat(text)
    except (ValueError, AttributeError):
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return moment.astimezone(timezone.utc)


def _atis_newest_stamp(stamps):
    """v33 HOLD: compare parsed UTC instants, never the raw strings, so
    2026-12-20T23:50:00Z beats 2026-12-21T00:30:00+01:00 (= 23:30Z)."""
    best, best_at = "", None
    for stamp in stamps:
        moment = _atis_instant(stamp)
        if moment is None:
            continue
        if best_at is None or moment > best_at:
            best, best_at = stamp, moment
    return best


_ATIS_HEADER_LINE = re.compile(r"^[ \t]*ATIS-OBSERVED[ \t]+(\S+)[ \t]*$", re.M)


def _atis_split_header(text):
    """Return (header stamps, body without any ATIS-OBSERVED header lines)."""
    found = _ATIS_HEADER_LINE.findall(text)
    return found, _ATIS_HEADER_LINE.sub("", text).strip()


_ATIS_PART_LINE = re.compile(r"^[ \t]*ATIS-PART[ \t]+(ARRIVAL|DEPARTURE)[ \t]+(\S+)[ \t]*$", re.M)


def _atis_split_parts(text):
    """Return (ATIS-PART lines, body without them)."""
    found = [m.group(0).strip() for m in _ATIS_PART_LINE.finditer(text)]
    return found, _ATIS_PART_LINE.sub("", text).strip()


def _atis_part_kind(text):
    """v34: 'arrival' / 'departure' when a normalized ATIS part is labelled as such."""
    head = text.lstrip().split("\n", 1)[0].upper()
    if head.startswith("ARRIVAL ATIS"):
        return "arrival"
    if head.startswith("DEPARTURE ATIS"):
        return "departure"
    first = text.strip().upper()[:80]
    if re.search(r"\bARR(?:IVAL)?\b", first) and not re.search(r"\bDEP(?:ARTURE)?\b", first):
        return "arrival"
    if re.search(r"\bDEP(?:ARTURE)?\b", first) and not re.search(r"\bARR(?:IVAL)?\b", first):
        return "departure"
    return ""


def _atis_payload(status, ctype, body):
    if status == 204:
        return (204, "text/plain; charset=utf-8", b"")
    text = body.decode("utf-8", "replace")
    # Streamable HTTP can deliver notifications and the reply in separate SSE
    # records. Select only the JSON-RPC reply for this request.
    if ctype.split(";", 1)[0].strip().lower() == "text/event-stream" or text.lstrip().startswith(("data:", "event:", ":")):
        events = text.replace("\r\n", "\n").split("\n\n")
        candidates = ["\n".join(line[5:].lstrip(" ") for line in event.splitlines()
                                 if line.startswith("data:")) for event in events]
    else:
        candidates = [text]
    for candidate in candidates:
        try:
            doc = json.loads(candidate)
        except ValueError:
            continue
        if not isinstance(doc, dict) or doc.get("jsonrpc") != "2.0" or doc.get("id") != 1:
            continue
        result = doc.get("result")
        if "error" in doc or not isinstance(result, dict) or result.get("isError", False):
            break
        content = result.get("content")
        if not isinstance(content, list):
            break
        parts = [c["text"].strip() for c in content if isinstance(c, dict)
                 and c.get("type", "text") == "text" and isinstance(c.get("text"), str)
                 and c["text"].strip()]
        if parts:
            # v34 Codex HOLD: normalize every part separately, so mixed plain-text +
            # JSON arrival/departure reports never leak raw JSON or drop a part.
            bodies, kinds, headers = [], [], []
            for part in parts:
                n = _atis_normalize(part)
                piece = part if n is None else n
                if not piece:
                    continue
                found, rest = _atis_split_header(piece)
                headers.extend(found)
                own_parts, rest = _atis_split_parts(rest)
                if not rest:
                    continue
                if len(parts) > 1 and not re.match(r"\s*(?:ARRIVAL|DEPARTURE) ATIS\b", rest):
                    # v34: label an unlabelled arrival/departure part so the client can
                    # track each report kind separately.
                    label = {"arrival": "ARRIVAL ATIS", "departure": "DEPARTURE ATIS"}.get(_atis_part_kind(rest))
                    if label:
                        rest = label + "\n" + rest
                bodies.append(rest)
                kinds.append((found, rest, own_parts))
            joined = "\n\n".join(bodies)
            if not joined:
                return (204, "text/plain; charset=utf-8", b"")
            newest = _atis_newest_stamp(headers)
            lines = []
            # v34: per-kind relay observation lines so arrival and departure keep
            # their own times (one shared newest stamp conflated them).
            for found, rest, own_parts in kinds:
                if own_parts:
                    lines.extend(own_parts)
                    continue
                kind = _atis_part_kind(rest)
                stamp = _atis_newest_stamp(found)
                if kind and stamp:
                    lines.append("ATIS-PART %s %s" % (kind.upper(), stamp))
            lines = list(dict.fromkeys(lines))
            if newest:
                lines.insert(0, "ATIS-OBSERVED " + newest)
            if lines:
                joined = "\n".join(lines) + "\n" + joined
            return (200, "text/plain; charset=utf-8", joined.encode("utf-8"))
        if any(not isinstance(c, dict) or c.get("type", "text") == "text" and
               not isinstance(c.get("text"), str) for c in content):
            break
        return (204, "text/plain; charset=utf-8", b"")
    raise Bad("upstream unavailable", 502, "invalid or failed ATIS response")



# v31: METAR bbox fallbacks. Primary aviationweather.gov JSON API -> secondary
# aviationweather.gov bulk cache CSV -> tertiary Iowa Environmental Mesonet
# per-network current observations, converted to the aviationweather JSON shape.
_METAR_CSV = "https://aviationweather.gov/data/cache/metars.cache.csv"
_IEM_CURRENTS = "https://mesonet.agron.iastate.edu/api/1/currents.json?network=%s"
# Approximate bounds (south, west, north, east) used only to pick which free
# IEM ASOS networks to query; rows are filtered exactly against the bbox.
_IEM_NETWORK_BOUNDS = {
    "AL": (30.1, -88.5, 35.1, -84.8), "AZ": (31.3, -114.9, 37.1, -109.0),
    "AR": (33.0, -94.7, 36.6, -89.6), "CA": (32.5, -124.5, 42.1, -114.1),
    "CO": (36.9, -109.1, 41.1, -102.0), "CT": (40.9, -73.8, 42.1, -71.7),
    "DE": (38.4, -75.8, 39.9, -75.0), "FL": (24.4, -87.7, 31.1, -79.9),
    "GA": (30.3, -85.7, 35.1, -80.8), "IA": (40.3, -96.7, 43.6, -90.1),
    "ID": (41.9, -117.3, 49.1, -111.0), "IL": (36.9, -91.6, 42.6, -87.4),
    "IN": (37.7, -88.1, 41.8, -84.7), "KS": (36.9, -102.1, 40.1, -94.5),
    "KY": (36.4, -89.6, 39.2, -81.9), "LA": (28.9, -94.1, 33.1, -88.8),
    "MA": (41.2, -73.6, 42.9, -69.9), "MD": (37.9, -79.5, 39.8, -75.0),
    "ME": (42.9, -71.1, 47.5, -66.9), "MI": (41.6, -90.5, 48.4, -82.1),
    "MN": (43.4, -97.3, 49.4, -89.4), "MO": (35.9, -95.8, 40.7, -89.0),
    "MS": (30.1, -91.7, 35.1, -88.0), "MT": (44.3, -116.1, 49.1, -104.0),
    "NC": (33.8, -84.4, 36.6, -75.4), "ND": (45.9, -104.1, 49.1, -96.5),
    "NE": (39.9, -104.1, 43.1, -95.3), "NH": (42.6, -72.6, 45.4, -70.6),
    "NJ": (38.9, -75.6, 41.4, -73.8), "NM": (31.3, -109.1, 37.1, -103.0),
    "NV": (35.0, -120.1, 42.1, -114.0), "NY": (40.4, -79.8, 45.1, -71.8),
    "OH": (38.4, -84.9, 42.4, -80.5), "OK": (33.6, -103.1, 37.1, -94.4),
    "OR": (41.9, -124.6, 46.3, -116.4), "PA": (39.7, -80.6, 42.3, -74.6),
    "RI": (41.1, -71.9, 42.1, -71.1), "SC": (32.0, -83.4, 35.3, -78.5),
    "SD": (42.4, -104.1, 46.0, -96.4), "TN": (34.9, -90.4, 36.7, -81.6),
    "TX": (25.8, -106.7, 36.6, -93.5), "UT": (36.9, -114.1, 42.1, -109.0),
    "VA": (36.5, -83.7, 39.5, -75.2), "VT": (42.7, -73.5, 45.1, -71.4),
    "WA": (45.5, -124.8, 49.1, -116.9), "WI": (42.4, -92.9, 47.1, -86.7),
    "WV": (37.2, -82.7, 40.7, -77.7), "WY": (40.9, -111.1, 45.1, -104.0),
    "AK": (51.0, -180.0, 71.5, -129.0), "HI": (18.8, -160.3, 22.3, -154.7),
    "PR": (17.6, -67.3, 18.6, -65.2), "VI": (17.6, -65.1, 18.5, -64.5),
    "GU": (13.2, 144.6, 13.7, 145.0),
}
_CA_PROVINCES = ("AB", "BC", "MB", "NB", "NF", "NS", "NT", "NU", "ON", "PE", "QC", "SK", "YT")


def _in_bbox(lat, lon, s, w, n, e):
    if not (s <= lat <= n):
        return False
    return w <= lon <= e if w <= e else (lon >= w or lon <= e)


def _metar_row(icao, raw, stamp, lat, lon):
    return {"icaoId": icao, "rawOb": raw, "obsTime": int(stamp), "lat": lat, "lon": lon}


def _iso_epoch(text):
    from datetime import datetime
    try:
        return datetime.fromisoformat(str(text).replace("Z", "+00:00")).timestamp()
    except (TypeError, ValueError):
        return 0


def _metar_from_csv(s, w, n, e):
    import csv, io
    with _leg_deadline(LEG_TIMEOUT):
        status, _, body = fetch(_METAR_CSV, ttl=120, max_bytes=2 * 1024 * KiB)
    if status != 200:
        raise Bad("upstream unavailable", 502, "metar cache unavailable")
    rows, reader = [], csv.reader(io.StringIO(body.decode("utf-8", "replace")))
    header = next(reader, None)
    if not header or "station_id" not in header:
        raise Bad("upstream unavailable", 502, "metar cache invalid")
    col = {name: i for i, name in enumerate(header)}
    for rec in reader:
        try:
            lat, lon = float(rec[col["latitude"]]), float(rec[col["longitude"]])
            icao = rec[col["station_id"]].strip().upper()
        except (ValueError, IndexError, KeyError):
            continue
        if (lat, lon) == (-99.99, -99.99) or not _in_bbox(lat, lon, s, w, n, e):
            continue
        try:
            # A short/malformed row is skipped; it never aborts the whole CSV source.
            rows.append(_metar_row(icao, rec[col["raw_text"]], _iso_epoch(rec[col["observation_time"]]), lat, lon))
        except (IndexError, KeyError, TypeError):
            continue
    return rows


def _iem_networks(s, w, n, e):
    names = []
    spans = [(w, e)] if w <= e else [(w, 180), (-180, e)]
    for code, (bs, bw, bn, be) in _IEM_NETWORK_BOUNDS.items():
        if bs <= n and bn >= s and any(bw <= pe and be >= pw for pw, pe in spans):
            names.append(code + "_ASOS")
    if any(bs <= n and bn >= s for bs, bn in [(41.6, 83.2)]):
        names.extend("CA_%s_ASOS" % p for p in _CA_PROVINCES)
    if s <= 32.8 and n >= 14.5:
        names.append("MX__ASOS")
    return names[:12]


def _metar_from_iem(s, w, n, e):
    rows, reached = [], False
    for network in _iem_networks(s, w, n, e):
        try:
            with _leg_deadline(LEG_TIMEOUT):
                status, _, body = fetch(_IEM_CURRENTS % network, ttl=300, max_bytes=2 * 1024 * KiB)
            data = json.loads(body).get("data", []) if status == 200 else None
        except (Bad, ValueError, AttributeError):
            data = None
        if data is None:
            continue
        reached = True
        for ob in data:
            try:
                lat, lon = float(ob["lat"]), float(ob["lon"])
                raw = str(ob.get("raw") or "").strip()
            except (TypeError, ValueError, KeyError):
                continue
            stamp = _iso_epoch(ob.get("utc_valid"))
            if not raw or not stamp or time.time() - stamp > 3 * 3600 or not _in_bbox(lat, lon, s, w, n, e):
                continue  # drop stale IEM "current" rows
            ids = [t for t in raw.split()[:2] if re.fullmatch(r"[A-Z0-9]{4}", t)]
            if not ids:
                continue
            rows.append(_metar_row(ids[0], raw, stamp, lat, lon))
    if not reached:
        raise Bad("upstream unavailable", 502, "iem metar unavailable")
    newest = {}
    for row in rows:  # neighbouring networks can repeat a station
        if row["icaoId"] not in newest or row["obsTime"] > newest[row["icaoId"]]["obsTime"]:
            newest[row["icaoId"]] = row
    return list(newest.values())

def _utc_epoch(text, fmt):
    from datetime import datetime, timezone
    try:
        return datetime.strptime(text.strip(), fmt).replace(tzinfo=timezone.utc).timestamp()
    except (TypeError, ValueError, AttributeError):
        return 0


def _taf_issue_epoch(text, file_stamp):
    """v31 final audit (Codex r4995446866): a tgftp TAF's issue time is the DDHHMMZ
    group encoded in the report itself (e.g. "TAF AMD KJFK 202053Z"), not the file's
    first-line timestamp, which can be later. The day-of-month is resolved against the
    file's UTC year/month: a day after the file's day belongs to the previous month
    (e.g. 312350Z in a file dated the 1st), with year rollover in January.
    Returns 0 when the report has no valid issuance group or no file date is known."""
    from datetime import datetime, timezone
    import calendar
    if not file_stamp or not text:
        return 0
    m = re.search(r"^\s*(?:TAF\s+)?(?:(?:AMD|COR)\s+)?(?:TAF\s+)?[A-Z][A-Z0-9]{3}\s+(\d{2})(\d{2})(\d{2})Z\b",
                  text, re.M)
    if not m:
        return 0
    day, hour, minute = int(m.group(1)), int(m.group(2)), int(m.group(3))
    if not (1 <= day <= 31 and hour <= 23 and minute <= 59):
        return 0
    ref = datetime.fromtimestamp(file_stamp, timezone.utc)
    # Try the file's month, the previous month and the next month; keep the valid
    # candidate closest to the file time (handles month and year rollover both ways).
    best = None
    for shift in (-1, 0, 1):
        year, month = ref.year, ref.month + shift
        if month == 0:
            year, month = year - 1, 12
        elif month == 13:
            year, month = year + 1, 1
        if day > calendar.monthrange(year, month)[1]:
            continue
        candidate = datetime(year, month, day, hour, minute, tzinfo=timezone.utc).timestamp()
        if candidate > file_stamp + 6 * 3600:
            continue  # an issuance well after the file time is not credible
        if best is None or abs(candidate - file_stamp) < abs(best - file_stamp):
            best = candidate
    return best or 0


def _report_fallback(kind, station, text, stamp, source):
    """Fallback METAR/TAF as an aviationweather-shaped JSON row so the browser keeps
    the real observation/issue time, plus the actual source for attribution."""
    row = {"icaoId": station, "source": source}
    if kind == "metar":
        row.update(rawOb=text, obsTime=int(stamp) if stamp else None)
    else:
        row.update(rawTAF=text, issueTime=int(stamp) if stamp else None)
    return 200, "application/json", json.dumps([row]).encode()


def api_report(p):
    _only(p, {"type", "ids"})
    kind = (p.get("type") or ["metar"])[0].lower()
    ids = _station(p)
    if kind in ("metar", "taf"):
        # v31: primary aviationweather.gov -> secondary NOAA tgftp raw text ->
        # tertiary Iowa Environmental Mesonet (METAR only) before "unavailable".
        primary_empty = False
        try:
            with _leg_deadline(LEG_TIMEOUT):
                primary = fetch("https://aviationweather.gov/api/data/%s?ids=%s&format=json" % (kind, ids), ttl=120)
            if primary[0] == 200 and primary[2].strip() not in (b"", b"[]"):
                return primary
            # A successful empty answer means the station has no current report.
            primary_empty = primary[0] in (200, 204)
        except Bad as exc:
            if exc.status == 429:
                pass
        if kind == "taf" and primary_empty:
            # Keep the clean "no report returned" answer instead of extra fallback calls.
            return 200, "application/json", b"[]"
        station = ids.split(",")[0].strip().upper()
        try:
            with _leg_deadline(LEG_TIMEOUT):
                status, _, body = fetch("https://tgftp.nws.noaa.gov/data/observations/metar/stations/%s.TXT" % station
                                    if kind == "metar" else
                                    "https://tgftp.nws.noaa.gov/data/forecasts/taf/stations/%s.TXT" % station, ttl=120)
            lines = body.decode("utf-8", "replace").strip().splitlines()
            text = "\n".join(lines[1:]).strip() if len(lines) > 1 else ""
            if status == 200 and text:
                # tgftp's first line is the report date/time (YYYY/MM/DD HH:MM UTC).
                stamp = _utc_epoch(lines[0], "%Y/%m/%d %H:%M")
                if kind == "taf":
                    # The TAF's own DDHHMMZ issuance group; never the file timestamp.
                    stamp = _taf_issue_epoch(text, stamp)
                return _report_fallback(kind, station, text, stamp, "NOAA tgftp.nws.noaa.gov")
        except Bad:
            pass
        if kind == "metar":
          try:
            q = urllib.parse.urlencode({"station": station[1:] if station.startswith("K") and len(station) == 4 else station,
                                        "data": "metar", "hours": "3", "tz": "UTC", "format": "onlycomma",
                                        "latlon": "no", "missing": "M", "trace": "T", "direct": "no"})
            with _leg_deadline(LEG_TIMEOUT):
                status, _, body = fetch("https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py?" + q, ttl=300)
            rows = [ln for ln in body.decode("utf-8", "replace").splitlines()[1:] if ln.strip()]
            if rows:
                fields = rows[-1].split(",", 2)
                text = fields[-1].strip()
                if text:
                    stamp = _utc_epoch(fields[1], "%Y-%m-%d %H:%M") if len(fields) == 3 else 0
                    return _report_fallback(kind, station, text, stamp, "Iowa Environmental Mesonet ASOS")
          except Exception:
            # v31 final audit: an IEM failure (timeout, 404, bad body) is just "no fallback
            # report"; when the primary already said there is no report, answer [] below.
            pass
        if kind == "metar" and primary_empty:
            return 200, "application/json", b"[]"
        raise Bad("report unavailable", 502, "all report sources unavailable")
    if kind in ("asos", "awos"):
        q = urllib.parse.urlencode({"station": ids[1:] if ids.startswith("K") else ids, "data": "metar",
                                    "hours": "3", "tz": "UTC", "format": "onlycomma", "latlon": "no",
                                    "missing": "M", "trace": "T", "direct": "no", "report_type": "3"})
        status, _, body = fetch("https://mesonet.agron.iastate.edu/cgi-bin/request/asos.py?" + q, ttl=300)
        lines = [ln for ln in body.decode("utf-8", "replace").splitlines()[1:] if ln.strip()]
        text = "\n".join(ln.split(",", 2)[-1] for ln in lines[-6:])
        return (200, "text/plain; charset=utf-8", text.encode("utf-8"))
    if kind == "atis":
        payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                              "params": {"name": "get_datis", "arguments": {"icao": ids}}}).encode()
        return _fetch_validated("https://atisrelay.com/mcp", _atis_payload, ttl=120, data=payload,
                                headers={"Content-Type": "application/json",
                                         "Accept": "application/json, text/event-stream"})
    raise Bad("type must be metar, taf, atis, asos or awos")


def api_rainviewer(p):
    _only(p, set())
    return fetch("https://api.rainviewer.com/public/weather-maps.json", ttl=120)


def _geocode_payload(source, q):
    def normalize(status, _ctype, body):
        if status != 200:
            raise Bad("upstream unavailable", 502, "missing geocoder envelope")
        try:
            doc = json.loads(body)
            if source == "nominatim":
                if not isinstance(doc, list):
                    raise ValueError
                rows = doc
                lat_key, lon_key = "lat", "lon"
            else:
                if not isinstance(doc, dict) or "error" in doc:
                    raise ValueError
                if "results" in doc:
                    rows = doc["results"]
                else:
                    # Open-Meteo can omit results on a genuine empty search.
                    value = doc.get("generationtime_ms")
                    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
                        raise ValueError
                    rows = []
                if not isinstance(rows, list):
                    raise ValueError
                lat_key, lon_key = "latitude", "longitude"
            if not rows:
                return (200, "application/json", b"null")
            row = rows[0]
            if not isinstance(row, dict):
                raise ValueError
            raw_lat, raw_lon = row[lat_key], row[lon_key]
            if type(raw_lat) not in (str, int, float) or type(raw_lon) not in (str, int, float):
                raise ValueError
            lat, lon = float(raw_lat), float(raw_lon)
            if not (-90 <= lat <= 90 and -180 <= lon <= 180):
                raise ValueError
            if source == "nominatim":
                raw_label = row.get("display_name")
                label = raw_label.strip() if isinstance(raw_label, str) else ""
            else:
                label = ", ".join(x.strip() for x in (row.get("name"), row.get("admin1"), row.get("country_code"))
                                  if isinstance(x, str) and x.strip())
        except (ValueError, KeyError, OverflowError):
            raise Bad("upstream unavailable", 502, "invalid geocoder response") from None
        result = {"lat": lat, "lon": lon, "label": label or q, "source": source}
        return (200, "application/json", json.dumps(result).encode())
    return normalize


def api_geocode(p):
    _only(p, {"q"})
    q = (p.get("q") or [""])[0].strip()
    if not q or len(q) > 120 or any(ord(ch) < 32 or ch in "<>{}\\|\x60^" for ch in q):
        raise Bad("q required (max 120 chars)")
    unavailable = False
    try:
        with _nominatim_lock:  # Nominatim usage policy: max 1 request/second
            wait = 1.0 - (time.time() - _nominatim_last[0])
            if wait > 0:
                time.sleep(wait)
            _nominatim_last[0] = time.time()
        primary = _fetch_validated("https://nominatim.openstreetmap.org/search?" +
                                    urllib.parse.urlencode({"q": q, "format": "json", "limit": "1", "addressdetails": "0"}),
                                    _geocode_payload("nominatim", q), ttl=86400)
        if primary[2] != b"null":
            return primary
    except Bad as e:
        if e.status != 502:
            raise
        unavailable = True
    # Fallback: Open-Meteo geocoding understands city / ZIP names.
    try:
        secondary = _fetch_validated("https://geocoding-api.open-meteo.com/v1/search?" +
                                      urllib.parse.urlencode({"name": q, "count": "1", "language": "en", "format": "json"}),
                                      _geocode_payload("open-meteo", q), ttl=86400)
        if secondary[2] != b"null":
            return secondary
    except Bad as e:
        if e.status != 502:
            raise
        unavailable = True
    if unavailable:
        raise Bad("upstream unavailable", 502, "geocoder provider unavailable")
    raise Bad("not found", 404)


PRECIP = precip.PrecipCache()

def _read_cloud(path, limit):
    # v31: "g18:" prefix selects the free NOAA GOES-18 bucket (secondary cloud source).
    url = (cloud.BUCKET18 + path[4:]) if path.startswith("g18:") else (cloud.BUCKET + path)
    with _leg_deadline(BULK_LEG_TIMEOUT):
        status, _, data = fetch(url, max_bytes=limit)
    if status != 200:
        raise OSError("NOAA cloud data unavailable")
    return data

CLOUDS = cloud.CloudService(read=_read_cloud)

def api_observed_cloud(p):
    if p:
        raise Bad("unexpected parameter")
    # Leave time for the client to receive and decode metadata. If the
    # optional same-scan infrared leg is slow, the cloud mask still returns.
    clock = time.monotonic()
    prior = _request_deadline.get()
    token = _request_deadline.set(min(clock + 12, prior) if prior is not None else clock + 12)
    try:
        stamp = CLOUDS.frame()
    finally:
        _request_deadline.reset(token)
    if stamp is None:
        return 503, "application/json", b'{"error":"cloud data unavailable"}'
    return 200, "application/json", json.dumps({"frame": stamp}).encode()

# Final audit: AWS discovery is capped and always leaves MRMS_IEM_RESERVE seconds of the
# 13 s precipitation budget, so the IEM archive listing/download still gets a turn.
MRMS_AWS_DISCOVERY_BUDGET = 4.0
MRMS_IEM_RESERVE = 5.0


def _mrms_aws_source(now=None):
    """Newest NOAA MRMS PrecipRate object on AWS Open Data, or None."""
    now = time.time() if now is None else now
    clock = time.monotonic()
    outer = _request_deadline.get()
    deadline = clock + MRMS_AWS_DISCOVERY_BUDGET
    if outer is not None:
        deadline = min(deadline, outer - MRMS_IEM_RESERVE)
    if deadline <= clock:
        return None  # no room for AWS discovery without starving IEM
    token = _request_deadline.set(deadline)
    try:
        for day_offset in (0, -86400):
            day = time.strftime("%Y%m%d", time.gmtime(now + day_offset))
            try:
                with _leg_deadline(LEG_TIMEOUT):
                    status, _, body = fetch("https://noaa-mrms-pds.s3.amazonaws.com/?list-type=2&prefix=CONUS/PrecipRate_00.00/%s/&max-keys=1000" % day,
                                        ttl=60, max_bytes=512 * KiB)
            except Exception:
                # Timeout/network error: yesterday's listing would likely fail the same way
                # and spend the time IEM needs, so stop AWS discovery here.
                return None
            if status != 200:
                return None
            keys = sorted(re.findall(r"<Key>(CONUS/PrecipRate_00\.00/\d{8}/MRMS_PrecipRate_00\.00_\d{8}-\d{6}\.grib2\.gz)</Key>",
                                     body.decode("utf-8", "replace")))
            if keys:
                return "https://noaa-mrms-pds.s3.amazonaws.com/" + keys[-1]
            # A successful but empty listing (e.g. just after 00 UTC) may still try yesterday.
        return None
    finally:
        _request_deadline.reset(token)


def _mrms_iem_source(now=None):
    """Newest Iowa Environmental Mesonet MRMS PrecipRate archive object, or None."""
    now = time.time() if now is None else now
    for day_offset in (0, -86400):
        day = time.strftime("%Y/%m/%d", time.gmtime(now + day_offset))
        base = "https://mtarchive.geol.iastate.edu/%s/mrms/ncep/PrecipRate/" % day
        try:
            with _leg_deadline(LEG_TIMEOUT):
                status, _, body = fetch(base, ttl=60, max_bytes=1024 * KiB)
        except Bad:
            continue
        names = sorted(set(re.findall(r'href="(PrecipRate_00\.00_\d{8}-\d{6}\.grib2\.gz)"',
                                      body.decode("utf-8", "replace")))) if status == 200 else []
        if names:
            return base + names[-1]
    return None


def _mrms_sources(now=None):
    """Ordered free MRMS PrecipRate URLs: NCEP latest, AWS open data, IEM archive."""
    urls = [precip.SOURCE]
    for discover in (_mrms_aws_source, _mrms_iem_source):
        found = discover(now)
        if found:
            urls.append(found)
    return urls


def _lazy_mrms_sources(errors):
    """Yield the primary, then discover AWS; list IEM only after AWS fails to serve."""
    yield precip.SOURCE
    try:
        aws = _mrms_aws_source()
    except Exception as exc:  # listing failures never mask the primary result
        errors.append(repr(exc))
        aws = None
    if aws:
        yield aws
    try:
        iem = _mrms_iem_source()
    except Exception as exc:
        errors.append(repr(exc))
        iem = None
    if iem:
        yield iem


def api_observed_precip(p):
    if p:
        raise Bad("unexpected parameter")
    def read_mrms():
        # v31: primary NOAA NCEP MRMS -> secondary NOAA MRMS on AWS Open Data ->
        # tertiary Iowa Environmental Mesonet MRMS archive, before "unavailable".
        errors = []
        # Fallbacks are only listed when the primary fails.
        for url in _lazy_mrms_sources(errors):
            try:
                with _leg_deadline(BULK_LEG_TIMEOUT):
                    status, _, data = fetch(url, max_bytes=precip.MAX_COMPRESSED)
                if status == 200 and data:
                    # v33 follow-up: only a fresh, decodable GRIB ends the cascade;
                    # a stale or undecodable HTTP 200 continues to the next source.
                    try:
                        frame = precip.decode_grib(data, time.time())
                        # v34 Codex HOLD: re-check freshness with the current clock
                        # before leaving the source loop, so a frame that expires
                        # during decoding continues to the next source.
                        if not precip.fresh(frame.stamp, time.time()):
                            raise ValueError("MRMS frame expired during decoding")
                    except Exception as exc:
                        errors.append("undecodable or stale GRIB: %r" % (exc,))
                        continue
                    # v34: hand the already decoded frame on; no second decode.
                    PRECIP.remember_decoded(data, frame)
                    return data
                errors.append(status)
            except Bad as exc:
                errors.append(exc.status)
        raise OSError("NOAA precipitation unavailable: %r" % (errors,))
    now = time.monotonic()
    prior = _request_deadline.get()
    token = _request_deadline.set(min(now + PRECIP_CASCADE_BUDGET, prior) if prior is not None else now + PRECIP_CASCADE_BUDGET)
    try:
        frame = PRECIP.latest(read_mrms)
    finally:
        _request_deadline.reset(token)
    if frame is None:
        return 503, "application/json", b'{"error":"precipitation unavailable"}'
    return 200, "application/json", json.dumps({"frame": frame.stamp}).encode()

# v31: on-demand airline & callsign-route lookup (free, no key).
# Primary adsbdb.com -> secondary hexdb.io. Callsign routes are crowdsourced
# scheduled routes, not live FAA-filed IFR/VFR flight plans.
ROUTE_LEG_TIMEOUT = 3.5
ROUTE_TTL = 1800
_ROUTE_CALLSIGN = re.compile(r"[A-Z0-9]{3,8}")
_ROUTE_COMMERCIAL = re.compile(r"[A-Z]{3}[0-9][A-Z0-9]{0,4}")
_ROUTE_AIRPORT = re.compile(r"[A-Z0-9]{3,4}")


def _route_label_restricted(callsign):
    return bool(_PRIVACY_LABEL.search(callsign))


def _route_airport(ap):
    if not isinstance(ap, dict):
        return None
    out = {}
    for key in ("icao_code", "iata_code", "municipality", "name"):
        value = ap.get(key)
        if isinstance(value, str) and value.strip():
            out[key] = value.strip()[:80]
    # Internal only (stripped before responding): used by the position sanity check.
    for key, lo, hi in (("latitude", -90, 90), ("longitude", -180, 180)):
        value = ap.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and lo <= value <= hi:
            out[key] = float(value)
    return out or None


def _route_from_adsbdb(callsign):
    with _leg_deadline(ROUTE_LEG_TIMEOUT):
        status, _, body = fetch("https://api.adsbdb.com/v0/callsign/" + callsign, ttl=ROUTE_TTL, max_bytes=256 * KiB)
    if status != 200:
        return None
    route = (json.loads(body.decode("utf-8", "replace")).get("response") or {}).get("flightroute")
    if not isinstance(route, dict):
        return None
    origin, dest = _route_airport(route.get("origin")), _route_airport(route.get("destination"))
    airline = route.get("airline")
    name = airline.get("name") if isinstance(airline, dict) else None
    airline = name.strip()[:80] if isinstance(name, str) and name.strip() else None
    # v34 Codex HOLD: an airline-only primary answer is incomplete; try the alternate
    # provider for the endpoints and keep the airline if the alternate has none.
    if not origin or not dest:
        return {"airline": airline, "origin": origin, "destination": dest, "source": "adsbdb.com",
                "kind": "callsign-route", "_incomplete": True} if airline or origin or dest else None
    return {"airline": airline, "origin": origin, "destination": dest, "source": "adsbdb.com", "kind": "callsign-route"}


def _route_from_hexdb(callsign):
    with _leg_deadline(ROUTE_LEG_TIMEOUT):
        status, _, body = fetch("https://hexdb.io/api/v1/route/icao/" + callsign, ttl=ROUTE_TTL, max_bytes=64 * KiB)
    if status != 200:
        return None
    route = json.loads(body.decode("utf-8", "replace")).get("route")
    if not isinstance(route, str):
        return None
    parts = [x.strip().upper() for x in route.split("-")]
    if len(parts) < 2 or not all(_ROUTE_AIRPORT.fullmatch(x) for x in (parts[0], parts[-1])):
        return None
    found = {"airline": None, "origin": {"icao_code": parts[0]}, "destination": {"icao_code": parts[-1]},
             "source": "hexdb.io", "kind": "callsign-route"}
    updated = json.loads(body.decode("utf-8", "replace")).get("updatetime")
    if isinstance(updated, (int, float)) and not isinstance(updated, bool) and math.isfinite(updated):
        found["_updated"] = float(updated)
    legs = [(a, b) for a, b in zip(parts, parts[1:])
            if a != b and _ROUTE_AIRPORT.fullmatch(a) and _ROUTE_AIRPORT.fullmatch(b)]
    if len(parts) > 2 and legs:
        found["_legs"] = [{"icao_code": a} for a, _ in legs], [{"icao_code": b} for _, b in legs]
    return found


def api_route(p):
    _only(p, {"callsign", "lat", "lon", "track"})
    raw = (p.get("callsign") or [""])[0].strip().upper()
    # v31 HOLD: only commercial airline callsigns (3-letter ICAO prefix + flight
    # number); registrations such as N123AB are rejected even when called directly.
    if not _ROUTE_COMMERCIAL.fullmatch(raw) or _route_label_restricted(raw):
        raise Bad("invalid or restricted callsign", 400, "invalid or restricted callsign")
    position = _route_position(p)
    if position is not None:
        return _route_checked(raw, position)
    reached = False
    partial = None
    for source in (_route_from_adsbdb, _route_from_hexdb):
        try:
            found = source(raw)
            reached = True
        except Bad as exc:
            # Both providers answer an unknown callsign with HTTP 404.
            if "HTTP 404" in str(getattr(exc, "detail", "") or "") or "HTTP 404" in " ".join(map(str, exc.args)):
                reached = True
            continue
        except Exception:
            continue
        if found and found.get("_incomplete"):
            found.pop("_incomplete", None)
            if partial is None:
                partial = found
            elif not partial.get("airline") and found.get("airline"):
                partial["airline"] = found["airline"]
            continue
        if found:
            if partial and partial.get("airline") and not found.get("airline"):
                found["airline"] = partial["airline"]
            found["callsign"] = raw
            return 200, "application/json", json.dumps(_route_public_found(_route_strip_internal(found)), separators=(",", ":")).encode()
    if partial:
        partial = _route_strip_internal(partial)
        partial["callsign"] = raw
        return 200, "application/json", json.dumps(_route_public_found(partial), separators=(",", ":")).encode()
    if reached:
        return 404, "application/json", b'{"error":"route unknown"}'
    raise Bad("route unavailable", 502, "all route sources unavailable")


def _route_public(ap):
    """Drop internal airport coordinates so the card payload keeps its original shape."""
    if not isinstance(ap, dict):
        return ap
    return {k: v for k, v in ap.items() if k not in ("latitude", "longitude")} or None


def _route_public_found(found):
    if isinstance(found, dict):
        for key in ("origin", "destination"):
            if key in found:
                found[key] = _route_public(_route_enrich_airport(found[key]))
    return found


# Airport names: hexdb.io routes are bare ICAO pairs ("KPDX-KJFK") and adsbdb.com /
# adsb.lol standing data carry a city and airport name but never the state. Every route
# endpoint is enriched from a bundled extract of OurAirports (public domain) so the card
# can show city, state and airport name instead of a bare K designator. No network calls.
_ROUTE_AIRPORT_DB = None
_ROUTE_AIRPORT_DB_LOCK = threading.Lock()


def _route_airport_db():
    global _ROUTE_AIRPORT_DB
    if _ROUTE_AIRPORT_DB is None:
        with _ROUTE_AIRPORT_DB_LOCK:
            if _ROUTE_AIRPORT_DB is None:
                data = {"C": {}, "I": {}}
                try:
                    with gzip.open(os.path.join(HERE, "route_airports.json.gz"), "rt", encoding="utf-8") as fh:
                        loaded = json.load(fh)
                    if isinstance(loaded, dict) and isinstance(loaded.get("C"), dict):
                        data = {"C": loaded["C"], "I": loaded.get("I") if isinstance(loaded.get("I"), dict) else {}}
                except Exception:
                    pass
                _ROUTE_AIRPORT_DB = data
    return _ROUTE_AIRPORT_DB


def _route_db_lookup(code, prefer_iata):
    if not isinstance(code, str):
        return None
    code = code.strip().upper()
    if not _ROUTE_AIRPORT.fullmatch(code):
        return None
    db = _route_airport_db()
    codes, iata = db["C"], db["I"]
    order = ("iata", "code") if prefer_iata or len(code) == 3 else ("code", "iata")
    for how in order:
        if how == "code":
            rec = codes.get(code)
        else:
            mapped = iata.get(code)
            rec = codes.get(mapped) if isinstance(mapped, str) else None
        if isinstance(rec, list) and len(rec) >= 3:
            return rec
    return None


def _route_enrich_airport(ap):
    """Fill missing municipality (city), region (US/CA/AU state or province, else country)
    and airport name from the bundled OurAirports extract. Provider values are kept."""
    if not isinstance(ap, dict):
        return ap
    rec = _route_db_lookup(ap.get("icao_code"), False)
    if rec is None and not ap.get("icao_code"):
        rec = _route_db_lookup(ap.get("iata_code"), True)
    elif rec is None and isinstance(ap.get("icao_code"), str) and len(ap["icao_code"].strip()) == 3:
        rec = _route_db_lookup(ap.get("iata_code"), True)
    if rec is None:
        return ap
    out = dict(ap)
    for key, value, limit in (("municipality", rec[0], 80), ("region", rec[1], 40), ("name", rec[2], 80)):
        if isinstance(value, str) and value.strip() and not out.get(key):
            out[key] = value.strip()[:limit]
    return out


_ROUTE_EARTH_NM = 3440.065


def _route_nm(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * _ROUTE_EARTH_NM * math.asin(min(1.0, math.sqrt(max(0.0, h))))


def _route_bearing(lat1, lon1, lat2, lon2):
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dl = math.radians(lon2 - lon1)
    y = math.sin(dl) * math.cos(p2)
    x = math.cos(p1) * math.sin(p2) - math.sin(p1) * math.cos(p2) * math.cos(dl)
    return (math.degrees(math.atan2(y, x)) + 360.0) % 360.0


def _route_finite_coord(lat, lon):
    if isinstance(lat, bool) or isinstance(lon, bool):
        return None
    if not isinstance(lat, (int, float)) or not isinstance(lon, (int, float)):
        return None
    if not (math.isfinite(lat) and math.isfinite(lon)):
        return None
    if not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return None
    return float(lat), float(lon)


def _route_airport_coords(code):
    """Airport coordinates from hexdb.io (free, no key), cached for a day. None if unknown."""
    if not isinstance(code, str):
        return None
    code = code.strip().upper()
    if not _ROUTE_AIRPORT.fullmatch(code):
        return None
    kinds = ("icao", "iata") if len(code) == 4 else ("iata", "icao")
    for kind in kinds:
        try:
            with _leg_deadline(ROUTE_LEG_TIMEOUT):
                status, _, body = fetch("https://hexdb.io/api/v1/airport/%s/%s" % (kind, code.lower()),
                                        ttl=86400, max_bytes=16 * KiB)
            if status != 200:
                continue
            data = json.loads(body.decode("utf-8", "replace"))
            if isinstance(data, dict):
                got = _route_finite_coord(data.get("latitude"), data.get("longitude"))
                if got:
                    return got
        except Exception:
            continue
    return None


def _route_coords_of(ap):
    if not isinstance(ap, dict):
        return None
    got = _route_finite_coord(ap.get("latitude"), ap.get("longitude"))
    if got:
        return got
    for key in ("icao_code", "iata_code"):
        got = _route_airport_coords(ap.get(key))
        if got:
            return got
    return None


def _route_cross_along(origin, dest, lat, lon):
    """Cross-track and along-track distance (NM) of the aircraft from origin -> destination.

    Along-track is negative behind the origin and greater than the leg length past
    the destination. Spherical, so routes across the dateline are handled.
    """
    d_od = _route_nm(origin[0], origin[1], dest[0], dest[1])
    d13 = _route_nm(origin[0], origin[1], lat, lon) / _ROUTE_EARTH_NM
    t13 = math.radians(_route_bearing(origin[0], origin[1], lat, lon))
    t12 = math.radians(_route_bearing(origin[0], origin[1], dest[0], dest[1]))
    xt = math.asin(max(-1.0, min(1.0, math.sin(d13) * math.sin(t13 - t12)))) * _ROUTE_EARTH_NM
    c = math.cos(xt / _ROUTE_EARTH_NM)
    if abs(c) < 1e-12:
        at = 0.0
    else:
        at = math.acos(max(-1.0, min(1.0, math.cos(d13) / c))) * _ROUTE_EARTH_NM
    if math.cos(t13 - t12) < 0:
        at = -at
    return xt, at, d_od


def _route_fit(found, lat, lon, track):
    """Score how well origin -> destination fits the live position and heading.

    Lower is better. None means the route does not fit and must not be shown.
    The aircraft must lie beside the leg (cross-track), between its ends
    (along-track, with room for departure/arrival maneuvering), and, away from
    both airports, not be heading away from the destination.
    """
    origin = _route_coords_of(found.get("origin"))
    dest = _route_coords_of(found.get("destination"))
    if not origin or not dest:
        return None
    xt, at, d_od = _route_cross_along(origin, dest, lat, lon)
    if d_od < 5.0:
        return None
    d_oa = _route_nm(origin[0], origin[1], lat, lon)
    d_ad = _route_nm(lat, lon, dest[0], dest[1])
    # Keep the previous detour corridor as a coarse guard.
    if d_oa + d_ad > max(d_od * 1.45 + 120.0, 200.0):
        return None
    # Lateral allowance grows with leg length but is capped, so a short leg
    # cannot accept an aircraft hundreds of miles off to the side, while
    # airways and weather deviations on longer legs still fit.
    xt_limit = min(170.0, max(95.0, 0.28 * d_od))
    # Long-haul airways and oceanic tracks can sit farther off the great circle
    # in absolute miles while still being a small fraction of the leg. A short
    # leg that is far off to the side (large fraction) stays rejected.
    if d_od >= 1200.0 and abs(xt) <= 260.0 and abs(xt) <= 0.16 * d_od:
        xt_limit = max(xt_limit, abs(xt))
    if abs(xt) > xt_limit:
        return None
    # Behind the origin or beyond the destination, unless still close to that airport
    # (departure turn, arrival overshoot / procedure).
    if d_oa > 40.0 and at < -60.0:
        return None
    if d_ad > 40.0 and at > d_od + 60.0:
        return None
    heading_pen = 0.0
    if track is not None and d_oa > 25.0 and d_ad > 25.0:
        bearing = _route_bearing(lat, lon, dest[0], dest[1])
        diff = abs((track - bearing + 180.0) % 360.0 - 180.0)
        # In cruise a leg whose destination lies well off the nose is a crossing or
        # unrelated leg, even when the aircraft happens to sit near that leg's line
        # (ASA588 southbound over central California crossed Las Vegas -> San Francisco).
        if diff > 80.0:
            return None
        heading_pen = diff
    # Heading agreement and progress toward the destination count strongly; a small
    # cross-track distance alone must not let a crossing leg win.
    progress_pen = 0.0
    if d_od > 0:
        progress_pen = 15.0 * max(0.0, min(1.0, d_ad / d_od) - 1.0)
    return 0.30 * abs(xt) + 1.6 * heading_pen + progress_pen


def _route_endpoints_plausible(found, lat, lon, track):
    """True only when the aircraft position (and heading, if known) fits origin -> destination.

    Corridor: the detour origin->aircraft->destination must stay near the direct leg.
    Cross-track / along-track: the aircraft must be beside the leg and between its ends.
    Heading: away from both airports, the track must not point away from the destination.
    Unverifiable endpoints (no coordinates) are treated as not plausible.
    """
    return _route_fit(found, lat, lon, track) is not None


def _route_from_standing(callsign):
    """adsb.lol VRS standing-data route (free, no key). Used only as an extra candidate
    when the aircraft position is known, so a stale primary leg can be replaced by a
    position-consistent one. Multi-leg routes use the first and last airport."""
    prefix = callsign[:2]
    if not prefix.isalnum() or not callsign.isalnum():
        return None
    with _leg_deadline(ROUTE_LEG_TIMEOUT):
        status, _, body = fetch("https://vrs-standing-data.adsb.lol/routes/%s/%s.json" % (prefix, callsign),
                                ttl=ROUTE_TTL, max_bytes=64 * KiB)
    if status != 200:
        return None
    data = json.loads(body.decode("utf-8", "replace"))
    airports = data.get("_airports") if isinstance(data, dict) else None
    if not isinstance(airports, list) or len(airports) < 2:
        return None

    def conv(ap):
        if not isinstance(ap, dict):
            return None
        return _route_airport({"icao_code": ap.get("icao"), "iata_code": ap.get("iata"),
                               "municipality": ap.get("location"), "name": ap.get("name"),
                               "latitude": ap.get("lat"), "longitude": ap.get("lon")})

    stops = [conv(ap) for ap in airports]
    origin, dest = stops[0], stops[-1]
    legs = [(a, b) for a, b in zip(stops, stops[1:])
            if a and b and _route_leg_codes(a) != _route_leg_codes(b)]
    if len(airports) > 2 and legs:
        # e.g. KPDX-KSNA-KPDX: first and last are the same airport, so the whole
        # record is useless until it is split into the leg actually being flown.
        base = {"airline": None, "source": "vrs-standing-data.adsb.lol", "kind": "callsign-route"}
        if not origin or not dest or _route_leg_codes(origin) == _route_leg_codes(dest):
            origin, dest = legs[0]
        base.update({"origin": origin, "destination": dest,
                     "_legs": ([a for a, _ in legs], [b for _, b in legs])})
        return base
    if not origin or not dest:
        return None
    return {"airline": None, "origin": origin, "destination": dest,
            "source": "vrs-standing-data.adsb.lol", "kind": "callsign-route"}


def _route_leg_codes(ap):
    if not isinstance(ap, dict):
        return None
    return (ap.get("icao_code") or ap.get("iata_code") or "").upper() or None


def _route_expand_legs(found):
    """Split a multi-leg record into its individual legs (internal _legs removed)."""
    legs = found.pop("_legs", None)
    if not legs:
        return [found]
    out = []
    for origin, dest in zip(legs[0], legs[1]):
        leg = dict(found)
        leg["origin"], leg["destination"] = origin, dest
        out.append(leg)
    return out


def _route_is_stale(found, now=None):
    updated = found.get("_updated")
    if not isinstance(updated, (int, float)):
        return False
    return (time.time() if now is None else now) - updated > _ROUTE_STALE_SECONDS


# Observed track history and per-flight route stability. Route lookups carry the
# aircraft position, so successive lookups of one callsign show where it came from.
# Keyed by callsign; a jump that no aircraft could fly starts a new flight.
_ROUTE_STALE_SECONDS = 3 * 365 * 86400
_ROUTE_HIST_LOCK = threading.Lock()
_ROUTE_HIST = OrderedDict()
_ROUTE_HIST_CAP = 4000
_ROUTE_HIST_GAP = 6 * 3600


def _route_history_add(callsign, lat, lon, track, now=None):
    now = time.time() if now is None else now
    with _ROUTE_HIST_LOCK:
        entry = _ROUTE_HIST.get(callsign)
        if entry is not None:
            last = entry["pts"][-1]
            gap = now - last[0]
            moved = _route_nm(last[1], last[2], lat, lon)
            if gap > _ROUTE_HIST_GAP or gap < -60 or moved > 250.0 + max(0.0, gap) / 3600.0 * 650.0:
                entry = None
        if entry is None:
            entry = {"pts": [], "lock": None}
            _ROUTE_HIST[callsign] = entry
        _ROUTE_HIST.move_to_end(callsign)
        pts = entry["pts"]
        if not pts or _route_nm(pts[-1][1], pts[-1][2], lat, lon) >= 3.0 or now - pts[-1][0] > 600:
            pts.append((now, lat, lon, track))
            if len(pts) > 60:
                del pts[1:len(pts) - 59]
        while len(_ROUTE_HIST) > _ROUTE_HIST_CAP:
            _ROUTE_HIST.popitem(last=False)
        return list(pts), entry.get("lock")


def _route_history_lock(callsign, choice):
    with _ROUTE_HIST_LOCK:
        entry = _ROUTE_HIST.get(callsign)
        if entry is not None:
            entry["lock"] = choice


def _route_history_adjust(found, pts, lat, lon):
    """Use earlier observed positions: the aircraft should have been closer to the
    origin (and farther from the destination) earlier in the flight, and its earlier
    positions should lie along the same leg. Returns a penalty, or None to reject."""
    if len(pts) < 2:
        return 0.0
    origin = _route_coords_of(found.get("origin"))
    dest = _route_coords_of(found.get("destination"))
    if not origin or not dest:
        return None
    _, at_now, d_od = _route_cross_along(origin, dest, lat, lon)
    penalty = 0.0
    checked = 0
    for _, plat, plon, _ptrack in pts[:-1]:
        if _route_nm(plat, plon, lat, lon) < 15.0:
            continue
        xt0, at0, _ = _route_cross_along(origin, dest, plat, plon)
        checked += 1
        # Earlier position ahead of the current one along this leg: flying the other way.
        if at0 > at_now + 25.0:
            return None
        if at0 > at_now + 8.0:
            penalty += 20.0
        xt_limit = min(170.0, max(95.0, 0.28 * d_od))
        if abs(xt0) > xt_limit + 40.0:
            penalty += 25.0
    first = pts[0]
    # The earliest observed point should be on the origin side of the leg.
    d_first_origin = _route_nm(first[1], first[2], origin[0], origin[1])
    d_now_origin = _route_nm(lat, lon, origin[0], origin[1])
    if d_first_origin > d_now_origin + 40.0:
        penalty += 30.0
    # If the earliest observed position is at an airport, compare it with where the
    # aircraft is now: moving away means it departed there, moving closer means it
    # is arriving there. The opposite leg of a round trip otherwise fits near the
    # airport, where the heading check is relaxed.
    anchor = _route_anchor_airport(first[1], first[2])
    if anchor is not None:
        d_first_anchor = _route_nm(first[1], first[2], anchor[0], anchor[1])
        d_now_anchor = _route_nm(lat, lon, anchor[0], anchor[1])
        if d_now_anchor > d_first_anchor + 4.0 and d_first_origin > 30.0:
            return None
        if d_now_anchor + 4.0 < d_first_anchor:
            d_first_dest = _route_nm(first[1], first[2], dest[0], dest[1])
            if d_first_dest > 30.0:
                return None
    return penalty


_ROUTE_ANCHOR_CACHE = {}


def _route_anchor_airport(lat, lon):
    """Nearest large/medium airport within 12 NM of a point, from the bundled
    OurAirports extract (which carries coordinates). None when not near one."""
    key = (round(lat, 2), round(lon, 2))
    if key in _ROUTE_ANCHOR_CACHE:
        return _ROUTE_ANCHOR_CACHE[key]
    best = None
    try:
        data = _airport_detail_db()
    except Exception:
        data = None
    table = data
    if isinstance(table, dict):
        for code, rec in table.items():
            if len(code) != 4 or not isinstance(rec, list) or len(rec) < 9:
                continue
            if rec[8] not in ("large_airport", "medium_airport"):
                continue
            try:
                d = _route_nm(lat, lon, float(rec[5]), float(rec[6]))
            except (TypeError, ValueError):
                continue
            if d <= 12.0 and (best is None or d < best[0]):
                best = (d, float(rec[5]), float(rec[6]))
    result = None if best is None else (best[1], best[2])
    if len(_ROUTE_ANCHOR_CACHE) > 2000:
        _ROUTE_ANCHOR_CACHE.clear()
    _ROUTE_ANCHOR_CACHE[key] = result
    return result


def _route_direction_ambiguous(scored, lat, lon, pts):
    """Near an endpoint, before any movement is observed, a leg and its reverse can
    both fit. If the plausible legs disagree on direction, show no route yet."""
    if len(pts) > 1 or len(scored) < 2:
        return False
    pairs = set()
    for _, _, _, found in scored:
        o, d = _route_coords_of(found.get("origin")), _route_coords_of(found.get("destination"))
        if not o or not d:
            continue
        if min(_route_nm(lat, lon, o[0], o[1]), _route_nm(lat, lon, d[0], d[1])) > 30.0:
            return False
        pairs.add((_route_leg_codes(found.get("origin")), _route_leg_codes(found.get("destination"))))
    for o, d in pairs:
        if (d, o) in pairs:
            return True
    return False


def _route_position(p):
    """Optional live aircraft position. Returns (lat, lon, track) or None when not supplied."""
    has_lat, has_lon = "lat" in p, "lon" in p
    if not has_lat and not has_lon:
        if "track" in p:
            _num(p, "track", 0, 360)  # validate, but heading alone cannot place the aircraft
        return None
    if not has_lat:
        raise Bad("missing or invalid lat")
    if not has_lon:
        raise Bad("missing or invalid lon")
    lat = _num(p, "lat", -90, 90)
    lon = _num(p, "lon", -180, 180)
    track = _num(p, "track", 0, 360) if "track" in p else None
    return lat, lon, track


def _route_strip_internal(found):
    for key in [k for k in found if k.startswith("_")]:
        found.pop(key, None)
    return found


def _route_checked(raw, position):
    lat, lon, track = position
    reached = False
    airline = None
    candidates = []
    partial = None
    for source in (_route_from_adsbdb, _route_from_hexdb, _route_from_standing):
        try:
            found = source(raw)
            reached = True
        except Bad as exc:
            if "HTTP 404" in str(getattr(exc, "detail", "") or "") or "HTTP 404" in " ".join(map(str, exc.args)):
                reached = True
            continue
        except Exception:
            continue
        if not found:
            continue
        incomplete = bool(found.pop("_incomplete", False))
        if found.get("airline") and not airline:
            airline = found["airline"]
        if not incomplete and found.get("origin") and found.get("destination"):
            candidates.extend(_route_expand_legs(found))
        elif partial is None:
            found.pop("_legs", None)
            partial = found
    pts, locked = _route_history_add(raw, lat, lon, track)
    # Consider every source and every leg, then keep the candidate that best matches
    # the live position, heading and observed track history. A stale record (hexdb
    # update years old) loses to any fresher candidate that fits. Source order only
    # breaks an exact tie.
    scored = []
    for order, found in enumerate(candidates):
        score = _route_fit(found, lat, lon, track)
        if score is None:
            continue
        hist = _route_history_adjust(found, pts, lat, lon)
        if hist is None:
            continue
        scored.append((_route_is_stale(found), score + hist, order, found))
    best = None
    if scored and _route_direction_ambiguous(scored, lat, lon, pts):
        scored = []
        ambiguous = True
    else:
        ambiguous = False
    if scored:
        fresh = [x for x in scored if not x[0]]
        pool = fresh or scored
        pool.sort(key=lambda x: (x[1], x[2]))
        best = pool[0][3]
        # Keep one flight's route stable: if the leg chosen earlier still fits and is
        # not clearly worse than the new best, keep showing it instead of flipping.
        if locked is not None:
            for stale, score, order, found in pool:
                if (_route_leg_codes(found.get("origin")), _route_leg_codes(found.get("destination"))) == locked:
                    # It still fits the position, heading and observed history, so keep it.
                    best = found
                    break
        near_end = False
        for ap in (best.get("origin"), best.get("destination")):
            c = _route_coords_of(ap)
            if c and _route_nm(lat, lon, c[0], c[1]) <= 30.0:
                near_end = True
        if not near_end or len(pts) > 1:
            _route_history_lock(raw, (_route_leg_codes(best.get("origin")), _route_leg_codes(best.get("destination"))))
    if best is not None:
        best = _route_strip_internal(dict(best))
        if not best.get("airline") and airline:
            best["airline"] = airline
        best["callsign"] = raw
        best["route_check"] = "position-verified"
        return 200, "application/json", json.dumps(_route_public_found(best), separators=(",", ":")).encode()
    if candidates or partial or airline:
        src = candidates[0].get("source") if candidates else (partial or {}).get("source")
        body = {"airline": airline, "origin": None, "destination": None, "source": src,
                "kind": "callsign-route", "callsign": raw,
                "route_check": "rejected" if candidates else "unverified"}
        return 200, "application/json", json.dumps(body, separators=(",", ":")).encode()
    if reached:
        return 404, "application/json", b'{"error":"route unknown"}'
    raise Bad("route unavailable", 502, "all route sources unavailable")


# AGL: terrain elevation (feet) for the selected aircraft, from Open-Meteo's free elevation API.
_ELEV_CACHE = OrderedDict()
_ELEV_LOCK = threading.Lock()
_ELEV_CAP = 500


def api_elevation(p):
    _only(p, {"lat", "lon"})
    lat = _num(p, "lat", -90, 90)
    lon = _num(p, "lon", -180, 180)
    key = "%.2f,%.2f" % (lat, lon)
    with _ELEV_LOCK:
        hit = _ELEV_CACHE.get(key)
        if hit is not None:
            _ELEV_CACHE.move_to_end(key)
    if hit is not None:
        return 200, "application/json", hit
    try:
        url = "https://api.open-meteo.com/v1/elevation?" + urllib.parse.urlencode(
            {"latitude": "%.4f" % lat, "longitude": "%.4f" % lon})
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=3) as resp:
            data = json.loads(resp.read(65536).decode("utf-8"))
        meters = data["elevation"][0]
        if isinstance(meters, bool) or not isinstance(meters, (int, float)) or not math.isfinite(meters):
            raise ValueError("bad elevation")
        body = json.dumps({"ok": True, "elev_ft": int(round(meters * 3.28084))}, separators=(",", ":")).encode()
    except Exception:
        return 200, "application/json", b'{"ok":false}'  # never 500: the card just keeps MSL
    with _ELEV_LOCK:
        _ELEV_CACHE[key] = body
        _ELEV_CACHE.move_to_end(key)
        while len(_ELEV_CACHE) > _ELEV_CAP:
            _ELEV_CACHE.popitem(last=False)
    return 200, "application/json", body



# ---------------------------------------------------------------- FC-74: tap-on-airport info
# GET /api/airport?code=KTUS aggregates free, no-key sources:
#   identity/runways/frequencies: bundled OurAirports extract (airport_details.json.gz, public domain)
#   supplemental fields: AviationWeather.gov /api/data/airport (FAA NASR-derived)
#   METAR/TAF: api_report (aviationweather.gov -> NOAA tgftp -> IEM failover)
#   D-ATIS: api_report type=atis (ATIS Relay)
_AIRPORT_DETAIL_DB = None
_AIRPORT_DETAIL_LOCK = threading.Lock()
_AIRPORT_CODE = re.compile(r"[A-Z0-9]{3,4}")
_AIRPORT_INFO_CACHE = OrderedDict()
_AIRPORT_INFO_LOCK = threading.Lock()
_AIRPORT_INFO_TTL = 90
_AIRPORT_INFO_CAP = 300
_AIRPORT_TYPE_LABEL = {
    "large_airport": "Large airport", "medium_airport": "Medium airport", "small_airport": "Small airport",
    "heliport": "Heliport", "seaplane_base": "Seaplane base", "balloonport": "Balloonport", "closed": "Closed",
}
_AIRPORT_SURFACE = {
    "ASP": "Asphalt", "ASPH": "Asphalt", "CON": "Concrete", "CONC": "Concrete", "PEM": "Partial asphalt",
    "TURF": "Turf", "GRS": "Grass", "GRE": "Grass", "GRVL": "Gravel", "GVL": "Gravel", "DIRT": "Dirt",
    "WATER": "Water", "SAND": "Sand", "SNOW": "Snow", "ICE": "Ice", "MATS": "Mats", "TREATED": "Treated",
    "COP": "Composite", "BIT": "Bituminous", "CORAL": "Coral", "METAL": "Metal", "WOOD": "Wood",
}
_AIRPORT_FREQ_LABEL = {
    "TWR": "Tower", "LCL": "Tower", "GND": "Ground", "ATIS": "ATIS", "AWOS": "AWOS", "ASOS": "ASOS",
    "CTAF": "CTAF", "UNIC": "UNICOM", "UNICOM": "UNICOM", "A/D": "Approach/Departure", "APP": "Approach",
    "DEP": "Departure", "CLD": "Clearance delivery", "CD": "Clearance delivery", "RDO": "Radio",
    "FSS": "Flight service", "CNTR": "Center", "CNTR/ARTCC": "Center", "MISC": "Other", "INFO": "Information",
    "EMERG": "Emergency", "OPS": "Operations", "RAMP": "Ramp", "APRON": "Apron",
}
_AIRPORT_FREQ_ORDER = ["ATIS", "AWOS", "ASOS", "Tower", "Ground", "Clearance delivery", "Approach/Departure",
                       "Approach", "Departure", "CTAF", "UNICOM"]


def _airport_detail_db():
    global _AIRPORT_DETAIL_DB
    if _AIRPORT_DETAIL_DB is None:
        with _AIRPORT_DETAIL_LOCK:
            if _AIRPORT_DETAIL_DB is None:
                data = {}
                try:
                    with gzip.open(os.path.join(HERE, "airport_details.json.gz"), "rt", encoding="utf-8") as fh:
                        loaded = json.load(fh)
                    if isinstance(loaded, dict) and isinstance(loaded.get("A"), dict):
                        data = loaded["A"]
                except Exception:
                    data = {}
                _AIRPORT_DETAIL_DB = data
    return _AIRPORT_DETAIL_DB


def _apt_text(value, limit=200):
    """Clean display string: printable, collapsed whitespace, never JSON-looking or placeholder text."""
    if isinstance(value, bool) or value is None:
        return ""
    if isinstance(value, (int, float)):
        if not math.isfinite(value):
            return ""
        value = str(value)
    if not isinstance(value, str):
        return ""
    s = "".join(ch if (ch >= " " and ch != "\x7f") else " " for ch in value)
    s = " ".join(s.split())
    if not s or s in ("{}", "[]", "null", "undefined", "None", "-", "N/A"):
        return ""
    if s[0] in "{[" or s[-1] in "}]" and s[0] in "{[\"'":
        return ""
    if '{"' in s or '":' in s:
        return ""
    return s[:limit]


def _apt_num(value, lo, hi):
    if isinstance(value, bool):
        return None
    if isinstance(value, str):
        try:
            value = float(value.strip())
        except ValueError:
            return None
    if not isinstance(value, (int, float)) or not math.isfinite(value) or not (lo <= value <= hi):
        return None
    return float(value)


def _apt_resolve(code):
    """Return (icao_or_ident, bundled_record_or_None). 3-letter IATA codes map through the route table."""
    db = _airport_detail_db()
    rec = db.get(code)
    if rec is None and len(code) == 3:
        mapped = _route_airport_db()["I"].get(code)
        if isinstance(mapped, str):
            rec = db.get(mapped)
            if rec is not None or _ROUTE_AIRPORT.fullmatch(mapped):
                return mapped, rec
        if ("K" + code) in db:
            return "K" + code, db.get("K" + code)
    return code, rec


def _apt_fetch_json(url, ttl):
    try:
        with _leg_deadline(LEG_TIMEOUT):
            status, _, body = fetch(url, ttl=ttl, max_bytes=512 * 1024)
        if status != 200:
            return None
        doc = json.loads(body.decode("utf-8", "replace"))
        return doc
    except Exception:
        return None


def _apt_report(kind, code):
    """(state, text) where state is ok / none / unavailable."""
    try:
        status, _, body = api_report({"type": [kind], "ids": [code]})
    except Bad as exc:
        if getattr(exc, "status", None) == 400:
            return "none", ""
        return "unavailable", ""
    except Exception:
        return "unavailable", ""
    if status == 204:
        return "none", ""
    text = body.decode("utf-8", "replace")
    if kind == "atis":
        return ("ok", text) if text.strip() else ("none", "")
    try:
        rows = json.loads(text)
    except ValueError:
        return "unavailable", ""
    if not isinstance(rows, list):
        return "unavailable", ""
    rows = [r for r in rows if isinstance(r, dict)]
    if not rows:
        return "none", ""
    return "ok", rows


def _apt_wind(wdir, wspd, wgst):
    spd = _apt_num(wspd, 0, 300)
    if spd is None:
        return ""
    if spd == 0 and (wdir in (0, "0", None, "") or str(wdir).upper() == "VRB"):
        base = "Calm"
    elif isinstance(wdir, str) and wdir.strip().upper() == "VRB":
        base = "Variable at %d kt" % round(spd)
    else:
        d = _apt_num(wdir, 0, 360)
        base = ("%03d deg at %d kt" % (int(d) % 360, round(spd))) if d is not None else ("%d kt" % round(spd))
    g = _apt_num(wgst, 0, 300)
    if g:
        base += ", gusting %d kt" % round(g)
    return base


def _apt_vis(v):
    if v is None or isinstance(v, bool):
        return ""
    s = str(v).strip()
    if not s:
        return ""
    if s.endswith("+"):
        return s[:-1] + "+ SM"
    return s + " SM"


def _apt_sky(clouds, cover=None):
    parts, ceiling = [], None
    if isinstance(clouds, list):
        for c in clouds:
            if not isinstance(c, dict):
                continue
            cov = _apt_text(c.get("cover"), 8).upper()
            if not cov:
                continue
            base = _apt_num(c.get("base"), -2000, 60000)
            label = {"CLR": "Clear", "SKC": "Clear", "CAVOK": "Clear (CAVOK)", "FEW": "Few", "SCT": "Scattered",
                     "BKN": "Broken", "OVC": "Overcast", "OVX": "Vertical visibility", "VV": "Vertical visibility"}.get(cov, cov)
            if base is not None and cov not in ("CLR", "SKC", "CAVOK"):
                label += " at %s ft" % format(int(base), ",")
            parts.append(label)
            if cov in ("BKN", "OVC", "OVX", "VV") and base is not None and (ceiling is None or base < ceiling):
                ceiling = base
    if not parts and isinstance(cover, str) and cover.strip():
        parts.append({"CLR": "Clear", "SKC": "Clear", "CAVOK": "Clear (CAVOK)"}.get(cover.strip().upper(), _apt_text(cover, 8)))
    return "; ".join(p for p in parts if p), ceiling


def _apt_altim(raw, hpa):
    m = re.search(r"\bA(\d{4})\b", raw or "")
    if m:
        return "%.2f inHg" % (int(m.group(1)) / 100.0)
    m = re.search(r"\bQ(\d{3,4})\b", raw or "")
    if m:
        return "%d hPa" % int(m.group(1))
    v = _apt_num(hpa, 800, 1100)
    if v is not None:
        return "%.2f inHg" % (v * 0.0295299830714)
    return ""


def _apt_temp(t):
    v = _apt_num(t, -100, 70)
    if v is None:
        return ""
    return "%d C / %d F" % (round(v), round(v * 9 / 5 + 32))


_APT_COVERS = ("SKC", "CLR", "NSC", "NCD", "FEW", "SCT", "BKN", "OVC", "VV", "OVX", "CAVOK")


def _apt_raw_fields(raw):
    """Decode wind, visibility, sky, temperature/dewpoint and flight category from raw METAR text.
    Used when a fallback source (NOAA tgftp / IEM) returns only the raw report."""
    out = {}
    body = (raw or "").split(" RMK", 1)[0]
    toks = body.split()
    clouds = []
    vis = None
    for i, t in enumerate(toks):
        m = re.fullmatch(r"(\d{3}|VRB)(\d{2,3})(?:G(\d{2,3}))?(KT|MPS)", t)
        if m and "wspd" not in out:
            mult = 1.94384 if m.group(4) == "MPS" else 1.0
            out["wdir"] = m.group(1) if m.group(1) == "VRB" else int(m.group(1))
            out["wspd"] = int(m.group(2)) * mult
            if m.group(3):
                out["wgst"] = int(m.group(3)) * mult
            continue
        if t == "CAVOK":
            vis = "10+"
            clouds.append({"cover": "CLR", "base": None})
            continue
        m = re.fullmatch(r"(M|P)?(\d+)(?:/(\d+))?(SM)?", t)
        if m and vis is None and (m.group(4) or (i > 0 and toks[i - 1] != "RMK" and "/" in t) or (m.group(1) and len(t) <= 4 and i > 2)):
            whole = int(m.group(2))
            val = whole + (0.5 if m.group(3) == "2" else 0.25 if m.group(3) == "4" else 0.75 if m.group(3) == "8" else 0)
            if not m.group(4) and not m.group(3):
                # meters (international): convert to statute miles
                val = whole / 1609.344
                txt = "%.1f" % val
            else:
                txt = ("%g" % val)
            vis = (m.group(1) or "").replace("M", "<").replace("P", "") + txt + ("+" if m.group(1) == "P" else "")
            continue
        if t == "SM" and i > 0 and vis is None:
            prev = toks[i - 1]
            if re.fullmatch(r"\d+", prev) and i > 1 and re.fullmatch(r"\d/\d", toks[i - 2]):
                a, b = toks[i - 2].split("/")
                vis = "%g" % (int(prev) + int(a) / int(b))
            continue
        m = re.fullmatch(r"(FEW|SCT|BKN|OVC|VV)(\d{3})(CB|TCU)?", t)
        if m:
            clouds.append({"cover": "VV" if m.group(1) == "VV" else m.group(1), "base": int(m.group(2)) * 100})
            continue
        if t in ("SKC", "CLR", "NSC", "NCD"):
            clouds.append({"cover": "CLR", "base": None})
            continue
        m = re.fullmatch(r"(M?\d{2}|//)/(M?\d{2}|//)?", t)
        if m and "temp" not in out and i > 1:
            def tv(x):
                if not x or x == "//":
                    return None
                return -int(x[1:]) if x.startswith("M") else int(x)
            out["temp"] = tv(m.group(1))
            out["dewp"] = tv(m.group(2))
    if vis is not None:
        out["visib"] = vis
    if clouds:
        out["clouds"] = clouds
    # Flight category from ceiling and visibility.
    ceiling = None
    for c in clouds:
        if c["cover"] in ("BKN", "OVC", "VV") and c["base"] is not None:
            ceiling = c["base"] if ceiling is None else min(ceiling, c["base"])
    vnum = None
    if vis is not None:
        try:
            vnum = float(vis.replace("<", "").replace("+", ""))
        except ValueError:
            vnum = None
    if ceiling is not None or vnum is not None:
        c_ = ceiling if ceiling is not None else 99999
        v_ = vnum if vnum is not None else 99
        if c_ < 500 or v_ < 1:
            out["fltCat"] = "LIFR"
        elif c_ < 1000 or v_ < 3:
            out["fltCat"] = "IFR"
        elif c_ <= 3000 or v_ <= 5:
            out["fltCat"] = "MVFR"
        else:
            out["fltCat"] = "VFR"
    return out


def _apt_metar(code):
    state, rows = _apt_report("metar", code)
    if state != "ok":
        note = ("%s has no current METAR." % code) if state == "none" else "METAR temporarily unavailable."
        return {"available": False, "note": note}
    row = dict(rows[0])
    raw = _apt_text(row.get("rawOb"), 1200)
    if row.get("wspd") is None and row.get("temp") is None and raw:
        for k, v in _apt_raw_fields(raw).items():
            if row.get(k) is None and v is not None:
                row[k] = v
    sky, ceiling = _apt_sky(row.get("clouds"), row.get("cover"))
    cat = _apt_text(row.get("fltCat"), 6).upper()
    if cat not in ("VFR", "MVFR", "IFR", "LIFR"):
        cat = ""
    obs = _apt_num(row.get("obsTime"), 1e9, 1e11)
    out = {
        "available": True,
        "category": cat,
        "wind": _apt_wind(row.get("wdir"), row.get("wspd"), row.get("wgst")),
        "visibility": _apt_vis(row.get("visib")),
        "sky": sky,
        "ceiling_ft": int(ceiling) if ceiling is not None else None,
        "temperature": _apt_temp(row.get("temp")),
        "dewpoint": _apt_temp(row.get("dewp")),
        "altimeter": _apt_altim(raw, row.get("altim")),
        "observed": int(obs) if obs else None,
        "raw": raw,
        "source": _apt_text(row.get("source"), 60) or "aviationweather.gov",
    }
    if not raw:
        out["available"] = False
        out["note"] = "%s has no current METAR." % code
    return out


def _apt_taf_period(f):
    if not isinstance(f, dict):
        return ""
    bits = []
    change = _apt_text(f.get("fcstChange"), 8).upper()
    prob = _apt_num(f.get("probability"), 0, 100)
    head = ""
    if change:
        head = change
    if prob:
        head = (head + " " if head else "") + "PROB%d" % int(prob)
    t_from = _apt_num(f.get("timeFrom"), 1e9, 1e11)
    t_to = _apt_num(f.get("timeBec") or f.get("timeTo"), 1e9, 1e11)
    if t_from:
        a = time.gmtime(t_from)
        span = "%02d%02dZ" % (a.tm_mday, a.tm_hour)
        if t_to:
            b = time.gmtime(t_to)
            span += "-%02d%02dZ" % (b.tm_mday, b.tm_hour)
        head = (head + " " if head else "") + span
    if head:
        bits.append(head.strip())
    w = _apt_wind(f.get("wdir"), f.get("wspd"), f.get("wgst"))
    if w:
        bits.append("wind " + w)
    v = _apt_vis(f.get("visib"))
    if v:
        bits.append("visibility " + v)
    wx = _apt_text(f.get("wxString"), 60)
    if wx:
        bits.append(wx)
    sky, _ = _apt_sky(f.get("clouds"))
    if sky:
        bits.append(sky)
    return ": ".join([bits[0], ", ".join(bits[1:])]) if len(bits) > 1 else (bits[0] if bits else "")


def _apt_taf(code):
    state, rows = _apt_report("taf", code)
    if state != "ok":
        note = ("%s does not publish a TAF." % code) if state == "none" else "TAF temporarily unavailable."
        return {"available": False, "note": note}
    row = rows[0]
    raw = _apt_text(row.get("rawTAF"), 3000)
    periods = []
    if isinstance(row.get("fcsts"), list):
        for f in row["fcsts"][:24]:
            line = _apt_taf_period(f)
            if line:
                periods.append(line)
    if not raw and not periods:
        return {"available": False, "note": "%s does not publish a TAF." % code}
    return {"available": True, "periods": periods, "raw": raw,
            "source": _apt_text(row.get("source"), 60) or "aviationweather.gov"}


def _apt_atis(code, freqs):
    state, text = _apt_report("atis", code)
    freq_bits = []
    for f in freqs:
        if f["type"] in ("ATIS", "AWOS", "ASOS"):
            freq_bits.append("%s %s" % (f["type"], f["mhz"]))
    if state == "ok":
        clean_lines = []
        for ln in text.replace("\r", "").split("\n"):
            ln = "".join(ch if ch >= " " else " " for ch in ln).rstrip()
            if ln.strip() in ("{}", "[]", "null", "undefined") or '{"' in ln:
                continue
            clean_lines.append(ln)
        clean = "\n".join(clean_lines).strip()
        if clean:
            return {"available": True, "text": clean[:4000], "source": "ATIS Relay (FAA D-ATIS)"}
        state = "none"
    if state == "none":
        note = "%s does not publish FAA Digital ATIS (D-ATIS)." % code
    else:
        note = "D-ATIS temporarily unavailable."
    if freq_bits:
        note += " Listen on " + ", ".join(dict.fromkeys(freq_bits)) + " MHz."
    else:
        note += " Use the METAR below for current conditions."
    return {"available": False, "note": note}


def _apt_surface(s):
    s = _apt_text(s, 30).upper()
    if not s:
        return ""
    base = s.split("-")[0]
    return _AIRPORT_SURFACE.get(s) or _AIRPORT_SURFACE.get(base) or s.title()


def _apt_runways(rec, aw):
    out = []
    if rec and isinstance(rec[9], list):
        for r in rec[9][:20]:
            if not isinstance(r, list) or len(r) < 6:
                continue
            rid = _apt_text(r[0], 12)
            if not rid:
                continue
            out.append({"id": rid, "length_ft": r[1] if isinstance(r[1], int) else None,
                        "width_ft": r[2] if isinstance(r[2], int) else None,
                        "surface": _apt_surface(r[3]), "lighted": bool(r[4]), "closed": bool(r[5])})
    if not out and isinstance(aw, dict) and isinstance(aw.get("runways"), list):
        surf = {"A": "Asphalt", "C": "Concrete", "T": "Turf", "G": "Gravel", "W": "Water"}
        for r in aw["runways"][:20]:
            if not isinstance(r, dict):
                continue
            rid = _apt_text(r.get("id"), 12)
            dim = _apt_text(r.get("dimension"), 20)
            m = re.fullmatch(r"(\d+)x(\d+)", dim)
            if rid:
                out.append({"id": rid, "length_ft": int(m.group(1)) if m else None,
                            "width_ft": int(m.group(2)) if m else None,
                            "surface": surf.get(_apt_text(r.get("surface"), 4).upper(), ""),
                            "lighted": None, "closed": False})
    return out


def _apt_freqs(rec, aw):
    out = []
    if rec and isinstance(rec[10], list):
        for f in rec[10][:60]:
            if not isinstance(f, list) or len(f) < 3:
                continue
            kind = _apt_text(f[0], 12).upper()
            mhz = _apt_text(f[2], 10)
            if not mhz or not re.fullmatch(r"\d{2,3}(\.\d{1,3})?", mhz):
                continue
            label = _AIRPORT_FREQ_LABEL.get(kind, kind.title() if kind else "Other")
            desc = _apt_text(f[1], 80)
            if desc.upper() in (kind, label.upper(), "CLNC DEL", "APP/DEP", "UNICOM", "GND", "TWR"):
                desc = ""
            out.append({"type": label, "mhz": mhz, "note": desc})
    if not out and isinstance(aw, dict):
        for item in _apt_text(aw.get("freqs"), 400).split(";"):
            if "," in item:
                k, v = item.split(",", 1)
                v = v.strip()
                if re.fullmatch(r"\d{2,3}(\.\d{1,3})?", v):
                    k = k.strip().upper().split("/")[0]
                    out.append({"type": _AIRPORT_FREQ_LABEL.get(k, k.title()), "mhz": v, "note": ""})
    out.sort(key=lambda f: _AIRPORT_FREQ_ORDER.index(f["type"]) if f["type"] in _AIRPORT_FREQ_ORDER else 50)
    return out


def _apt_supplemental(aw, rec):
    info = []
    if rec:
        info.append(["Type", _AIRPORT_TYPE_LABEL.get(rec[8], _apt_text(rec[8], 30).replace("_", " ").capitalize())])
    if isinstance(aw, dict):
        owner = {"P": "Public", "R": "Private"}.get(_apt_text(aw.get("owner"), 2).upper())
        if owner:
            info.append(["Ownership", owner])
        tower = {"T": "Control tower", "N": "No control tower"}.get(_apt_text(aw.get("tower"), 2).upper())
        if not tower and rec:
            tower = "Control tower" if any(isinstance(f, list) and f and f[0] == "TWR" for f in rec[10]) else None
        if tower:
            info.append(["Tower", tower])
        if _apt_text(aw.get("beacon"), 2).upper() == "B":
            info.append(["Beacon", "Lighted beacon"])
        if _apt_text(aw.get("services"), 2).upper() == "S":
            info.append(["Services", "Services available"])
        md = _apt_text(aw.get("magdec"), 6)
        if md:
            info.append(["Magnetic variation", md])
        faa = _apt_text(aw.get("faaId"), 6)
        if faa:
            info.append(["FAA ID", faa])
    return [{"label": a, "value": b} for a, b in info if b]


def _apt_build(code):
    ident, rec = _apt_resolve(code)
    aw_doc = None
    results = {}

    def run(name, fn, *args):
        try:
            results[name] = fn(*args)
        except Exception:
            results[name] = None

    aw_ids = ident if len(ident) == 4 else code
    jobs = [("aw", _apt_fetch_json, "https://aviationweather.gov/api/data/airport?ids=%s&format=json" % aw_ids, 86400)]
    threads = []
    import contextvars
    for name, fn, *args in jobs:
        ctx = contextvars.copy_context()
        t = threading.Thread(target=ctx.run, args=(run, name, fn, *args), daemon=True)
        threads.append(t)
    # Frequencies are needed for the ATIS fallback note, so compute them first (local data only).
    for t in threads:
        t.start()
    pre_freqs = _apt_freqs(rec, None)
    jobs2 = [("metar", _apt_metar, ident), ("taf", _apt_taf, ident), ("atis", _apt_atis, ident, pre_freqs)]
    threads2 = []
    for name, fn, *args in jobs2:
        ctx = contextvars.copy_context()
        t = threading.Thread(target=ctx.run, args=(run, name, fn, *args), daemon=True)
        threads2.append(t)
        t.start()
    for t in threads + threads2:
        t.join(20)
    aw = None
    doc = results.get("aw")
    if isinstance(doc, list):
        for row in doc:
            if isinstance(row, dict):
                aw = row
                break
    if rec is None and aw is None and not (isinstance(results.get("metar"), dict) and results["metar"].get("available")):
        return None
    name = city = region = country = iata = ""
    lat = lon = elev = None
    if rec:
        name, city, region, country, iata = (_apt_text(rec[0], 100), _apt_text(rec[1], 80), _apt_text(rec[2], 40),
                                             _apt_text(rec[3], 4), _apt_text(rec[4], 4))
        lat, lon = _apt_num(rec[5], -90, 90), _apt_num(rec[6], -180, 180)
        elev = _apt_num(rec[7], -1500, 30000)
    if isinstance(aw, dict):
        if not name:
            name = _apt_text(aw.get("name"), 100).title()
        if not region:
            region = _apt_text(aw.get("state"), 40)
        if not country:
            country = _apt_text(aw.get("country"), 4)
        if not iata:
            iata = _apt_text(aw.get("iataId"), 4)
        if lat is None or lon is None:
            lat, lon = _apt_num(aw.get("lat"), -90, 90), _apt_num(aw.get("lon"), -180, 180)
        if elev is None:
            m = _apt_num(aw.get("elev"), -500, 9000)
            elev = m * 3.28084 if m is not None else None
    if not city or not name:
        db_rec = _route_db_lookup(ident, False)
        if isinstance(db_rec, list) and len(db_rec) >= 3:
            city = city or _apt_text(db_rec[0], 80)
            region = region or _apt_text(db_rec[1], 40)
            name = name or _apt_text(db_rec[2], 100)
    freqs = _apt_freqs(rec, aw)
    atis = results.get("atis")
    if not isinstance(atis, dict):
        atis = {"available": False, "note": "D-ATIS temporarily unavailable."}
    elif not atis.get("available") and not pre_freqs and freqs:
        listen = ", ".join(dict.fromkeys("%s %s" % (f["type"], f["mhz"]) for f in freqs if f["type"] in ("ATIS", "AWOS", "ASOS")))
        if listen:
            atis = dict(atis, note=atis.get("note", "").replace(" Use the METAR below for current conditions.", "") + " Listen on " + listen + " MHz.")
    metar = results.get("metar") if isinstance(results.get("metar"), dict) else {"available": False, "note": "METAR temporarily unavailable."}
    taf = results.get("taf") if isinstance(results.get("taf"), dict) else {"available": False, "note": "TAF temporarily unavailable."}
    faa_id = _apt_text(aw.get("faaId"), 6) if isinstance(aw, dict) else ""
    link_id = ident
    links = [
        {"label": "FAA Chart Supplement (d-CS)", "url": "https://www.faa.gov/air_traffic/flight_info/aeronav/digital_products/dafd/"},
        {"label": "AirNav", "url": "https://www.airnav.com/airport/%s" % link_id},
        {"label": "SkyVector", "url": "https://skyvector.com/airport/%s" % link_id},
    ]
    if country and country != "US":
        links = links[1:]
    return {
        "code": ident,
        "icao": ident,
        "iata": iata,
        "faa": faa_id,
        "name": name or ident,
        "city": city,
        "region": region,
        "country": country,
        "elevation_ft": int(round(elev)) if elev is not None else None,
        "lat": round(lat, 5) if lat is not None else None,
        "lon": round(lon, 5) if lon is not None else None,
        "atis": atis,
        "metar": metar,
        "taf": taf,
        "runways": _apt_runways(rec, aw),
        "frequencies": freqs,
        "supplemental": _apt_supplemental(aw, rec),
        "links": links,
        "sources": "OurAirports (public domain), AviationWeather.gov, NOAA, ATIS Relay",
    }


def api_airport(p):
    _only(p, {"code"})
    try:
        code = p["code"][0].strip().upper()
    except (KeyError, IndexError, AttributeError):
        raise Bad("code must be a 3-4 character airport code")
    if not _AIRPORT_CODE.fullmatch(code):
        raise Bad("code must be a 3-4 character airport code")
    now = time.monotonic()
    with _AIRPORT_INFO_LOCK:
        hit = _AIRPORT_INFO_CACHE.get(code)
        if hit and hit[0] > now:
            _AIRPORT_INFO_CACHE.move_to_end(code)
            status, body = hit[1], hit[2]
            return status, "application/json", body
    info = _apt_build(code)
    if info is None:
        status, body, ttl = 404, b'{"error":"airport unknown"}', 60
    else:
        status, body, ttl = 200, json.dumps(info, separators=(",", ":"), ensure_ascii=False).encode("utf-8"), _AIRPORT_INFO_TTL
        # Do not cache a response whose live weather legs all failed temporarily.
        if info["metar"].get("note") == "METAR temporarily unavailable.":
            ttl = 10
    with _AIRPORT_INFO_LOCK:
        _AIRPORT_INFO_CACHE[code] = (now + ttl, status, body)
        _AIRPORT_INFO_CACHE.move_to_end(code)
        while len(_AIRPORT_INFO_CACHE) > _AIRPORT_INFO_CAP:
            _AIRPORT_INFO_CACHE.popitem(last=False)
    return status, "application/json", body


API_ROUTES = {
    "/api/elevation": api_elevation,
    "/api/observed-precip": api_observed_precip,
    "/api/observed-cloud": api_observed_cloud,
    "/api/adsb": api_adsb,
    "/api/aircraft": api_adsb,
    "/api/metar": api_metar,
    "/api/weather": api_weather,
    "/api/weather-report": api_report,
    "/api/rainviewer": api_rainviewer,
    "/api/geocode": api_geocode,
    "/api/route": api_route,
    "/api/airport": api_airport,
    "/api/flight-times": flight_times.api_flight_times,
}

# ---------------------------------------------------------------- tiles
TILE_PATTERNS = [
    (re.compile(r"^/tiles/eox/(\d{1,2})/(\d{1,6})/(\d{1,6})\.jpg$"),  # v35 review: z17 tiles have 6-digit coordinates
     "https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/%s/%s/%s.jpg", 19),
    (re.compile(r"^/tiles/lights/(\d{1,2})/(\d{1,5})/(\d{1,5})\.png$"),
     "https://gibs.earthdata.nasa.gov/wmts/epsg3857/best/VIIRS_Black_Marble/default/2016-01-01/"
     "GoogleMapsCompatible_Level8/%s/%s/%s.png", 8),
    (re.compile(r"^/tiles/sectional/(\d{1,2})/(\d{1,5})/(\d{1,5})$"),
     "https://tiles.arcgis.com/tiles/ssFJjBXIUyZDrSYZ/arcgis/rest/services/VFR_Sectional/MapServer/tile/%s/%s/%s", 12),
]
RAIN_RE = re.compile(r"^/tiles/rain/v2/radar/[0-9a-f]{6,32}/256/(\d)/(\d{1,3})/(\d{1,3})/2/1_1\.png$")


PRECIP_RE = re.compile(r"^/tiles/precip/([0-9]{10})/([1-9])/([0-9]{1,3})/([0-9]{1,3})\.png$")


CLOUD_RE = re.compile(r"^/tiles/cloud/([0-9]{10})/([1-9])/([0-9]{1,3})/([0-9]{1,3})\.png$")


def _tile_payload(status, _ctype, body):
    if status == 204:
        return (204, "application/octet-stream", b"")
    # Recognize the two supported tile encodings by their byte signatures;
    # providers can deliver either encoding as application/octet-stream.
    if (status == 200 and body.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR")
            and body.find(b"IDAT", 33) >= 0 and body.endswith(b"\x00\x00\x00\x00IEND\xaeB\x60\x82")):
        return (200, "image/png", body)
    if (status == 200 and body.startswith(b"\xff\xd8\xff") and body.find(b"\xff\xda", 3) >= 0
            and body.endswith(b"\xff\xd9")):
        return (200, "image/jpeg", body)
    raise Bad("upstream unavailable", 502, "invalid tile image")


def _tile_budget():
    """Cap this tile request's whole fallback cascade at TILE_CASCADE_BUDGET."""
    now = time.monotonic()
    prior = _request_deadline.get()
    deadline = now + TILE_CASCADE_BUDGET
    return _request_deadline.set(min(deadline, prior) if prior is not None else deadline)


def _tile_cascade_tiered(chain, ttl, fallback_ttl=None):
    """v31: primary -> secondary -> tertiary free tile sources before reporting a tile unavailable.
    Returns (result, tier_index). Fallback tiers may use a shorter cache TTL."""
    token = _tile_budget()
    try:
        def fetch_one(url):
            index = next(i for i, (_, candidate) in enumerate(chain) if candidate == url)
            leg_ttl = ttl if index == 0 or fallback_ttl is None else fallback_ttl
            with _leg_deadline(TILE_LEG_TIMEOUT):
                return _fetch_validated(url, _tile_payload, ttl=leg_ttl)
        result, name, tier = tile_sources.cascade(chain, fetch_one)
        return result, tier
    finally:
        _request_deadline.reset(token)


def _tile_cascade(chain, ttl):
    return _tile_cascade_tiered(chain, ttl)[0]


PHOTO_TILE_VERSION_QUERY = "v=esri1"
SECTIONAL_TILE_VERSION_QUERY = "v=sec2"
PHOTO_TILE_SOURCES = ("arcgis-world-imagery", "eox-s2cloudless", "gibs-blue-marble")
SECTIONAL_MIN_ZOOM = 7
SECTIONAL_NATIVE_MIN_ZOOM = 8
BLUE_MARBLE_MAX_ZOOM = 8
BLUE_MARBLE_CROP_MAX_ZOOM = 16  # deeper children would be a single parent pixel
TRANSPARENT_1X1_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPgPAAEDAQAIicLsAAAAASUVORK5CYII="
)


def _crop_blue_marble(result, z, y, x):
    """v31 HOLD: above zoom 8 Blue Marble only has the zoom-8 parent tile.
    Crop that parent to the requested child quadrant and scale it back to
    256x256 so the fallback never paints a misplaced full parent tile."""
    if z <= BLUE_MARBLE_MAX_ZOOM:
        return result
    if z > BLUE_MARBLE_CROP_MAX_ZOOM or result[0] != 200:
        raise Bad("upstream unavailable", 502, "Blue Marble fallback unavailable above zoom 8")
    from PIL import Image
    import io
    try:
        with Image.open(io.BytesIO(result[2])) as parent:
            parent = parent.convert("RGB")
            width, height = parent.size
            span = 1 << (z - BLUE_MARBLE_MAX_ZOOM)
            left = (x % span) * width / span
            top = (y % span) * height / span
            child = parent.crop((round(left), round(top), round(left + width / span), round(top + height / span)))
            child = child.resize((256, 256), Image.Resampling.BICUBIC)
        out = io.BytesIO()
        child.save(out, format="JPEG", quality=85)
    except Exception:
        raise Bad("upstream unavailable", 502, "Blue Marble crop failed") from None
    return 200, "image/jpeg", out.getvalue()


def _photo_tile_cascade_with_source(z, y, x, preferred_source=None):
    chain = tile_sources.eox_chain(z, y, x)
    if z > BLUE_MARBLE_CROP_MAX_ZOOM:
        chain = [item for item in chain if item[0] != "gibs-blue-marble"]
    if preferred_source in PHOTO_TILE_SOURCES:
        names = [item[0] for item in chain]
        if preferred_source in names:
            chain = chain[names.index(preferred_source):]
        else:
            raise Bad("upstream unavailable", 502, "preferred photo tile source unavailable at zoom")

    token = _tile_budget()
    try:
        return _photo_tile_cascade_legs(z, y, x, chain, return_source=True)
    finally:
        _request_deadline.reset(token)


def _photo_tile_cascade(z, y, x):
    return _photo_tile_cascade_with_source(z, y, x)[:3]


def _photo_tile_cascade_legs(z, y, x, chain, return_source=False):
    def fetch_one(url):
        with _leg_deadline(TILE_LEG_TIMEOUT):
            return _fetch_validated(url, _tile_payload, ttl=86400)

    def fetch_blue(url):
        return _crop_blue_marble(fetch_one(url), z, y, x)

    last = None
    for name, url in chain:
        try:
            result = fetch_blue(url) if name == "gibs-blue-marble" else fetch_one(url)
        except Exception as exc:
            last = exc
            continue
        if result and result[0] in (200, 204):
            if return_source:
                return tuple(result) + ({"tile_source": name},)
            return result
        last = result
    if isinstance(last, Exception):
        raise last
    raise Bad("upstream unavailable", 502, "all photo tile sources unavailable")


def _sectional_transparent_voids(body):
    """Turn opaque near-white (#FDFDFD) border voids in FAA VFR Sectional JPEGs into
    true PNG alpha transparency so the satellite underlay shows cleanly with no milky veil."""
    from collections import deque
    import io
    import numpy as np
    from PIL import Image
    try:
        with Image.open(io.BytesIO(body)) as im:
            arr = np.asarray(im.convert("RGB"), dtype=np.uint8)
    except Exception:
        return (200, "image/jpeg", body)
    h, w, _ = arr.shape
    cmin = arr.min(axis=2)
    cmax = arr.max(axis=2)
    is_white = (cmin >= 244) & ((cmax - cmin) <= 12)
    if float(is_white.mean()) >= 0.995:
        return (200, "image/png", TRANSPARENT_1X1_PNG)
    border_white = (
        int(is_white[0, :].sum()) + int(is_white[-1, :].sum())
        + int(is_white[:, 0].sum()) + int(is_white[:, -1].sum())
    )
    if border_white < 16:
        return (200, "image/jpeg", body)
    iw = is_white.tolist()
    vis = [[False] * w for _ in range(h)]
    q = deque()
    for cx in range(w):
        if iw[0][cx] and not vis[0][cx]:
            vis[0][cx] = True; q.append((0, cx))
        if iw[h - 1][cx] and not vis[h - 1][cx]:
            vis[h - 1][cx] = True; q.append((h - 1, cx))
    for cy in range(1, h - 1):
        if iw[cy][0] and not vis[cy][0]:
            vis[cy][0] = True; q.append((cy, 0))
        if iw[cy][w - 1] and not vis[cy][w - 1]:
            vis[cy][w - 1] = True; q.append((cy, w - 1))
    void_count = 0
    while q:
        cy, cx = q.popleft()
        void_count += 1
        if cy > 0 and iw[cy - 1][cx] and not vis[cy - 1][cx]:
            vis[cy - 1][cx] = True; q.append((cy - 1, cx))
        if cy + 1 < h and iw[cy + 1][cx] and not vis[cy + 1][cx]:
            vis[cy + 1][cx] = True; q.append((cy + 1, cx))
        if cx > 0 and iw[cy][cx - 1] and not vis[cy][cx - 1]:
            vis[cy][cx - 1] = True; q.append((cy, cx - 1))
        if cx + 1 < w and iw[cy][cx + 1] and not vis[cy][cx + 1]:
            vis[cy][cx + 1] = True; q.append((cy, cx + 1))
    if void_count < 512:
        return (200, "image/jpeg", body)
    void_mask = np.asarray(vis, dtype=np.bool_)
    alpha = np.where(void_mask, 0, 255).astype(np.uint8)
    adj = np.zeros_like(void_mask)
    adj[1:, :] |= void_mask[:-1, :]
    adj[:-1, :] |= void_mask[1:, :]
    adj[:, 1:] |= void_mask[:, :-1]
    adj[:, :-1] |= void_mask[:, 1:]
    feather = adj & (~void_mask) & (cmin >= 200) & ((cmax - cmin) <= 25)
    alpha[feather] = 96
    rgba = np.dstack((arr, alpha))
    out = io.BytesIO()
    Image.fromarray(rgba, mode="RGBA").save(out, format="PNG", compress_level=1)
    return (200, "image/png", out.getvalue())


def _sectional_tile(tmpl, z, y, x):
    """Serve FAA VFR Sectional tile with transparent voids; composite z=7 from 2x2 z=8 children."""
    cache_key = "sectional:v2:%d:%d:%d" % (z, y, x)
    now = time.monotonic()
    cached = _cache_get("sectional", cache_key, now)
    if cached is not None:
        return cached
    if z >= SECTIONAL_NATIVE_MIN_ZOOM:
        raw = _fetch_validated(tmpl % (z, y, x), _tile_payload, ttl=86400)
        res = _sectional_transparent_voids(raw[2]) if raw[0] == 200 and raw[1] == "image/jpeg" else raw
        _cache_put("sectional", cache_key, time.monotonic() + 86400, res)
        return res
    if z == SECTIONAL_MIN_ZOOM:
        import io
        from PIL import Image
        coords = [(2 * y + dy, 2 * x + dx, dx, dy) for dy in (0, 1) for dx in (0, 1)]
        children = []
        any_visible = False
        for cy, cx, dx, dy in coords:
            child = _sectional_tile(tmpl, SECTIONAL_NATIVE_MIN_ZOOM, cy, cx)
            children.append((dx, dy, child))
            if child and child[0] == 200 and child[2] != TRANSPARENT_1X1_PNG:
                any_visible = True
        if not any_visible:
            res = (200, "image/png", TRANSPARENT_1X1_PNG)
            _cache_put("sectional", cache_key, time.monotonic() + 86400, res)
            return res
        canvas = Image.new("RGBA", (512, 512), (0, 0, 0, 0))
        for dx, dy, child in children:
            if not child or child[0] != 200 or child[2] == TRANSPARENT_1X1_PNG:
                continue
            try:
                with Image.open(io.BytesIO(child[2])) as cim:
                    canvas.paste(cim.convert("RGBA").resize((256, 256), Image.Resampling.LANCZOS), (dx * 256, dy * 256))
            except Exception:
                continue
        out = io.BytesIO()
        canvas.resize((256, 256), Image.Resampling.LANCZOS).save(out, format="PNG", compress_level=1)
        res = (200, "image/png", out.getvalue())
        _cache_put("sectional", cache_key, time.monotonic() + 86400, res)
        return res
    raise Bad("tile out of range")


def _parse_photo_tile_query(query):
    """Allow ?v=esri1 and optional &src=<valid_photo_source> on /tiles/eox/."""
    if not query or query == PHOTO_TILE_VERSION_QUERY:
        return None
    for src in PHOTO_TILE_SOURCES:
        if query == PHOTO_TILE_VERSION_QUERY + "&src=" + src:
            return src
    raise Bad("unexpected parameter")


def tile_route(path, query=""):
    m = RAIN_RE.match(path)
    if m:
        z, x, y = (int(v) for v in m.groups())
        if z > 7 or x >= 2 ** z or y >= 2 ** z:
            raise Bad("tile out of range")
        result, tier = _tile_cascade_tiered(tile_sources.rain_chain(z, x, y, path), 600, RADAR_FALLBACK_TTL)
        if tier > 1 and result[0] == 200:
            return tuple(result) + ({"radar_fallback": tier},)
        return result
    for rx, tmpl, maxz in TILE_PATTERNS:
        m = rx.match(path)
        if not m:
            continue
        z, a, b = (int(v) for v in m.groups())
        if z > maxz or a >= 2 ** z or b >= 2 ** z:
            raise Bad("tile out of range")
        if "/tiles/eox/" in rx.pattern:
            preferred = _parse_photo_tile_query(query)
            return _photo_tile_cascade_with_source(z, a, b, preferred_source=preferred)
        if "/tiles/lights/" in rx.pattern:
            chain = tile_sources.lights_chain(z, a, b)
            chain[0] = (chain[0][0], tmpl % (z, a, b))
            return _tile_cascade(chain, 86400)
        if "/tiles/sectional/" in rx.pattern:
            if z < SECTIONAL_MIN_ZOOM:
                raise Bad("tile out of range")
            return _sectional_tile(tmpl, z, a, b)
        return _fetch_validated(tmpl % (z, a, b), _tile_payload, ttl=86400)
    raise Bad("unknown tile", 404)


def _route_group(path):
    if path in API_ROUTES:
        return "aircraft" if path in {"/api/adsb", "/api/aircraft"} else path[5:]
    if path.startswith("/tiles/"):
        layer = path.split("/", 3)[2]
        return layer if layer in {"rain", "eox", "lights", "sectional", "precip", "cloud"} else None
    return None


class FlightHTTPServer(ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        _log("route=unknown event=connection_error")


class Handler(SimpleHTTPRequestHandler):
    server_version = "FlightWeb/1.0"

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=WEB_ROOT, **kw)

    def log_message(self, fmt, *args):
        # Base template arguments include request lines, addresses and errors.
        pass

    def log_request(self, code="-", size="-"):
        path = getattr(self, "path", "").partition("?")[0]
        route = _route_group(path) or ("health" if path == "/healthz" else
                                       "shell" if path in SHELL_FILES else "other")
        status = int(code) if isinstance(code, int) else 0
        _log(f"route={route} status={status}")

    def _send(self, status, ctype, body, cache="no-store", retry_after=None, source=None, precip_tile=None, cloud_tile=None, radar_fallback=None, tile_source=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        if retry_after is not None:
            self.send_header("Retry-After", retry_after)
        if status == 200 and source in {"adsb.lol", "airplanes.live", "adsb.fi"}:
            self.send_header("X-Flight-Aircraft-Source", source)
        if precip_tile is not None:
            self.send_header("X-Precip-Coverage", precip_tile.coverage)
            self.send_header("X-Precip-Wet", "1" if precip_tile.wet else "0")
            self.send_header("Access-Control-Expose-Headers", "X-Precip-Coverage, X-Precip-Wet")
        if radar_fallback is not None:
            self.send_header("X-Radar-Fallback", "1")
            self.send_header("X-Radar-Source", "iem-nexrad-n0q" if radar_fallback == 2 else "noaa-mrms-bref")
            self.send_header("X-Radar-Time", "unverified")
            self.send_header("Server-Timing", "radar-fallback")
            self.send_header("Access-Control-Expose-Headers", "X-Radar-Fallback, X-Radar-Source, X-Radar-Time")
        if cloud_tile is not None:
            _, coverage, present = cloud_tile
            self.send_header("X-Cloud-Coverage", coverage)
            self.send_header("X-Cloud-Present", "1" if present else "0")
            self.send_header("Access-Control-Expose-Headers", "X-Cloud-Coverage, X-Cloud-Present")
        if status == 200 and tile_source is not None:
            self.send_header("X-Tile-Source", tile_source)
            self.send_header("Access-Control-Expose-Headers", "X-Tile-Source")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _public(self, status, retry_after=None):
        msg = {429: "too many requests", 502: "upstream unavailable"}.get(status, "internal error")
        self._send(status, "application/json", json.dumps({"error": msg}).encode(), retry_after=retry_after)

    def _fail(self, e):
        # 400/404 text is a short message we wrote. Everything else stays generic.
        msg = str(e)
        if e.status in (400, 404) and "\n" not in msg and len(msg) <= 160:
            return self._send(e.status, "application/json", json.dumps({"error": msg}).encode())
        self._public(e.status if e.status in (429, 500, 502) else 500, e.retry_after)

    def _ready(self):
        # Tag describes checked local shell bytes only, not Git/release state
        # or data providers. No environment values or asset contents are sent.
        checked = hashlib.sha256()
        try:
            for name in sorted(set(SHELL_FILES.values())):
                remaining = 2 * 1024 * 1024
                with open(os.path.join(WEB_ROOT, name), "rb") as source:
                    size = os.fstat(source.fileno()).st_size
                    if size <= 0 or size > remaining:
                        raise ValueError("invalid local shell size")
                    checked.update(name.encode() + b"\0" + str(size).encode() + b"\0")
                    while remaining:
                        chunk = source.read(min(64 * KiB, remaining))
                        if not chunk:
                            break
                        checked.update(chunk)
                        remaining -= len(chunk)
                    if 2 * 1024 * 1024 - remaining != size or source.read(1):
                        raise ValueError("local shell changed during readiness")
        except (OSError, ValueError):
            return self._send(503, "application/json", b'{"ready":false}')
        body = json.dumps({"ready": True, "shell_tag": checked.hexdigest()[:16]}).encode()
        return self._send(200, "application/json", body)

    def do_HEAD(self):
        # Route recognition only, never a data freshness/availability check.
        try:
            path = urllib.parse.urlsplit(self.path).path
        except ValueError:
            return self._send(400, "application/json", b"")
        if path.startswith(("/api/", "/tiles/")):
            known = path in API_ROUTES or RAIN_RE.fullmatch(path) or PRECIP_RE.fullmatch(path) or CLOUD_RE.fullmatch(path) or any(rx.fullmatch(path) for rx, _, _ in TILE_PATTERNS)
            if known:
                self.send_response(204)
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                return
            return self._send(404, "application/json", b"")
        return self.do_GET()

    def do_GET(self):
        token = _cache_group.set(None)
        lease = []
        lease_token = _body_lease.set(lease)
        deadline_token = _request_deadline.set(time.monotonic() + TIMEOUT)
        try:
            parts = urllib.parse.urlsplit(self.path)
            path = parts.path
            group = _route_group(path)
            _cache_group.set(_cache_group_for_route(group))
            if path == "/readyz":
                return self._ready()
            if path == "/healthz":
                return self._send(200, "application/json", b'{"ok": true}')
            proxied = path.startswith("/api/") or path.startswith("/tiles/")
            if proxied:
                if len(path) > 512 or len(parts.query) > 4096:
                    raise Bad("bad request")
                kind = "tile" if path.startswith("/tiles/") else "api"
                retry = _rate_retry(_client_ip(self), kind)
                if retry is not None:
                    raise Bad("too many requests", 429, "rate limit", str(retry))
            if path in API_ROUTES:
                result = API_ROUTES[path](urllib.parse.parse_qs(parts.query))
                if group == "aircraft":
                    retry_after = result[4] if len(result) > 4 else None
                    status, ctype, body, source = result[:4]
                    return self._send(status, ctype, body, source=source, retry_after=retry_after)
                return self._send(*result)
            if path.startswith("/api/"):
                raise Bad("unknown API route", 404)
            if path.startswith("/tiles/"):
                # Photo tiles accept only the imagery cache-bust marker (?v=esri1) so browsers
                # holding the previous 1 h EOX-primary tile refetch the Esri-primary imagery.
                if parts.query:
                    if path.startswith("/tiles/eox/"):
                        _parse_photo_tile_query(parts.query)
                    elif path.startswith("/tiles/sectional/"):
                        if parts.query != SECTIONAL_TILE_VERSION_QUERY:
                            raise Bad("unexpected parameter")
                    else:
                        raise Bad("unexpected parameter")
                if group == "precip":
                    match = PRECIP_RE.fullmatch(path)
                    if not match:
                        raise Bad("unknown tile", 404)
                    stamp, z, x, y = map(int, match.groups())
                    if z > precip.MAX_ZOOM or x >= 2 ** z or y >= 2 ** z:
                        raise Bad("tile out of range")
                    frame = PRECIP.current(stamp=stamp)
                    if frame is None:
                        if PRECIP.current() is not None:
                            raise Bad("precipitation frame unavailable", 404)
                        return self._send(503, "application/json", b'{"error":"precipitation unavailable"}')
                    result = PRECIP.tile(frame, z, x, y)
                    if result is None:
                        raise Bad("too many requests", 429, "precip render limit", "2")
                    if PRECIP.current(stamp=stamp) is None:
                        return self._send(503, "application/json", b'{"error":"precipitation unavailable"}')
                    return self._send(200, "image/png", result.png, precip_tile=result)
                if group == "cloud":
                    match = CLOUD_RE.fullmatch(path)
                    if not match:
                        raise Bad("unknown tile", 404)
                    stamp, z, x, y = map(int, match.groups())
                    if z > cloud.MAX_Z or x >= 2 ** z or y >= 2 ** z:
                        raise Bad("tile out of range")
                    try:
                        raster = CLOUDS.tile(stamp, z, x, y)
                    except BlockingIOError:
                        raise Bad("too many requests", 429, "cloud render limit", "2") from None
                    if raster is None:
                        raise Bad("cloud frame unavailable", 404)
                    return self._send(200, "image/png", raster[0], cloud_tile=raster)
                routed = tile_route(path, parts.query)
                status, ctype, body = routed[:3]
                extra = routed[3] if len(routed) > 3 else {}
                if extra.get("radar_fallback"):
                    # Fallback radar is not the requested RainViewer frame: short browser cache.
                    return self._send(status, ctype, body, cache="public, max-age=%d" % RADAR_FALLBACK_TTL,
                                      radar_fallback=extra["radar_fallback"])
                if extra.get("tile_source"):
                    tsrc = extra["tile_source"]
                    ttl = 3600
                    return self._send(status, ctype, body,
                                      cache=("public, max-age=%d" % ttl) if status == 200 else "no-store",
                                      tile_source=tsrc)
                return self._send(status, ctype, body, cache="public, max-age=3600" if status == 200 else "no-store")
        except Bad as e:
            return self._fail(e)
        except Exception:
            return self._public(500)
        finally:
            _cache_group.reset(token)
            _request_deadline.reset(deadline_token)
            _body_lease.reset(lease_token)
            _body_budget.release(sum(lease))
        if path in SHELL_FILES:
            return self._serve_shell(path)
        return super().do_GET()

    def _shell_cache(self, path):
        if path in SHELL_NO_STORE:
            return "no-store, must-revalidate"
        return "no-cache, no-store, must-revalidate"

    def _serve_shell(self, path):
        """Serve an app-shell file. 304 only when If-None-Match equals the content hash."""
        try:
            with open(os.path.join(WEB_ROOT, SHELL_FILES[path]), "rb") as fh:
                data = fh.read()
        except OSError:
            self.send_error(404, "File not found")
            return
        etag = '"%s"' % hashlib.sha256(data).hexdigest()[:32]
        cache = self._shell_cache(path)
        inm = self.headers.get("If-None-Match", "")
        tags = [p.strip() for p in inm.split(",")] if inm else []
        if etag in tags or inm.strip() == "*":
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", cache)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", self.guess_type(SHELL_FILES[path]))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("ETag", etag)
        self.send_header("Cache-Control", cache)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def end_headers(self):
        path = urllib.parse.urlsplit(self.path).path
        if path not in SHELL_FILES and not path.startswith(("/api/", "/tiles/")):
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def guess_type(self, path):
        if path.endswith(".webmanifest") or path.endswith("manifest.json"):
            return "application/manifest+json"
        if path.endswith(".js"):
            return "text/javascript"
        return super().guess_type(path)


def make_server(host="0.0.0.0", port=8080):  # nosec B104  intentional LAN bind so iPhone/iPad on the same network can open the app
    return FlightHTTPServer((host, port), Handler)


def main():
    port = int(os.environ.get("PORT", sys.argv[1] if len(sys.argv) > 1 else 8080))
    httpd = make_server("0.0.0.0", port)  # nosec B104  intentional LAN bind so iPhone/iPad on the same network can open the app
    print("Airspace Personal web on http://0.0.0.0:%d  (open http://<this-computer-ip>:%d on iPhone/iPad)" % (port, port),
          flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
