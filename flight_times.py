"""Scheduled flight times, delays and updated arrival for the selected airline flight.

Source: SkyLink flight status (GET /v3.1/flight_status/{callsign}). The API key is read
only from the SKYLINK_API_KEY environment variable and is never logged or returned.

Quota safeguards (free plan: 1,000 requests / 30 days, 1 request / second):
- looked up only when the browser asks for one selected/followed airline callsign;
- per-callsign cache (12 min) and negative cache for not-found (30 min) / errors (5 min);
- at most one upstream request per second (a request that would have to wait is skipped);
- daily budget (default 25 per UTC day) and rolling 30-day budget (default 900),
  persisted best-effort so restarts do not reset the count;
- when the key is missing, a budget is spent, or no usable data exists, the endpoint
  answers {"ok": false, "kind": "flight-times"} and the card simply omits the times.
"""
import datetime
import json
import math
import os
import re
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

SKYLINK_URL = "https://data.skylinkapi.com/v3.1/flight_status/"
CACHE_TTL = 12 * 60
NEGATIVE_TTL = 30 * 60
ERROR_TTL = 5 * 60
MIN_INTERVAL = 1.05
MAX_RATE_WAIT = 2.5
DEFAULT_DAILY_BUDGET = 25
DEFAULT_MONTH_BUDGET = 900
CACHE_CAP = 256
MEANINGFUL_MIN = 5
TIMEOUT = 6

_CALLSIGN = re.compile(r"[A-Z]{3}[0-9][A-Z0-9]{0,4}")
_PRIVACY = re.compile(r"^(?:BLOCKED|MASKED|REDACTED|PRIVATE|LADD|PIA)(?:\b|[_-])")
_TIME = re.compile(r"^(\d{1,2}):(\d{2})(?:\s*([AP])\.?M\.?)?$", re.I)
_DATE = re.compile(r"^(\d{1,2})\s+([A-Za-z]{3,9})\.?(?:\s+(\d{4}))?$")
_MONTHS = {m: i for i, m in enumerate(
    ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], 1)}
_UNKNOWN = {"", "--", "-", "n/a", "na", "null", "none", "unknown", "tbd"}

_lock = threading.Lock()
_cache = {}            # callsign -> (expires_monotonic, payload or None)
_inflight = {}         # callsign -> threading.Event
_last_upstream = [None]
_budget = {"loaded": False, "days": {}}


# ------------------------------------------------------------------ parsing helpers
def _clean(value, limit=80):
    if not isinstance(value, str):
        return ""
    value = re.sub(r"[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>]", " ", value)
    value = re.sub(r"\s+", " ", value).strip()
    if value.lower() in _UNKNOWN:
        return ""
    return value[:limit]


def parse_time(value):
    """'10:41' / '1:05 PM' -> minutes after local midnight, or None."""
    text = _clean(value, 16)
    m = _TIME.match(text)
    if not m:
        return None
    hour, minute = int(m.group(1)), int(m.group(2))
    ap = (m.group(3) or "").upper()
    if ap:
        if not 1 <= hour <= 12:
            return None
        hour = hour % 12 + (12 if ap == "P" else 0)
    if hour > 23 or minute > 59:
        return None
    return hour * 60 + minute


def parse_date(value, today=None):
    """'28 Dec' (no year) -> datetime.date, choosing the year nearest to today."""
    text = _clean(value, 20)
    m = _DATE.match(text)
    if not m:
        return None
    day, mon = int(m.group(1)), _MONTHS.get(m.group(2)[:3].lower())
    if not mon:
        return None
    today = today or datetime.datetime.now(datetime.timezone.utc).date()
    if m.group(3):
        years = [int(m.group(3))]
    else:
        years = [today.year - 1, today.year, today.year + 1]
    best = None
    for year in years:
        try:
            cand = datetime.date(year, mon, day)
        except ValueError:
            continue
        if best is None or abs((cand - today).days) < abs((best - today).days):
            best = cand
    return best


def _fmt_time(minutes):
    return "%02d:%02d" % divmod(minutes % 1440, 60)


def _fmt_date(d):
    return "%d %s" % (d.day, ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.month - 1]) if d else ""


def _stamp(time_value, date_value, today):
    minutes = parse_time(time_value)
    if minutes is None:
        return None
    return minutes, parse_date(date_value, today)


def diff_minutes(sched, other):
    """Minutes from scheduled to other (positive = later). Handles midnight and month/year
    rollover through the dates; without usable dates, picks the interpretation within
    +/- 12 hours."""
    if sched is None or other is None:
        return None
    s_min, s_date = sched
    o_min, o_date = other
    delta = o_min - s_min
    if s_date and o_date:
        return (o_date - s_date).days * 1440 + delta
    if delta > 720:
        delta -= 1440
    elif delta < -720:
        delta += 1440
    return delta


def split_airport(value):
    """'PDX \u2022 Portland' -> ('PDX', 'Portland'); 'EGLL' -> ('EGLL', '')."""
    text = _clean(value, 80)
    if not text:
        return "", ""
    parts = re.split(r"\s*[\u2022\u00b7|]\s*", text, maxsplit=1)
    code = re.sub(r"[^A-Z0-9]", "", parts[0].upper())[:4]
    city = parts[1].strip()[:60] if len(parts) > 1 else ""
    if not re.fullmatch(r"[A-Z0-9]{3,4}", code):
        return "", text[:60]
    return code, city


# ------------------------------------------------------------------ budget
def _budget_path():
    path = os.environ.get("SKYLINK_BUDGET_FILE")
    if path:
        return path
    return os.path.join(tempfile.gettempdir(), "flight-web-skylink-budget.json")


def _int_env(name, default):
    try:
        value = int(os.environ.get(name, ""))
        return value if value >= 0 else default
    except ValueError:
        return default


def _load_budget_locked():
    if _budget["loaded"]:
        return
    _budget["loaded"] = True
    try:
        with open(_budget_path(), "r", encoding="utf-8") as fh:
            data = json.load(fh)
        days = data.get("days") if isinstance(data, dict) else None
        if isinstance(days, dict):
            _budget["days"] = {k: int(v) for k, v in days.items()
                               if isinstance(k, str) and isinstance(v, int) and v >= 0}
    except Exception:
        pass


def _save_budget_locked():
    try:
        path = _budget_path()
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump({"days": _budget["days"]}, fh)
        os.replace(tmp, path)
    except Exception:
        pass


def _budget_available_locked(today):
    _load_budget_locked()
    days = _budget["days"]
    cutoff = today - datetime.timedelta(days=29)
    for key in list(days):
        try:
            d = datetime.date.fromisoformat(key)
        except ValueError:
            del days[key]
            continue
        if d < cutoff:
            del days[key]
    daily = _int_env("SKYLINK_DAILY_BUDGET", DEFAULT_DAILY_BUDGET)
    monthly = _int_env("SKYLINK_MONTHLY_BUDGET", DEFAULT_MONTH_BUDGET)
    return days.get(today.isoformat(), 0) < daily and sum(days.values()) < monthly


def _budget_spend_locked(today):
    key = today.isoformat()
    _budget["days"][key] = _budget["days"].get(key, 0) + 1
    _save_budget_locked()


# ------------------------------------------------------------------ upstream
def _api_key():
    return (os.environ.get("SKYLINK_API_KEY") or "").strip()


def fetch_status(callsign, key):
    """Return (http_status, parsed_json_or_None). Never raises with the key in the message."""
    url = SKYLINK_URL + urllib.parse.quote(callsign, safe="")
    req = urllib.request.Request(url, headers={
        "x-api-key": key, "Accept": "application/json", "User-Agent": "flight-web/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            body = resp.read(64 * 1024)
            status = resp.status
    except urllib.error.HTTPError as exc:
        return exc.code, None
    except Exception:
        return 0, None
    try:
        return status, json.loads(body.decode("utf-8", "replace"))
    except Exception:
        return status, None


def _upstream(callsign):
    """One budgeted, rate-limited SkyLink call. Returns (payload_or_None, ttl)."""
    key = _api_key()
    if not key:
        return None, 0
    now = time.monotonic()
    today = datetime.datetime.now(datetime.timezone.utc).date()
    with _lock:
        # Reserve the next slot at least MIN_INTERVAL after the previous upstream call,
        # so upstream requests are spaced by >= 1 second. A short wait is fine; a long
        # queue (more than MAX_RATE_WAIT) is skipped without spending budget.
        slot = now
        if _last_upstream[0] is not None:
            slot = max(now, _last_upstream[0] + MIN_INTERVAL)
        if slot - now > MAX_RATE_WAIT:
            return None, 0
        if not _budget_available_locked(today):
            return None, 0
        _last_upstream[0] = slot
        _budget_spend_locked(today)
    if slot > now:
        time.sleep(slot - now)
    status, data = fetch_status(callsign, key)
    if status == 200 and isinstance(data, dict):
        payload = normalize(data, callsign)
        return (payload, CACHE_TTL) if payload else (None, NEGATIVE_TTL)
    if status in (400, 404):
        return None, NEGATIVE_TTL
    if status in (401, 403):
        return None, ERROR_TTL
    return None, ERROR_TTL


def lookup(callsign):
    now = time.monotonic()
    with _lock:
        hit = _cache.get(callsign)
        if hit and hit[0] > now:
            return hit[1]
        waiter = _inflight.get(callsign)
        if waiter is None:
            _inflight[callsign] = threading.Event()
    if waiter is not None:
        waiter.wait(TIMEOUT + MAX_RATE_WAIT + 2)
        with _lock:
            hit = _cache.get(callsign)
            return hit[1] if hit and hit[0] > time.monotonic() else None
    event = None
    try:
        try:
            payload, ttl = _upstream(callsign)
        except Exception:
            payload, ttl = None, ERROR_TTL
        with _lock:
            if ttl:
                _cache[callsign] = (time.monotonic() + ttl, payload)
                while len(_cache) > CACHE_CAP:
                    oldest = min(_cache, key=lambda k: _cache[k][0])
                    del _cache[oldest]
    finally:
        with _lock:
            event = _inflight.pop(callsign, None)
        if event:
            event.set()
    return payload


# ------------------------------------------------------------------ normalization
def _airport(server, block):
    if not isinstance(block, dict):
        return None
    code, city = split_airport(block.get("airport"))
    if not code:
        return None
    ap = {"iata_code": code} if len(code) == 3 else {"icao_code": code}
    if len(code) == 3:
        ap["icao_code"] = ""
    if city:
        ap["municipality"] = city
    full = _clean(block.get("airport_full"), 80)
    if full:
        ap["name"] = full
    try:
        rec_code = ap.get("icao_code") or code
        db = server._route_airport_db()
        if len(code) == 3:
            mapped = db["I"].get(code)
            if isinstance(mapped, str):
                ap["icao_code"] = mapped
                rec_code = mapped
        rec = db["C"].get(rec_code)
        if isinstance(rec, list) and len(rec) >= 3:
            if rec[0] and not ap.get("municipality"):
                ap["municipality"] = str(rec[0])[:60]
            if rec[1]:
                ap["region"] = str(rec[1])[:40]
            if rec[2] and not ap.get("name"):
                ap["name"] = str(rec[2])[:80]
            if len(rec) >= 4 and rec[3] and not ap.get("iata_code"):
                ap["iata_code"] = str(rec[3])[:4]
    except Exception:
        pass
    if not ap.get("icao_code"):
        ap.pop("icao_code", None)
    return ap


def normalize(data, callsign, today=None):
    import server  # lazy: server imports this module
    dep = data.get("departure") if isinstance(data.get("departure"), dict) else {}
    arr = data.get("arrival") if isinstance(data.get("arrival"), dict) else {}
    origin, dest = _airport(server, dep), _airport(server, arr)
    if not origin or not dest:
        return None
    today = today or datetime.datetime.now(datetime.timezone.utc).date()
    sd = _stamp(dep.get("scheduled_time"), dep.get("scheduled_date"), today)
    ad = _stamp(dep.get("actual_time"), dep.get("actual_date"), today)
    sa = _stamp(arr.get("scheduled_time"), arr.get("scheduled_date"), today)
    ea = _stamp(arr.get("estimated_time"), arr.get("estimated_date"), today)
    if sd is None and sa is None:
        return None
    out = {"ok": True, "kind": "flight-times", "callsign": callsign,
           "departure": origin, "arrival": dest, "local_times": True}
    number = _clean(data.get("flight_number"), 12)
    if number:
        out["flight_number"] = number
    status = _clean(data.get("status"), 40)
    if status:
        out["status"] = status
    if sd:
        out["scheduled_departure"] = _fmt_time(sd[0])
        if sd[1]:
            out["scheduled_departure_date"] = _fmt_date(sd[1])
    if sa:
        out["scheduled_arrival"] = _fmt_time(sa[0])
        if sa[1]:
            out["scheduled_arrival_date"] = _fmt_date(sa[1])
    if sd and ad:
        d = diff_minutes(sd, ad)
        if d is not None and abs(d) < 24 * 60:
            out["actual_departure"] = _fmt_time(ad[0])
            out["departure_delay_min"] = d
    if sa and ea:
        d = diff_minutes(sa, ea)
        if d is not None and abs(d) < 24 * 60:
            out["estimated_arrival"] = _fmt_time(ea[0])
            if ea[1] and sa[1] and ea[1] != sa[1]:
                out["estimated_arrival_date"] = _fmt_date(ea[1])
            out["arrival_delay_min"] = d
    return out


def _leg_check(payload, position):
    """'position-verified', 'rejected' or 'unverified' using the route plausibility check."""
    if position is None:
        return "unverified"
    import server
    lat, lon, track = position
    try:
        found = {"origin": dict(payload["departure"]), "destination": dict(payload["arrival"])}
        fit = server._route_fit(found, lat, lon, track)
    except Exception:
        return "unverified"
    if fit is not None:
        return "position-verified"
    # Distinguish "does not fit" from "could not be checked" (no airport coordinates).
    try:
        if server._route_coords_of(payload["departure"]) and server._route_coords_of(payload["arrival"]):
            return "rejected"
    except Exception:
        pass
    return "unverified"


def _position(server, p):
    has_lat, has_lon = "lat" in p, "lon" in p
    if not has_lat and not has_lon:
        return None
    if not has_lat or not has_lon:
        raise server.Bad("missing or invalid position")
    lat = server._num(p, "lat", -90, 90)
    lon = server._num(p, "lon", -180, 180)
    track = server._num(p, "track", 0, 360) if "track" in p else None
    return lat, lon, track


_NONE = (200, "application/json", b'{"ok":false,"kind":"flight-times"}')


def api_flight_times(p):
    import server
    server._only(p, {"callsign", "lat", "lon", "track"})
    raw = (p.get("callsign") or [""])[0].strip().upper()
    if not _CALLSIGN.fullmatch(raw) or _PRIVACY.search(raw):
        raise server.Bad("invalid or restricted callsign", 400, "invalid or restricted callsign")
    position = _position(server, p)
    payload = lookup(raw)
    if not payload:
        return _NONE
    check = _leg_check(payload, position)
    if check == "rejected":
        return _NONE
    body = dict(payload)
    body["leg_check"] = check
    body["prefer_leg"] = check == "position-verified"
    return 200, "application/json", json.dumps(body, separators=(",", ":")).encode()


def reset_for_tests():
    with _lock:
        _cache.clear()
        _inflight.clear()
        _last_upstream[0] = None
        _budget["loaded"] = False
        _budget["days"] = {}
