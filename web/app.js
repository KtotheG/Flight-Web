/* Airspace Personal — iPhone / iPad Air 2 (iPadOS 15.8) Safari PWA.
 * Vanilla ES2020, no frameworks. Mirrors the Waveshare 7B "Airspace Personal" UI and behaviour. */
(function () {
'use strict';

/* ---------------------------------------------------------------- config */
var CFG = window.FLIGHT_WEB_CONFIG || {};
var API = (CFG.apiBase || '').replace(/\/$/, '');
var RANGES = [10, 25, 50, 100, 250, 300, 400, 500, 1000]; /* quick presets, tenths of NM */
var MIN_MAP_RANGE = 2.5, MAX_MAP_RANGE = 2500; /* 0.25–250 NM display radius; not feed coverage */
var ALT_LABELS = ['ALL', '< 5k ft', '< 10k ft', '10k-30k ft', '> 30k ft'];
var RING_COLORS = [{ name: 'White', rgb: '#ffffff' }, { name: 'Cyan', rgb: '#55eaff' },
                   { name: 'Green', rgb: '#8cff7e' }, { name: 'Amber', rgb: '#ffc45b' }];
var SYMBOL_NAMES = ['Unknown type', 'Light (A1-A2)', 'Large (A0, A3-A4)', 'Heavy (A5)', 'Fighter / high perf (A6)',
  'Rotorcraft (A7)', 'Glider / balloon (B1-B4)', 'UAV / drone (B6)', 'Ground vehicle (C0-C2)', 'Obstruction / space (C3-C4, B7)'];
var REPORT_TABS = ['metar', 'taf', 'atis', 'asos', 'awos'];
var REPORT_SOURCE = { metar: 'aviationweather.gov', taf: 'aviationweather.gov', atis: 'ATIS Relay / FAA SWIM',
                      asos: 'Iowa Environmental Mesonet ASOS', awos: 'aviationweather.gov' };
var POLL_MS = 5000, TRAIL_POINTS = 128, NM_M = 1852, D2R = Math.PI / 180;
var STORE_KEY = 'flight-web-settings-v1';

function $(id) { return document.getElementById(id); }
function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function show(el, on) {
  if (!el) return;
  if (el.classList.contains('hidden') === on &&
      /^(legend|find|settings|notice|confirm|setup|detail-panel|weather-panel|layers-panel|toolbar)$/.test(el.id)) {
    cancelMapHold();
  }
  el.classList.toggle('hidden', !on);
}
function pad2(n) { return (n < 10 ? '0' : '') + n; }
function fmtRange(t) {
  var nm = t / 10, precision = nm < 10 ? 100 : nm < 100 ? 10 : 1;
  return String(Math.round(nm * precision) / precision);
}
function validRange(v) {
  var range = Number(v);
  return Number.isFinite(range) && range > 0 ? clamp(range, MIN_MAP_RANGE, MAX_MAP_RANGE) : 250;
}

/* ---------------------------------------------------------------- persisted settings */
var S = { home: null, homeLabel: '', range: 250, photo: false, theme: 0, ring: 0, ringRgb: null, alt: 0,
          alerts: 3, layers: 0, rain: 0, favorites: [], demo: false };
try {
  var saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
  if (saved && typeof saved === 'object') { for (var k in S) { if (saved[k] !== undefined) S[k] = saved[k]; } }
} catch (e) { /* ignore corrupt storage */ }
S.range = validRange(S.range);
function persist() { try { localStorage.setItem(STORE_KEY, JSON.stringify(S)); } catch (e) { /* private mode */ } }

/* ---------------------------------------------------------------- runtime state */
var canvas = $('radar'), ctx = canvas.getContext('2d');
var W = 0, H = 0, DPR = 1, portrait = false;
var aircraft = {};          /* hex -> track */
var order = [];
var selected = '', followHex = '';
var followTrail = [];
var view = { lat: 0, lon: 0 };           /* camera centre */
var followLocked = false, acquireStart = 0, acquireFrom = null, freeMap = false;
var provider = '', lastUpdate = 0, lastSourceLagMs = 0, feedOk = false, feedFails = 0;
var pendingAircraft = new Map(), adsbRetryUntil = 0, lastAircraftCoverage = null;
var demoMode = false;
var pollTimer = null, pollGeneration = 0, lastFrame = 0, sweepPhase = 0;
var controlsOpen = false, wxTab = 'metar', station = '';
var banner = null;
var alertState = { seen: {}, primed: false, text: '', until: 0, hex: '' };
var tiles = {};             /* url -> {img, ok, failed, t} */
var rainInfo = null, rainFetched = 0;
var wxGrid = null, wxGridKey = '', wxGridAt = 0, wxGridFailed = false;
var metars = null, metarKey = '', metarAt = 0, metarFailed = false;
var panWeatherGeneration = 0, panWeatherPending = false;
var notice = '', photoViewport = null;

function demo() { return !!S.demo; }
function home() { return S.home || { lat: 32.1161, lon: -110.9410 }; }
function ringColor() { return S.ringRgb || RING_COLORS[S.ring].rgb; }

/* ---------------------------------------------------------------- projection (Web Mercator) */
function mercX(lon) { return (lon + 180) / 360; }
function mercY(lat) { var s = Math.sin(clamp(lat, -85, 85) * D2R); return 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI); }
function invMercY(y) { var n = Math.PI * (1 - 2 * y); return Math.atan(Math.sinh(n)) / D2R; }
function invMercX(x) { return x * 360 - 180; }
function pxPerNm() {
  var radiusPx = Math.min(W, H) * (portrait ? 0.40 : 0.415);
  return radiusPx / (S.range / 10);
}
/* CSS px per mercator unit at the view latitude */
function scaleAt(lat) { return pxPerNm() * (40075016.686 / 1852) * Math.max(0.05, Math.cos(lat * D2R)); }
function scale() { return scaleAt(view.lat); }
function wrapMercX(x) { return ((x % 1) + 1) % 1; }
function unproject(x, y) {
  var sc = scale();
  return { x: mercX(view.lon) + (x - W / 2) / sc, y: mercY(view.lat) + (y - H / 2) / sc };
}
function anchorMapPoint(anchor, x, y) {
  var lat = view.lat;
  for (var i = 0; i < 8; i++) lat = clamp(invMercY(anchor.y - (y - H / 2) / scaleAt(lat)), -85, 85);
  view.lat = lat;
  view.lon = invMercX(wrapMercX(anchor.x - (x - W / 2) / scaleAt(lat)));
}
function project(lat, lon) {
  var sc = scale();
  var dx = mercX(lon) - mercX(view.lon);
  if (dx > 0.5) dx -= 1; if (dx < -0.5) dx += 1;
  return { x: W / 2 + dx * sc, y: H / 2 + (mercY(lat) - mercY(view.lat)) * sc };
}
function haversineNm(a, b, c, d) {
  var p1 = a * D2R, p2 = c * D2R, dp = (c - a) * D2R, dl = (d - b) * D2R;
  var h = Math.sin(dp / 2) * Math.sin(dp / 2) + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) * Math.sin(dl / 2);
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(h))) / NM_M;
}
function destPoint(lat, lon, bearingDeg, nm) {
  var br = bearingDeg * D2R, dr = nm * NM_M / 6371008.8, la = lat * D2R, lo = lon * D2R;
  var la2 = Math.asin(Math.sin(la) * Math.cos(dr) + Math.cos(la) * Math.sin(dr) * Math.cos(br));
  var lo2 = lo + Math.atan2(Math.sin(br) * Math.sin(dr) * Math.cos(la), Math.cos(dr) - Math.sin(la) * Math.sin(la2));
  return { lat: la2 / D2R, lon: ((lo2 / D2R + 540) % 360) - 180 };
}

/* ---------------------------------------------------------------- layout */
function layout() {
  W = window.innerWidth; H = window.innerHeight;
  DPR = Math.min(window.devicePixelRatio || 1, 3);
  canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
  canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
  portrait = H > W;
  document.body.classList.toggle('portrait', portrait);
  document.body.classList.toggle('landscape', !portrait);
}
window.addEventListener('resize', layout);
window.addEventListener('orientationchange', function () { setTimeout(layout, 150); });

/* ---------------------------------------------------------------- networking */
function api(path, opts) {
  var o = opts || {};
  o.cache = 'no-store';
  return fetch(API + path, o).then(function (r) {
    if (!r.ok && r.status !== 204) {
      var error = new Error('HTTP ' + r.status);
      error.status = r.status;
      error.retryAfter = r.headers && r.headers.get('Retry-After');
      throw error;
    }
    return r;
  });
}
function apiJson(path) { return api(path).then(function (r) { return r.status === 204 ? null : r.json(); }); }

function tile(url) {
  var now = Date.now();
  var t = tiles[url];
  if (t) t.usedAt = now;
  if (t && t.ok) return t.img;
  if (t && t.loading) return null;
  if (t && t.failed && (t.tries >= 5 || now < t.retryAt)) return null;
  t = t || (tiles[url] = { tries: 0, usedAt: now });
  tiles[url] = t;
  t.gen = (t.gen || 0) + 1;
  var gen = t.gen;
  t.img = new Image();
  t.ok = false;
  t.failed = false;
  t.loading = true;
  t.img.crossOrigin = 'anonymous';
  t.img.onload = function () {
    if (t.gen !== gen) return;
    t.ok = true; t.loading = false; t.failed = false; t.tries = 0;
  };
  t.img.onerror = function () {
    if (t.gen !== gen) return;
    t.loading = false; t.ok = false; t.failed = true;
    t.tries = (t.tries || 0) + 1;
    var wait = [3000, 6000, 12000, 12000, 12000][t.tries - 1] || 12000;
    t.retryAt = t.tries >= 5 ? Infinity : Date.now() + wait;
  };
  t.img.src = url;
  return null;
}
function resetTileRetries() {
  var keys = Object.keys(tiles);
  for (var i = 0; i < keys.length; i++) {
    var t = tiles[keys[i]];
    if (t && t.failed) { t.tries = 0; t.retryAt = 0; t.loading = false; }
  }
}
function pruneTiles() {
  var keys = Object.keys(tiles);
  if (keys.length <= 900) return;
  keys.sort(function (a, b) { return tiles[a].usedAt - tiles[b].usedAt; });
  /* Keep recently drawn tiles (including parents) instead of blanking the whole map. */
  for (var i = 0; i < keys.length - 750; i++) delete tiles[keys[i]];
}
setInterval(pruneTiles, 15000);

/* Draw a slippy tile layer covering the screen. urlFn(z, x, y). */
function drawTileLayer(kind, urlFn, minZ, maxZ, alpha, filter) {
  var sc = scale();
  var z = Math.round(Math.log(sc * DPR / 256) / Math.LN2);
  z = clamp(z, minZ, maxZ);
  var n = Math.pow(2, z), size = sc / n; /* CSS px per tile */
  var cx = mercX(view.lon) * n, cy = mercY(view.lat) * n;
  var x0 = Math.floor(cx - (W / 2) / size), x1 = Math.floor(cx + (W / 2) / size);
  var y0 = Math.max(0, Math.floor(cy - (H / 2) / size)), y1 = Math.min(n - 1, Math.floor(cy + (H / 2) / size));
  ctx.save();
  ctx.globalAlpha = alpha;
  if (filter) ctx.filter = filter;
  var missing = 0, total = 0;
  for (var ty = y0; ty <= y1; ty++) {
    for (var tx = x0; tx <= x1; tx++) {
      var wx = ((tx % n) + n) % n;
      total++;
      var img = tile(urlFn(z, wx, ty));
      var sx = W / 2 + (tx - cx) * size, sy = H / 2 + (ty - cy) * size;
      if (img) ctx.drawImage(img, sx, sy, size + 0.6, size + 0.6);
      else {
        missing++;
        /* fall back to a parent tile so panning never shows blank holes */
        for (var up = 1; up <= 3; up++) {
          var pn = Math.pow(2, z - up); if (z - up < 1) break;
          var pimg = tile(urlFn(z - up, Math.floor(wx / Math.pow(2, up)), Math.floor(ty / Math.pow(2, up))));
          if (pimg) {
            var f = Math.pow(2, up), ox = (wx % f) / f * 256, oy = (ty % f) / f * 256;
            ctx.drawImage(pimg, ox, oy, 256 / f, 256 / f, sx, sy, size + 0.6, size + 0.6);
            break;
          }
        }
      }
    }
  }
  ctx.restore();
  return total ? 1 - missing / total : 1;
}

/* The photo layer uses a geographically registered fallback, not a stretched
 * snapshot. Loaded ancestors cover a child through their exact source crop;
 * loaded descendants cover only their own quadrants. */
function eoxTileUrl(z, x, y) { return API + '/tiles/eox/' + z + '/' + y + '/' + x + '.jpg'; }
function loadedPhoto(z, x, y) {
  var t = tiles[eoxTileUrl(z, x, y)];
  if (!t || !t.ok) return null;
  t.usedAt = Date.now();
  return t.img;
}
function photoRect(x, y, size) {
  // Snap adjacent boundaries to the same device pixel; never fill beyond a tile's footprint.
  var l = Math.round(x * DPR) / DPR, t = Math.round(y * DPR) / DPR;
  var r = Math.round((x + size) * DPR) / DPR, b = Math.round((y + size) * DPR) / DPR;
  return { l: l, t: t, r: r, b: b,
    area: Math.max(0, Math.min(r, W) - Math.max(l, 0)) * Math.max(0, Math.min(b, H) - Math.max(t, 0)) };
}
function drawPhotoImage(img, rect, source) {
  if (!rect.area) return;
  if (source) ctx.drawImage(img, source.x, source.y, source.w, source.h, rect.l, rect.t, rect.r - rect.l, rect.b - rect.t);
  else ctx.drawImage(img, rect.l, rect.t, rect.r - rect.l, rect.b - rect.t);
}
function drawCachedPhotoChildren(z, x, y, sx, sy, size, minDetail, coverage) {
  for (var dy = 0; dy < 2; dy++) for (var dx = 0; dx < 2; dx++) {
    var childX = x * 2 + dx, childY = y * 2 + dy;
    var half = size / 2, left = sx + dx * half, top = sy + dy * half;
    var rect = photoRect(left, top, half);
    if (!rect.area) continue;
    var child = loadedPhoto(z + 1, childX, childY);
    if (child) { drawPhotoImage(child, rect); coverage.ready += rect.area; }
    else if (z + 1 < minDetail) drawCachedPhotoChildren(z + 1, childX, childY, left, top, half, minDetail, coverage);
    else coverage.missing += rect.area;
  }
}
function photoLoading(url) { return !!(tiles[url] && tiles[url].loading); }
function drawPhotoLayer() {
  var minZ = 2, maxZ = 14, sc = scale();
  var requestedZ = Math.round(Math.log(sc * DPR / 256) / Math.LN2);
  var z = clamp(requestedZ, minZ, maxZ);
  var n = Math.pow(2, z), size = sc / n;
  var cx = mercX(view.lon) * n, cy = mercY(view.lat) * n;
  var x0 = Math.floor(cx - W / (2 * size)), x1 = Math.floor(cx + W / (2 * size));
  var y0 = Math.floor(cy - H / (2 * size)), y1 = Math.floor(cy + H / (2 * size));
  var coverage = { missing: 0, lower: 0, ready: 0, loading: false, detailLimited: requestedZ > maxZ };
  var preview = pinch && pinch.changed;
  for (var ty = y0; ty <= y1; ty++) {
    for (var tx = x0; tx <= x1; tx++) {
      var sx = W / 2 + (tx - cx) * size, sy = H / 2 + (ty - cy) * size;
      var rect = photoRect(sx, sy, size);
      if (!rect.area) continue;
      if (ty < 0 || ty >= n) { coverage.missing += rect.area; continue; }
      var wx = ((tx % n) + n) % n;
      var exact = loadedPhoto(z, wx, ty);
      if (exact) { drawPhotoImage(exact, rect); coverage.ready += rect.area; continue; }
      var parent = null, factor = 1;
      for (var pz = z - 1; pz >= minZ; pz--) {
        factor *= 2;
        parent = loadedPhoto(pz, Math.floor(wx / factor), Math.floor(ty / factor));
        if (parent) break;
      }
      var exactUrl = eoxTileUrl(z, wx, ty), coarseUrl = null;
      if (!preview) {
        // One shared fallback request per cell; if that level failed, try
        // farther ancestors on following frames until the documented minimum.
        if (!parent && z > minZ) {
          var coarseZ = Math.max(minZ, z - 2);
          while (true) {
            var k = Math.pow(2, z - coarseZ);
            coarseUrl = eoxTileUrl(coarseZ, Math.floor(wx / k), Math.floor(ty / k));
            if (coarseZ <= minZ || !tiles[coarseUrl] || !tiles[coarseUrl].failed) break;
            coarseZ--;
          }
          tile(coarseUrl);
        }
        tile(exactUrl);
      }
      if (parent) {
        var iw = parent.naturalWidth || parent.width, ih = parent.naturalHeight || parent.height;
        if (iw > 0 && ih > 0) {
          drawPhotoImage(parent, rect, { x: (wx % factor) * iw / factor, y: (ty % factor) * ih / factor,
            w: iw / factor, h: ih / factor });
          coverage.lower += rect.area;
          continue;
        }
      }
      var missingBefore = coverage.missing;
      if (z === maxZ) coverage.missing += rect.area;
      else drawCachedPhotoChildren(z, wx, ty, sx, sy, size, Math.min(maxZ, z + 2), coverage);
      if (coverage.missing > missingBefore && (photoLoading(exactUrl) || (coarseUrl && photoLoading(coarseUrl)))) {
        coverage.loading = true;
      }
    }
  }
  return coverage;
}

// Use the same projected footprint for planning and reporting a search.
function viewportRadiusNm(lat, lon) {
  var points = [[0, 0], [W, 0], [0, H], [W, H], [W / 2, 0], [W / 2, H], [0, H / 2], [W, H / 2]];
  var farthest = 0;
  for (var i = 0; i < points.length; i++) {
    var p = unproject(points[i][0], points[i][1]);
    farthest = Math.max(farthest, haversineNm(lat, lon, invMercY(p.y), invMercX(wrapMercX(p.x))));
  }
  return farthest;
}
var viewportAircraftRequest = null;
function trafficCoverageNotice() {
  if (demo()) return '';
  var searched = lastAircraftCoverage;
  var confirmed = searched && Number.isFinite(searched.lat) && Number.isFinite(searched.lon) &&
      Number.isFinite(searched.radius) && searched.radius > 0;
  if (confirmed && viewportRadiusNm(searched.lat, searched.lon) <= searched.radius) return '';
  var pending = viewportAircraftRequest;
  if (pending && pending.ticket === pollGeneration && !mapGestureInProgress() &&
      viewportRadiusNm(pending.lat, pending.lon) <= pending.radius) return 'Updating aircraft here…';
  return confirmed ? 'Outside last ADS-B search: not scanned' : 'ADS-B coverage not confirmed';
}
function updateCoverageReadout() {
  var parts = [];
  if (S.photo && photoViewport && photoViewport.missing > 0) {
    parts.push(photoViewport.loading ? 'Satellite coverage incomplete (loading)' : 'Satellite coverage incomplete (unavailable)');
  } else if (S.photo && photoViewport && photoViewport.lower > 0) parts.push('Satellite: lower detail');
  else if (S.photo && photoViewport && photoViewport.detailLimited) parts.push('Satellite detail limit');
  var traffic = trafficCoverageNotice();
  if (traffic) parts.push(traffic);
  var label = $('map-coverage');
  if (label.textContent !== parts.join(' · ')) label.textContent = parts.join(' · ');
  show(label, parts.length > 0);
}

/* ---------------------------------------------------------------- solar day/night (NOAA approximation, as core_solar) */
function smooth(x) { x = clamp(x, 0, 1); return x * x * (3 - 2 * x); }
function solarElevation(lat, lon, date) {
  var start = Date.UTC(date.getUTCFullYear(), 0, 0);
  var doy = Math.floor((date.getTime() - start) / 86400000);
  var hour = date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  var g = 2 * Math.PI / 365 * (doy - 1 + (hour - 12) / 24);
  var eqtime = 229.18 * (0.000075 + 0.001868 * Math.cos(g) - 0.032077 * Math.sin(g) - 0.014615 * Math.cos(2 * g) - 0.040849 * Math.sin(2 * g));
  var decl = 0.006918 - 0.399912 * Math.cos(g) + 0.070257 * Math.sin(g) - 0.006758 * Math.cos(2 * g) + 0.000907 * Math.sin(2 * g) - 0.002697 * Math.cos(3 * g) + 0.00148 * Math.sin(3 * g);
  var tst = hour * 60 + eqtime + 4 * lon;
  var ha = (tst / 4 - 180) * D2R, la = lat * D2R;
  var cz = Math.sin(la) * Math.sin(decl) + Math.cos(la) * Math.cos(decl) * Math.cos(ha);
  return Math.asin(clamp(cz, -1, 1)) / D2R;
}
function lighting() {
  var e = solarElevation(home().lat, home().lon, new Date());
  if (e >= 6) return { day: 1, lights: 0 };
  return { day: 0.07 + 0.93 * smooth((e + 12) / 18), lights: smooth((-e + 2) / 14) };
}

/* ---------------------------------------------------------------- symbols */
function symbolFor(cat) {
  if (!cat || cat.length !== 2 || cat[1] < '0' || cat[1] > '7') return 0;
  var n = cat.charCodeAt(1) - 48;
  switch (cat[0]) {
    case 'A': if (n === 1 || n === 2) return 1; if (n === 0 || n === 3 || n === 4) return 2; if (n === 5) return 3; if (n === 6) return 4; return 5;
    case 'B': if (n >= 1 && n <= 4) return 6; if (n === 6) return 7; if (n === 7) return 9; return 0;
    case 'C': if (n <= 2) return 8; if (n === 3 || n === 4) return 9; return 0;
  }
  return 0;
}
function planePath(c, s) {
  c.beginPath();
  c.moveTo(0, -0.52 * s);
  c.bezierCurveTo(0.06 * s, -0.52 * s, 0.08 * s, -0.44 * s, 0.08 * s, -0.30 * s);
  c.lineTo(0.08 * s, -0.14 * s); c.lineTo(0.50 * s, 0.08 * s); c.lineTo(0.50 * s, 0.17 * s);
  c.lineTo(0.08 * s, 0.08 * s); c.lineTo(0.07 * s, 0.34 * s); c.lineTo(0.20 * s, 0.44 * s);
  c.lineTo(0.20 * s, 0.50 * s); c.lineTo(0, 0.45 * s); c.lineTo(-0.20 * s, 0.50 * s);
  c.lineTo(-0.20 * s, 0.44 * s); c.lineTo(-0.07 * s, 0.34 * s); c.lineTo(-0.08 * s, 0.08 * s);
  c.lineTo(-0.50 * s, 0.17 * s); c.lineTo(-0.50 * s, 0.08 * s); c.lineTo(-0.08 * s, -0.14 * s);
  c.lineTo(-0.08 * s, -0.30 * s);
  c.bezierCurveTo(-0.08 * s, -0.44 * s, -0.06 * s, -0.52 * s, 0, -0.52 * s);
  c.closePath();
}
function shapePath(c, sym, s) {
  var i;
  c.beginPath();
  if (sym === 4) { /* fighter: delta */
    c.moveTo(0, -0.52 * s); c.lineTo(0.42 * s, 0.40 * s); c.lineTo(0.10 * s, 0.30 * s); c.lineTo(0, 0.46 * s);
    c.lineTo(-0.10 * s, 0.30 * s); c.lineTo(-0.42 * s, 0.40 * s); c.closePath();
  } else if (sym === 5) { /* rotorcraft */
    c.moveTo(0, -0.5 * s); c.lineTo(0, 0.5 * s); c.moveTo(-0.5 * s, 0); c.lineTo(0.5 * s, 0);
    c.moveTo(0.2 * s, 0); c.arc(0, 0, 0.2 * s, 0, 2 * Math.PI);
  } else if (sym === 6) { /* glider */
    c.moveTo(0, -0.5 * s); c.lineTo(0.05 * s, -0.1 * s); c.lineTo(0.55 * s, 0); c.lineTo(0.05 * s, 0.06 * s);
    c.lineTo(0.04 * s, 0.4 * s); c.lineTo(0.16 * s, 0.48 * s); c.lineTo(-0.16 * s, 0.48 * s); c.lineTo(-0.04 * s, 0.4 * s);
    c.lineTo(-0.05 * s, 0.06 * s); c.lineTo(-0.55 * s, 0); c.lineTo(-0.05 * s, -0.1 * s); c.closePath();
  } else if (sym === 7) { /* UAV quad */
    for (i = 0; i < 4; i++) {
      var a = (45 + 90 * i) * D2R, x = Math.cos(a) * 0.32 * s, y = Math.sin(a) * 0.32 * s;
      c.moveTo(0, 0); c.lineTo(x, y); c.moveTo(x + 0.14 * s, y); c.arc(x, y, 0.14 * s, 0, 2 * Math.PI);
    }
  } else if (sym === 8) { /* ground vehicle */
    c.rect(-0.22 * s, -0.4 * s, 0.44 * s, 0.8 * s);
  } else if (sym === 9) { /* obstruction */
    c.moveTo(0, -0.48 * s); c.lineTo(0.42 * s, 0.36 * s); c.lineTo(-0.42 * s, 0.36 * s); c.closePath();
  }
}
function drawSymbol(c, sym, x, y, span, track, color, selectedRing, heavy) {
  var unknown = track === null || track === undefined || isNaN(track);
  if (selectedRing) {
    c.beginPath(); c.arc(x, y, span / 2 + 4, 0, 2 * Math.PI);
    c.strokeStyle = color; c.lineWidth = 2; c.stroke();
  }
  c.save();
  c.translate(x, y);
  c.rotate(unknown ? 0 : track * D2R);
  if (sym <= 3) {
    var s = sym === 1 ? Math.max(10, span * 0.7) : sym === 3 ? span * 1.3 : span;
    planePath(c, s * (heavy ? 1.28 : 1.12)); c.fillStyle = heavy ? '#1a0018' : '#000'; c.fill();
    if (heavy) { c.lineWidth = 3; c.strokeStyle = '#0b1020'; c.stroke(); }
    planePath(c, s); c.fillStyle = color; c.fill();
  } else {
    c.lineJoin = 'round'; c.lineCap = 'round';
    if (sym === 5) {
      shapePath(c, sym, span * (heavy ? 1.32 : 1.18)); c.strokeStyle = heavy ? '#0b1020' : '#000'; c.lineWidth = heavy ? 7 : 5; c.stroke();
      shapePath(c, sym, span); c.strokeStyle = color; c.lineWidth = heavy ? 3.5 : 2.5; c.stroke();
    } else {
      shapePath(c, sym, span * (heavy ? 1.32 : 1.18)); c.fillStyle = heavy ? '#1a0018' : '#000'; c.fill();
      if (sym === 7 || heavy) { c.strokeStyle = heavy ? '#0b1020' : '#000'; c.lineWidth = heavy ? 4 : 4; c.stroke(); }
      shapePath(c, sym, span); c.fillStyle = color; c.fill();
      if (sym === 7) { c.strokeStyle = color; c.lineWidth = 2; c.stroke(); }
    }
  }
  c.restore();
}

/* ---------------------------------------------------------------- aircraft feed */
function normQuery(q) { return String(q || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8); }
function findMatch(q, callsign, hex) {
  q = normQuery(q); var c = normQuery(callsign), h = normQuery(hex);
  if (!q) return 0;
  if ((c && q === c) || (h && q === h)) return 2;
  return c && c.indexOf(q) === 0 ? 1 : 0;
}
function squawkEmergency(sq) {
  if (sq === '7500') return 'HIJACK';
  if (sq === '7600') return 'RADIO FAILURE';
  if (sq === '7700') return 'EMERGENCY';
  return null;
}
function altPasses(a) {
  if (!S.alt || a.emergency) return true;
  if (a.hex === followHex) return true;
  var known = a.altKnown, alt = a.alt;
  if (a.ground) { known = true; alt = 0; }
  if (!known) return false;
  if (S.alt === 1) return alt < 5000;
  if (S.alt === 2) return alt < 10000;
  if (S.alt === 3) return alt >= 10000 && alt <= 30000;
  return alt > 30000;
}

function positionStale(a, now) {
  return !a || a.missing || !Number.isFinite(a.seenAt) || now - a.seenAt > 60000;
}
function aircraftPrivacyRestricted(row) {
  if (!row || typeof row.hex !== 'string' || !/^[a-f0-9]{6}$/i.test(row.hex)) return true;
  var kind = typeof row.type === 'string' ? row.type.trim() : '';
  var label = typeof row.flight === 'string' ? row.flight.trim() : '';
  return !!(row.dbFlags & 13) ||
    /(?:^|[_ -])(?:other|trackfile|temporary|masked|non[-_]?icao|icao[_ -]nt)(?:$|[_ -])/i.test(kind) ||
    /^(?:BLOCKED|MASKED|REDACTED|PRIVATE|LADD|PIA)(?:\b|[_-])/i.test(label);
}
function ingest(list, prov, now, sourceLagMs, coverage) {
  lastSourceLagMs = sourceLagMs || 0;
  var seen = {}, restricted = new Set();
  provider = prov;
  list.forEach(function (row) {
    if (!row || typeof row.hex !== 'string' || !/^~?[0-9a-f]{6}$/i.test(row.hex) ||
        !aircraftPrivacyRestricted(row)) return;
    var id = row.hex.toLowerCase(), prior = aircraft[id];
    restricted.add(id);
    if (prior) {
      prior.detailRestricted = true;
      prior.reg = prior.type = prior.detailModel = '';
    }
  });
  for (var i = 0; i < list.length; i++) {
    var r = list[i];
    if (!r || !Number.isFinite(r.lat) || !Number.isFinite(r.lon) || Math.abs(r.lat) > 90 || Math.abs(r.lon) > 180 || !r.hex) continue;
    var hex = String(r.hex).toLowerCase();
    seen[hex] = true;
    var a = aircraft[hex];
    var posAge = Number.isFinite(r.seen_pos) && r.seen_pos >= 0 ? r.seen_pos + lastSourceLagMs / 1000 : null;
    var posAt = posAge === null ? null : now - posAge * 1000;
    /* A retained Follow target may only move on a current, non-regressing fix. */
    if (hex === followHex && a && (posAt === null || posAge > 60 ||
        (a.seenAt !== null && (posAt < a.seenAt || (a.missing && posAt === a.seenAt))))) {
      a.missing = true;
      continue;
    }
    if (!a) {
      a = aircraft[hex] = { hex: hex, dLat: r.lat, dLon: r.lon, trail: [], first: now };
    }
    var changed = a.lat !== r.lat || a.lon !== r.lon;
    a.callsign = String(r.flight || '').trim();
    a.detailPublic = Number.isInteger(r.dbFlags) && r.dbFlags >= 0 && r.dbFlags < 256;
    a.detailRestricted = restricted.has(hex) || aircraftPrivacyRestricted(r);
    a.reg = a.detailRestricted ? '' : detailLabel(r.r, 16);
    a.type = a.detailRestricted ? '' : detailLabel(r.t, 8).toUpperCase();
    a.detailModel = a.detailRestricted ? '' : detailLabel(r.desc, 90);
    a.ground = r.alt_baro === 'ground';
    a.altKnown = typeof r.alt_baro === 'number';
    a.alt = a.altKnown ? r.alt_baro : 0;
    a.gs = typeof r.gs === 'number' ? r.gs : -1;
    var tr = typeof r.track === 'number' ? r.track : (typeof r.true_heading === 'number' ? r.true_heading : (typeof r.mag_heading === 'number' ? r.mag_heading : null));
    a.track = tr;
    a.squawk = r.squawk || '';
    a.category = r.category || '';
    a.mil = !!(r.dbFlags & 1);
    a.emergFlag = !!(r.emergency && r.emergency !== 'none');
    a.emergency = !!squawkEmergency(a.squawk) || a.emergFlag;
    a.lat = r.lat; a.lon = r.lon;
    a.seenPos = posAge;
    a.seenAt = posAt;
    a.missing = false;
    a.lastSeen = now;
    if (changed || !a.trail.length) {
      var last = a.trail[a.trail.length - 1];
      if (!last || Math.abs(last.lat - r.lat) + Math.abs(last.lon - r.lon) > 0.0003) {
        a.trail.push({ lat: r.lat, lon: r.lon, alt: a.ground ? 0 : a.alt });
        if (a.trail.length > 24) a.trail.shift();
      }
    }
    if (hex === followHex) {
      var lt = followTrail[followTrail.length - 1];
      if (!lt || Math.abs(lt.lat - r.lat) + Math.abs(lt.lon - r.lon) > 0.0003) {
        followTrail.push({ lat: r.lat, lon: r.lon, alt: a.ground ? 0 : a.alt });
        if (followTrail.length > TRAIL_POINTS) followTrail.shift();
      }
    }
  }
  for (var h in aircraft) {
    if (seen[h]) continue;
    aircraft[h].missing = true;
    /* Retain only the requested target indefinitely, not every missing aircraft. */
    if (h !== followHex && now - aircraft[h].lastSeen > 60000) delete aircraft[h];
  }
  order = Object.keys(aircraft);
  lastUpdate = now;
  if (coverage) lastAircraftCoverage = coverage;
  scanAlerts(now / 1000);
  /* A different callsign, privacy flag, provider, or expired observation
     invalidates the card's standing data without triggering another fetch. */
  if (detailLookup) {
    var current = aircraft[selected], currentCall = detailPublicCall(current);
    if (!currentCall || detailLookup !== selected + ':' + currentCall) {
      detailCancel(); detailLookup = '';
      if (current) renderDetail();
    }
  }
}

/* Demo simulation: deterministic traffic around home, moving continuously. */
var demoSeed = null, crowdN = 0;
function demoTraffic(now) {
  if (!demoSeed) {
    demoSeed = [];
    var cs = [['SWA1423', 'B738', 'A3'], ['AAL2207', 'A321', 'A3'], ['UAL88', 'B739', 'A3'], ['N172SP', 'C172', 'A1'],
              ['DRONE7', 'QUAD', 'B6'], ['LIFE2', 'EC35', 'A7'], ['GLIDE', 'AS21', 'B1'], ['VIPER1', 'F16', 'A6'],
              ['FDX55', 'B77L', 'A5'], ['TWR', 'GVEH', 'C1'], ['DAL512', 'B752', 'A3'], ['N8642E', 'SR22', 'A1']];
    for (var i = 0; i < cs.length; i++) {
      demoSeed.push({ hex: 'd' + (0xa0000 + i * 7919).toString(16), flight: cs[i][0], t: cs[i][1], category: cs[i][2],
        brg: (i * 67 + 15) % 360, dist: S.range / 10 * (0.2 + 0.72 * ((i * 5) % 12) / 11), spd: 0, hdg: (i * 113 + 40) % 360,
        gs: cs[i][2] === 'C1' ? 12 : cs[i][2] === 'A1' || cs[i][2] === 'B1' ? 95 : cs[i][2] === 'A6' ? 420 : 260,
        alt: cs[i][2] === 'C1' ? 'ground' : 1800 + (i * 5300) % 36000, turn: (i % 3 - 1) * 0.25, sq: '1200', r: 'N' + (100 + i) + 'FW' });
    }
    demoSeed[3].sq = '7700';
    for (var k = 0; k < crowdN; k++) {
      demoSeed.push({ hex: ('c' + (0xb0000 + k * 97).toString(16)).slice(0, 6), flight: 'N' + (1000 + k), t: 'C172', category: 'A1',
        brg: (k * 13) % 360, dist: (k % 12) * 0.22, spd: 0, hdg: (k * 29) % 360, gs: 110,
        alt: 4000 + (k % 18) * 900, turn: 0, sq: '1200', r: 'N' + (1000 + k) });
    }
    demoSeed.t0 = now;
  }
  var dt = (now - demoSeed.t0) / 1000;
  var out = [];
  for (var j = 0; j < demoSeed.length; j++) {
    var d = demoSeed[j];
    var p = destPoint(home().lat, home().lon, d.brg, d.dist);
    var hdg = d.hdg + d.turn * dt;
    /* integrate along heading in small steps for a curved path */
    var steps = 20, stepNm = d.gs * dt / 3600 / steps;
    for (var s = 0; s < steps; s++) { p = destPoint(p.lat, p.lon, hdg - d.turn * dt * (steps - s) / steps, stepNm); }
    var away = haversineNm(home().lat, home().lon, p.lat, p.lon);
    if (away > S.range / 10 * 1.05) { d.brg = (hdg + 180) % 360; d.hdg = (hdg + 180) % 360; d.dist = away * 0.98; d.turn = -d.turn; demoSeed.t0 = now; p = destPoint(home().lat, home().lon, d.brg, d.dist); hdg = d.hdg; }
    out.push({ hex: d.hex, flight: d.flight, t: d.t, r: d.r, category: d.category, lat: p.lat, lon: p.lon, alt_baro: d.alt,
      gs: d.gs, track: (hdg + 360) % 360, squawk: d.sq, seen_pos: 0.4, emergency: 'none' });
  }
  return out;
}

// Keep one network operation per exact query already underway. Reattaching to it
// transfers display eligibility, not data between different viewport queries.
function requestAircraft(path) {
  var existing = pendingAircraft.get(path);
  if (existing) return existing;
  var promise = apiJson(path).catch(function (error) {
    if (error && error.status === 429) noteAdsbQuota(error.retryAfter, Date.now());
    throw error;
  }).finally(function () { pendingAircraft.delete(path); });
  pendingAircraft.set(path, promise);
  return promise;
}
function noteAdsbQuota(raw, now) {
  var value = String(raw || '').trim(), wait = 60000;
  if (/^\d{1,9}$/.test(value)) wait = Number(value) * 1000;
  else if (/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) {
    var date = Date.parse(value);
    if (Number.isFinite(date)) wait = date - now;
  }
  adsbRetryUntil = Math.max(adsbRetryUntil, now + Math.max(wait, POLL_MS));
}
function releasePendingMapWeather() {
  if (!panWeatherPending) return;
  panWeatherPending = false;
  if (S.layers & 15) fetchWxGrid();
  if (S.layers & 16) fetchMetars();
}
function providerLagMs(stamp, received) {
  if (typeof stamp !== 'number' || !Number.isFinite(stamp)) return 0;
  var stampMs = stamp >= 1e12 ? stamp : stamp >= 1e9 ? stamp * 1000 : 0;
  return stampMs ? Math.max(0, received - stampMs) : 0;
}
function poll(ticket) {
  if (ticket === undefined) ticket = ++pollGeneration;
  if (ticket !== pollGeneration || mapGestureInProgress()) return;
  var now = Date.now();
  if (demo()) {
    releasePendingMapWeather();
    ingest(demoTraffic(now), 'Demo simulation', now);
    feedOk = true;
    schedule(1000);
    return;
  }
  if (now < adsbRetryUntil) {
    releasePendingMapWeather();
    schedule(adsbRetryUntil - now);
    return;
  }
  var c = followHex ? (aircraft[followHex] || view) : (freeMap ? view : home());
  var lat = c.lat.toFixed(4), lon = c.lon.toFixed(4);
  var dist = clamp(Math.ceil(followHex ? S.range / 10 * 1.6 : viewportRadiusNm(+lat, +lon)), 1, 250);
  /* Broaden the next stale-target query, not the display zoom or request rate. */
  if (followHex && positionStale(aircraft[followHex], now)) dist = Math.max(dist, 10);
  var pending = viewportAircraftRequest = { ticket: ticket, lat: +lat, lon: +lon, radius: dist };
  var response = requestAircraft('/api/adsb?lat=' + lat + '&lon=' + lon + '&dist=' + dist);
  // Dispatch ADS-B before optional weather, without serializing either response.
  releasePendingMapWeather();
  response.then(function (d) {
    if (viewportAircraftRequest === pending) viewportAircraftRequest = null;
    if (ticket !== pollGeneration) return;
    if (!d || !Array.isArray(d.ac)) throw new Error('bad feed');
    feedOk = true; feedFails = 0;
    var received = Date.now();
    ingest(d.ac, 'adsb.lol', received, providerLagMs(d.now, received),
      { lat: +lat, lon: +lon, radius: dist, receivedAt: received });
    recordLiveReplay(d, received);
    schedule(POLL_MS);
  }).catch(function () {
    if (viewportAircraftRequest === pending) viewportAircraftRequest = null;
    if (ticket !== pollGeneration) return;
    feedOk = false; feedFails++;
    if (followHex && aircraft[followHex]) aircraft[followHex].missing = true;
    updateChrome();
    schedule(feedFails <= 1 ? 4000 : feedFails === 2 ? 8000 : 15000);
  });
}
function schedule(ms) {
  var ticket = ++pollGeneration;
  clearTimeout(pollTimer);
  if (!demo() && !panWeatherPending) ms = Math.max(ms, adsbRetryUntil - Date.now());
  // Browsers clamp oversized timer values to a short delay. Keep long provider
  // holds intact by waking at a bounded interval and rechecking in poll().
  pollTimer = setTimeout(function () { poll(ticket); }, Math.min(ms, 86400000));
}

/* ---------------------------------------------------------------- alerts (flight_alert_scan parity) */
function scanAlerts(now) {
  var emg = null, fresh = false;
  for (var i = 0; i < order.length; i++) {
    var a = aircraft[order[i]];
    if (!a || a.hex.length !== 6) continue;
    var eligible = !positionStale(a, now * 1000);
    var code = squawkEmergency(a.squawk);
    if ((S.alerts & 2) && eligible && (code || a.emergFlag) && !emg) {
      emg = (code || 'EMERGENCY') + '  ' + (a.callsign || a.hex) + '  SQUAWK ' + (a.squawk || '----');
    }
    if (!alertState.seen[a.hex] && eligible) {
      alertState.seen[a.hex] = true;
      if (alertState.primed) {
        alertState.text = 'NEW AIRCRAFT  ' + (a.callsign || a.hex).slice(0, 16);
        alertState.until = now + 10; alertState.hex = a.hex;
      }
    }
    if (eligible && a.hex === alertState.hex) fresh = true;
  }
  alertState.primed = true;
  if (emg) { banner = { text: emg, emergency: true }; return; }
  if (!fresh) alertState.until = 0;
  if ((S.alerts & 1) && alertState.text && now < alertState.until) { banner = { text: alertState.text, emergency: false }; return; }
  banner = null;
}

/* ---------------------------------------------------------------- motion: glide between updates */
function glide(dt) {
  var k = 1 - Math.exp(-dt / 0.9);
  for (var i = 0; i < order.length; i++) {
    var a = aircraft[order[i]];
    if (!a) continue;
    if (a.hex === followHex && positionStale(a, Date.now())) {
      /* Do not continue projecting a missing target as live traffic. */
      a.dLat = a.lat; a.dLon = a.lon;
      continue;
    }
    var age = a.seenAt === null ? 0 : Math.max(0, Math.min(30, (Date.now() - a.seenAt) / 1000)) + 1.0; /* feed latency compensation */
    var t = { lat: a.lat, lon: a.lon };
    if (a.gs > 1 && a.track !== null && !a.ground) t = destPoint(a.lat, a.lon, a.track, a.gs * age / 3600);
    /* limit extrapolation jumps */
    a.dLat += (t.lat - a.dLat) * k;
    var dl = t.lon - a.dLon; if (dl > 180) dl -= 360; if (dl < -180) dl += 360;
    a.dLon += dl * k;
  }
}

/* Follow camera: ease from the centre at follow start to the gliding aircraft, then lock. */
function updateCamera(dt, now) {
  var f = followHex && aircraft[followHex] ? aircraft[followHex] : null;
  if (f) {
    if (positionStale(f, now)) {
      view.lat = f.lat; view.lon = f.lon; followLocked = true;
    } else if (!followLocked) {
      var p = clamp((now - acquireStart) / 1500, 0, 1);
      var e = p * p * (3 - 2 * p);
      view.lat = acquireFrom.lat + (f.dLat - acquireFrom.lat) * e;
      view.lon = acquireFrom.lon + (f.dLon - acquireFrom.lon) * e;
      if (p >= 1) followLocked = true;
    } else { view.lat = f.dLat; view.lon = f.dLon; }
  } else if (!followHex && !freeMap) {
    var kk = 1 - Math.exp(-dt / 0.6);
    view.lat += (home().lat - view.lat) * kk;
    var d = home().lon - view.lon; view.lon += d * kk;
    if (Math.abs(home().lat - view.lat) < 1e-7) { view.lat = home().lat; view.lon = home().lon; }
  }
}

/* ---------------------------------------------------------------- weather layers data */
function viewKey() { return view.lat.toFixed(1) + ',' + view.lon.toFixed(1) + ',' + S.range; }
function fetchWxGrid() {
  if (panWeatherPending || mapGestureInProgress()) return;
  var key = viewKey(), generation = panWeatherGeneration;
  if (key === wxGridKey && Date.now() - wxGridAt < 600000) return;
  wxGridKey = key; wxGridAt = Date.now();
  var cols = 7, rows = 5, lats = [], lons = [], pts = [];
  var halfNm = S.range / 10 * Math.max(W, H) / Math.min(W, H) * 0.75;
  for (var r = 0; r < rows; r++) for (var c = 0; c < cols; c++) {
    var fx = cols > 1 ? c / (cols - 1) * 2 - 1 : 0, fy = rows > 1 ? 1 - r / (rows - 1) * 2 : 0;
    var lat = view.lat + fy * halfNm / 60;
    var lon = view.lon + fx * halfNm / (60 * Math.max(0.1, Math.cos(view.lat * D2R)));
    lats.push(lat.toFixed(3)); lons.push(lon.toFixed(3)); pts.push({ lat: lat, lon: lon });
  }
  var q = demo() ? null : '/api/weather?latitude=' + lats.join(',') + '&longitude=' + lons.join(',') +
    '&current=temperature_2m,wind_speed_10m,wind_direction_10m,cloud_cover,precipitation&temperature_unit=fahrenheit&wind_speed_unit=kn';
  var done = function (arr) {
    if (generation !== panWeatherGeneration || key !== wxGridKey) return;
    wxGrid = pts.map(function (p, i) {
      var cur = arr && arr[i] && arr[i].current ? arr[i].current : {};
      return { lat: p.lat, lon: p.lon, temp: cur.temperature_2m, wind: cur.wind_speed_10m, dir: cur.wind_direction_10m,
               cloud: cur.cloud_cover, precip: cur.precipitation };
    });
    wxGridFailed = false;
  };
  if (demo()) {
    done(pts.map(function (p, i) { return { current: { temperature_2m: 68 + (i % 5) * 2, wind_speed_10m: 6 + (i % 4) * 3,
      wind_direction_10m: (220 + i * 7) % 360, cloud_cover: (i * 13) % 90, precipitation: i % 9 === 0 ? 1.2 : 0 } }; }));
    return;
  }
  apiJson(q).then(function (d) { done(Array.isArray(d) ? d : [d]); }).catch(function () { if (generation === panWeatherGeneration && key === wxGridKey) wxGridFailed = true; });
}
function fetchMetars() {
  if (panWeatherPending || mapGestureInProgress()) return;
  var key = viewKey(), generation = panWeatherGeneration;
  if (key === metarKey && Date.now() - metarAt < 300000) return;
  metarKey = key; metarAt = Date.now();
  var halfNm = S.range / 10 * 1.8;
  var dLat = halfNm / 60, dLon = halfNm / (60 * Math.max(0.1, Math.cos(view.lat * D2R)));
  if (demo()) {
    metars = [
      { icaoId: 'KTUS', lat: 32.1161, lon: -110.9410, fltCat: 'VFR' }, { icaoId: 'KRYN', lat: 32.1422, lon: -111.1746, fltCat: 'VFR' },
      { icaoId: 'KDMA', lat: 32.1665, lon: -110.8831, fltCat: 'MVFR' }, { icaoId: 'KAVQ', lat: 32.4096, lon: -111.2184, fltCat: 'VFR' }];
    return;
  }
  apiJson('/api/metar?bbox=' + (view.lat - dLat).toFixed(3) + ',' + (view.lon - dLon).toFixed(3) + ',' + (view.lat + dLat).toFixed(3) + ',' + (view.lon + dLon).toFixed(3))
    .then(function (d) { if (generation !== panWeatherGeneration || key !== metarKey) return; metars = Array.isArray(d) ? d : []; metarFailed = false; })
    .catch(function () { if (generation === panWeatherGeneration && key === metarKey) metarFailed = true; });
}
function fetchRain() {
  if (Date.now() - rainFetched < 300000 && rainInfo) return;
  rainFetched = Date.now();
  apiJson('/api/rainviewer').then(function (d) {
    var past = d && d.radar && d.radar.past;
    if (past && past.length) rainInfo = { host: d.host || 'https://tilecache.rainviewer.com', frame: past[past.length - 1], failed: false };
  }).catch(function () { if (rainInfo) rainInfo.failed = true; else rainInfo = { failed: true }; });
}

/* ---------------------------------------------------------------- rendering */
function drawMapGrid() {
  /* A scale-true grid also distinguishes uncovered photo from imagery. */
  ctx.strokeStyle = S.theme ? 'rgba(217,195,165,0.10)' : 'rgba(159,199,214,0.10)';
  ctx.lineWidth = 1;
  /* Scale-true grid: spacing follows the NM scale and is anchored on the view centre. */
  var step = pxPerNm() * (S.range / 10) / 5;
  while (step < 28) step *= 2;
  ctx.beginPath();
  for (var x = W / 2 % step; x < W; x += step) { ctx.moveTo(Math.round(x) + 0.5, 0); ctx.lineTo(Math.round(x) + 0.5, H); }
  for (var x2 = W / 2 % step - step; x2 > 0; x2 -= step) { ctx.moveTo(Math.round(x2) + 0.5, 0); ctx.lineTo(Math.round(x2) + 0.5, H); }
  for (var y = H / 2 % step; y < H; y += step) { ctx.moveTo(0, Math.round(y) + 0.5); ctx.lineTo(W, Math.round(y) + 0.5); }
  for (var y2 = H / 2 % step - step; y2 > 0; y2 -= step) { ctx.moveTo(0, Math.round(y2) + 0.5); ctx.lineTo(W, Math.round(y2) + 0.5); }
  ctx.stroke();
}

function drawBasemap() {
  var cool = S.theme ? '#241b14' : '#0b1e24';
  ctx.fillStyle = cool;
  ctx.fillRect(0, 0, W, H);
  drawMapGrid();
  if (!S.photo) { photoViewport = null; return; }
  var L = lighting();
  photoViewport = drawPhotoLayer();
  var darkness = 1 - L.day; /* 0 .. 0.93 */
  if (darkness > 0.02) {
    /* night composite: darkened, blue-tinted photo + warm VIIRS city-light glow */
    ctx.fillStyle = 'rgba(2, 8, 30, ' + (darkness * 0.86).toFixed(3) + ')';
    ctx.fillRect(0, 0, W, H);
    if (L.lights > 0.02) {
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      drawTileLayer('lights', function (z, x, y) { return API + '/tiles/lights/' + z + '/' + y + '/' + x + '.png'; }, 1, 8, L.lights * 0.55, 'sepia(0.6) saturate(2)');
      ctx.restore();
    }
  }
}

function drawSectional() {
  if (!(S.layers & 32)) return;
  ctx.save();
  drawTileLayer('sec', function (z, x, y) { return API + '/tiles/sectional/' + z + '/' + y + '/' + x; }, 8, 12, S.photo ? 0.72 : 0.85, null);
  ctx.restore();
}

function drawRain() {
  if (!S.rain) return;
  if (demo()) {
    /* simulated precipitation cell */
    var p = project(home().lat + 0.25, home().lon - 0.35);
    var r = pxPerNm() * 9;
    var g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, r);
    g.addColorStop(0, 'rgba(220,40,40,0.9)'); g.addColorStop(0.35, 'rgba(250,200,40,0.8)'); g.addColorStop(0.7, 'rgba(40,180,80,0.7)'); g.addColorStop(1, 'rgba(40,120,220,0)');
    ctx.save(); ctx.globalAlpha = S.rain === 1 ? 0.45 : 0.75; ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(p.x, p.y, r, 0, 2 * Math.PI); ctx.fill(); ctx.restore();
    return;
  }
  if (!rainInfo || !rainInfo.frame) return;
  var path = rainInfo.frame.path;
  drawTileLayer('rain', function (z, x, y) { return API + '/tiles/rain' + path + '/256/' + Math.min(z, 7) + '/' + x + '/' + y + '/2/1_1.png'; }, 1, 7, S.rain === 1 ? 0.45 : 0.75, null);
}

var radarAnchor = null;
function drawRings(anchor, projection) {
  var center = anchor || radarAnchor || home(), mapPoint = projection || project;
  var c = mapPoint(center.lat, center.lon);
  var ppn = pxPerNm(), R = S.range / 10;
  var col = ringColor();
  ctx.save();
  ctx.strokeStyle = col; ctx.lineWidth = 1.6;
  for (var i = 1; i <= 3; i++) {
    var rr = R * i / 3;
    ctx.beginPath();
    for (var a = 0; a <= 72; a++) {
      var p = destPoint(center.lat, center.lon, a * 5, rr);
      var s = mapPoint(p.lat, p.lon);
      if (a === 0) ctx.moveTo(s.x, s.y); else ctx.lineTo(s.x, s.y);
    }
    ctx.globalAlpha = i === 3 ? 1 : 0.85;
    ctx.stroke();
  }
  /* compass */
  ctx.globalAlpha = 0.9;
  ctx.beginPath();
  var n0 = mapPoint(center.lat, center.lon);
  for (var b = 0; b < 360; b += 90) {
    var e1 = destPoint(center.lat, center.lon, b, R * 0.06);
    var s1 = mapPoint(e1.lat, e1.lon);
    ctx.moveTo(n0.x, n0.y); ctx.lineTo(s1.x, s1.y);
  }
  ctx.stroke();
  ctx.fillStyle = col;
  ctx.font = '600 13px -apple-system, Helvetica, Arial, sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  var dirs = [['N', 0], ['E', 90], ['S', 180], ['W', 270]];
  for (var d = 0; d < 4; d++) {
    var q = destPoint(center.lat, center.lon, dirs[d][1], R * 1.03);
    var sq = mapPoint(q.lat, q.lon);
    ctx.fillText(dirs[d][0], sq.x, sq.y);
  }
  /* ring labels along the NE diagonal-ish top, like the 7B: at the top of each ring */
  for (var k = 1; k <= 3; k++) {
    var lab = fmtRange(S.range * k / 3);
    var lp = destPoint(center.lat, center.lon, 28, R * k / 3);
    var sl = mapPoint(lp.lat, lp.lon);
    ctx.fillText(lab, sl.x, sl.y);
  }
  /* home marker */
  ctx.fillStyle = col;
  ctx.fillRect(c.x - 7, c.y - 5, 14, 10);
  ctx.fillStyle = '#000';
  ctx.fillRect(c.x - 4, c.y - 2, 8, 4);
  ctx.restore();
  void ppn;
}

function drawSweep(now) {
  var center = radarAnchor || home();
  var c = project(center.lat, center.lon);
  var R = S.range / 10;
  var ang = (now % 6000) / 6000 * 360;
  ctx.save();
  var col = ringColor();
  for (var i = 15; i >= 0; i--) {
    var a0 = ang - i * 2.2, a1 = a0 + 2.3;
    ctx.beginPath(); ctx.moveTo(c.x, c.y);
    for (var s = 0; s <= 4; s++) {
      var p = destPoint(center.lat, center.lon, a0 + (a1 - a0) * s / 4, R);
      var sp = project(p.lat, p.lon); ctx.lineTo(sp.x, sp.y);
    }
    ctx.closePath();
    ctx.globalAlpha = 0.10 * (1 - i / 16);
    ctx.fillStyle = col; ctx.fill();
  }
  ctx.restore();
}

function altTrailColor(alt) {
  if (alt < 5000) return '#7CFC8A';
  if (alt < 10000) return '#4fd8ff';
  if (alt < 30000) return '#ffd166';
  return '#ff8fa3';
}

function drawTrails() {
  ctx.save();
  ctx.lineWidth = 2; ctx.lineCap = 'round';
  if (followHex && aircraft[followHex]) {
    var f = aircraft[followHex];
    ctx.strokeStyle = '#22d3ee'; ctx.lineWidth = 3;
    ctx.beginPath();
    for (var i = 0; i < followTrail.length; i++) {
      var p = project(followTrail[i].lat, followTrail[i].lon);
      if (i === 0) ctx.moveTo(p.x, p.y); else ctx.lineTo(p.x, p.y);
    }
    var fp = project(f.dLat, f.dLon); /* join trimmed trail end to drawn position */
    if (followTrail.length) ctx.lineTo(fp.x, fp.y);
    ctx.stroke();
  } else if (selected && aircraft[selected]) {
    var a = aircraft[selected];
    for (var j = 1; j < a.trail.length; j++) {
      var p0 = project(a.trail[j - 1].lat, a.trail[j - 1].lon), p1 = project(a.trail[j].lat, a.trail[j].lon);
      ctx.strokeStyle = altTrailColor(a.trail[j].alt);
      ctx.globalAlpha = 0.35 + 0.65 * j / a.trail.length;
      ctx.beginPath(); ctx.moveTo(p0.x, p0.y); ctx.lineTo(p1.x, p1.y); ctx.stroke();
    }
    if (a.trail.length) {
      var pe = project(a.trail[a.trail.length - 1].lat, a.trail[a.trail.length - 1].lon), pd = project(a.dLat, a.dLon);
      ctx.strokeStyle = altTrailColor(a.trail[a.trail.length - 1].alt);
      ctx.beginPath(); ctx.moveTo(pe.x, pe.y); ctx.lineTo(pd.x, pd.y); ctx.stroke();
    }
  }
  ctx.restore();
}

function roundRect(c, x, y, w, h, r) {
  c.beginPath(); c.moveTo(x + r, y); c.lineTo(x + w - r, y); c.quadraticCurveTo(x + w, y, x + w, y + r);
  c.lineTo(x + w, y + h - r); c.quadraticCurveTo(x + w, y + h, x + w - r, y + h); c.lineTo(x + r, y + h);
  c.quadraticCurveTo(x, y + h, x, y + h - r); c.lineTo(x, y + r); c.quadraticCurveTo(x, y, x + r, y); c.closePath();
}

var hitBoxes = [];
function labelRank(a, x, y) {
  var rank = 0;
  if (a.hex === selected) rank += 400000;
  if (a.hex === followHex) rank += 300000;
  if (a.emergency) rank += 200000;
  if (alertState.hex === a.hex && Date.now() / 1000 < alertState.until) rank += 100000;
  var dx = x - W / 2, dy = y - H / 2;
  rank += Math.max(0, 8000 - Math.sqrt(dx * dx + dy * dy));
  return rank;
}
function labelsOverlap(box, placed) {
  for (var i = 0; i < placed.length; i++) {
    var p = placed[i];
    if (box.x < p.x + p.w && box.x + box.w > p.x && box.y < p.y + p.h && box.y + box.h > p.y) return true;
  }
  return false;
}
function drawAircraft() {
  hitBoxes = [];
  var span = clamp(Math.min(W, H) / 26, 20, 30);
  ctx.font = '600 12px -apple-system, Helvetica, Arial, sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  var items = [];
  for (var i = 0; i < order.length; i++) {
    var a = aircraft[order[i]];
    if (!a || !altPasses(a)) continue;
    var p = project(a.dLat, a.dLon);
    if (p.x < -40 || p.y < -40 || p.x > W + 40 || p.y > H + 40) continue;
    var followed = a.hex === followHex;
    var drawSpan = followed ? span * 1.15 : span;
    var col = followed ? '#ff2ed1' : (a.emergency ? '#ff3b30' : ringColor());
    if (!followed) drawSymbol(ctx, symbolFor(a.category), p.x, p.y, drawSpan, a.track, col, a.hex === selected);
    var cap = (a.callsign || a.hex.toUpperCase()) + (a.track === null ? ' ?' : '') + (followed && positionStale(a, Date.now()) ? ' · STALE' : '');
    items.push({ a: a, p: p, cap: cap, tw: ctx.measureText(cap).width + 8, ly: p.y + drawSpan / 2 + 11, rank: labelRank(a, p.x, p.y), span: drawSpan, followed: followed });
    hitBoxes.push({ hex: a.hex, x: p.x, y: p.y, r: Math.max(22, drawSpan) });
  }
  for (var f = 0; f < items.length; f++) {
    if (!items[f].followed) continue;
    var fp = items[f];
    var pulse = positionStale(fp.a, Date.now()) ? 0.25 : 0.35 + 0.45 * (0.5 + 0.5 * Math.sin(Date.now() / 260));
    ctx.beginPath(); ctx.arc(fp.p.x, fp.p.y, fp.span * 0.95, 0, 2 * Math.PI);
    ctx.strokeStyle = 'rgba(255,46,209,' + pulse.toFixed(3) + ')'; ctx.lineWidth = 3; ctx.stroke();
    drawSymbol(ctx, symbolFor(fp.a.category), fp.p.x, fp.p.y, fp.span, fp.a.track, '#ff2ed1', true, true);
  }
  items.sort(function (u, v) { return v.rank - u.rank; });
  var placed = [];
  for (var n = 0; n < items.length; n++) {
    var it = items[n];
    var box = { x: it.p.x - it.tw / 2 - 2, y: it.ly - 10, w: it.tw + 4, h: 20 };
    var must = it.a.hex === selected || it.a.hex === followHex || it.a.emergency;
    if (!must && labelsOverlap(box, placed)) continue;
    if (it.followed) continue;
    placed.push(box);
    roundRect(ctx, it.p.x - it.tw / 2, it.ly - 8, it.tw, 16, 3);
    ctx.fillStyle = 'rgba(4, 14, 24, 0.78)'; ctx.fill();
    ctx.fillStyle = it.a.emergency ? '#ff6b61' : '#e8f7ff';
    ctx.fillText(it.cap, it.p.x, it.ly);
  }
  for (var m = 0; m < items.length; m++) {
    if (!items[m].followed) continue;
    var fl = items[m];
    roundRect(ctx, fl.p.x - fl.tw / 2, fl.ly - 8, fl.tw, 16, 3);
    ctx.fillStyle = 'rgba(26, 0, 24, 0.92)'; ctx.fill();
    ctx.strokeStyle = '#ff2ed1'; ctx.lineWidth = 2; ctx.stroke();
    ctx.fillStyle = '#ff2ed1';
    ctx.fillText(fl.cap, fl.p.x, fl.ly);
  }
}

function drawWx() {
  var on = S.layers;
  if (!(on & 31)) return;
  ctx.save();
  ctx.font = '600 12px -apple-system, Helvetica, Arial, sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  if (wxGrid && (on & 15)) {
    for (var i = 0; i < wxGrid.length; i++) {
      var c = wxGrid[i], p = project(c.lat, c.lon);
      if (p.x < -40 || p.y < -40 || p.x > W + 40 || p.y > H + 40) continue;
      if ((on & 2) && typeof c.cloud === 'number' && c.cloud >= 10) {
        ctx.beginPath(); ctx.arc(p.x, p.y, 16 + c.cloud * 0.14, 0, 2 * Math.PI);
        ctx.fillStyle = 'rgba(223,232,238,' + ((40 + c.cloud * 1.1) / 255).toFixed(3) + ')'; ctx.fill();
      }
      if ((on & 4) && typeof c.precip === 'number' && c.precip >= 0.05) {
        var mm = Math.min(10, c.precip);
        ctx.beginPath(); ctx.arc(p.x, p.y, 5 + mm * 1.2, 0, 2 * Math.PI);
        ctx.fillStyle = mm > 2.5 ? 'rgba(59,130,246,0.75)' : 'rgba(56,189,248,0.75)'; ctx.fill();
      }
      if ((on & 1) && typeof c.wind === 'number' && typeof c.dir === 'number') {
        var th = (c.dir + 180) * D2R, ux = Math.sin(th), uy = -Math.cos(th);
        var len = 22 + Math.min(40, c.wind) * 0.4;
        var x0 = p.x - ux * len / 2, y0 = p.y - uy * len / 2, x1 = p.x + ux * len / 2, y1 = p.y + uy * len / 2;
        ctx.strokeStyle = '#fff3b0'; ctx.lineWidth = 2; ctx.lineCap = 'round';
        ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1);
        var hx = -uy, hy = ux;
        ctx.moveTo(x1, y1); ctx.lineTo(x1 - ux * 8 + hx * 5, y1 - uy * 8 + hy * 5);
        ctx.moveTo(x1, y1); ctx.lineTo(x1 - ux * 8 - hx * 5, y1 - uy * 8 - hy * 5);
        ctx.stroke();
        if (c.wind < 1) { ctx.beginPath(); ctx.arc(p.x, p.y, 4, 0, 2 * Math.PI); ctx.fillStyle = '#fff3b0'; ctx.fill(); }
        ctx.fillStyle = '#fff3b0';
        ctx.fillText(String(Math.round(c.wind)), x0 - ux * 4 - uy * 11, y0 - uy * 4 + ux * 11);
      }
      if ((on & 8) && typeof c.temp === 'number') {
        ctx.fillStyle = c.temp <= 32 ? '#93c5fd' : c.temp >= 95 ? '#fca5a5' : '#ffffff';
        ctx.fillText(Math.round(c.temp) + '\u00b0', p.x, p.y + 22);
      }
    }
  }
  if ((on & 16) && metars) {
    for (var m = 0; m < metars.length; m++) {
      var s = metars[m];
      if (typeof s.lat !== 'number') continue;
      var q = project(s.lat, s.lon);
      if (q.x < -30 || q.y < -30 || q.x > W + 30 || q.y > H + 30) continue;
      var col = s.fltCat === 'VFR' ? '#22c55e' : s.fltCat === 'MVFR' ? '#3b82f6' : s.fltCat === 'IFR' ? '#ef4444' : s.fltCat === 'LIFR' ? '#d946ef' : '#9ca3af';
      ctx.beginPath(); ctx.arc(q.x, q.y, 9, 0, 2 * Math.PI); ctx.strokeStyle = col; ctx.lineWidth = 3; ctx.stroke();
      ctx.beginPath(); ctx.arc(q.x, q.y, 3, 0, 2 * Math.PI); ctx.fillStyle = col; ctx.fill();
      ctx.fillStyle = col; ctx.fillText(s.icaoId || '', q.x, q.y - 19);
    }
  }
  ctx.restore();
}

function frame(now) {
  var dt = Math.min(0.1, (now - lastFrame) / 1000 || 0.016);
  lastFrame = now;
  glide(dt);
  updateCamera(dt, Date.now());
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  if (replay) {
    if (Date.now() - lastTextTick >= 500 || Date.now() >= replay.expiryAt) {
      lastTextTick = Date.now();
      refreshReplay();
    }
    drawReplay();
    requestAnimationFrame(frame);
    return;
  }
  drawBasemap();
  drawSectional();
  drawRain();
  drawSweep(Date.now());
  drawRings();
  drawWx();
  drawTrails();
  drawAircraft();
  updateDynamicText();
  requestAnimationFrame(frame);
}

/* ---------------------------------------------------------------- chrome text */
var lastTextTick = 0;
function updateDynamicText() {
  var now = Date.now();
  if (now - lastTextTick < 500) return;
  lastTextTick = now;
  updateCoverageReadout();
  if (lastUpdate) {
    var age = Math.round((now - lastUpdate) / 1000);
    var feedStale = !demo() && (!feedOk || now - lastUpdate + lastSourceLagMs > 60000);
    $('btm-age').textContent = 'Updated ' + age + ' s ago' + (feedStale ? ' (stale)' : '');
  }
  var d = new Date();
  var tz = '';
  try { tz = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(d).filter(function (x) { return x.type === 'timeZoneName'; })[0].value; } catch (e) { tz = ''; }
  $('btm-clock').textContent = pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + (tz ? ' ' + tz : '');
  var b = $('banner');
  if (banner) { b.textContent = banner.text; b.classList.toggle('emergency', banner.emergency); show(b, true); }
  else show(b, false);
  document.body.classList.toggle('has-banner', !!banner);
  if (selected && aircraft[selected]) renderDetail();
  updateFollowChip();
  show($('demo-badge'), demo());
}

function visibleCount() {
  var n = 0;
  for (var i = 0; i < order.length; i++) { var a = aircraft[order[i]]; if (a && altPasses(a)) n++; }
  return n;
}
function updateFollowChip() {
  var chip = $('follow-chip'), target = aircraft[followHex];
  if (followHex) {
    chip.textContent = 'FOLLOWING  ' + ((target && target.callsign) || followHex.toUpperCase()) +
      (positionStale(target, Date.now()) ? ' · STALE' : '') + '  ×';
    chip.setAttribute('aria-label', 'Stop following' + (positionStale(target, Date.now()) ? ', position stale' : ''));
    show(chip, true);
  } else if (freeMap) {
    chip.textContent = 'FREE MAP · Home';
    chip.setAttribute('aria-label', 'Return to saved home map');
    show(chip, true);
  } else show(chip, false);
}
function updateRangeReadouts() {
  var r = fmtRange(S.range), text = r + ' NM ☰';
  if ($('btn-range').textContent !== text) $('btn-range').textContent = text;
  $('btn-range-cycle').textContent = r + ' NM radius';
  $('btm-range').textContent = 'RANGE ' + r + ' NM' + (S.alt ? '  |  ALT ' + ALT_LABELS[S.alt] : '');
}
function updateChrome() {
  updateRangeReadouts();
  $('btn-home').textContent = S.home ? 'Home' : 'Set home location';
  $('btn-mode').textContent = S.photo ? 'Map: Photo' : 'Map: Radar';
  $('btn-alert').classList.toggle('on', !!(S.alerts & 1));
  $('btn-emrg').classList.toggle('on', !!(S.alerts & 2));
  $('btn-wx').classList.toggle('on', !!S.rain);
  $('btn-rain').innerHTML = !S.rain ? 'Weather radar<br>Off' : S.rain === 1 ? 'Weather radar<br>On (45%)' : 'Weather radar<br>On (75%)';
  $('btn-controls').textContent = controlsOpen ? 'Done' : 'Controls';
  $('btn-demo').textContent = 'Demo simulation: ' + (S.demo ? 'On' : 'Off');
  var online = navigator.onLine !== false;
  $('btm-wifi').textContent = demo() ? 'Demo mode' : !online ? 'Offline' : !feedOk && feedFails ? 'Live feed retrying...' : (API ? 'Proxy ' + API.replace(/^https?:\/\//, '') : 'Online (same-origin proxy)');
  var homeLine = S.home ? (S.homeLabel || (S.home.lat.toFixed(4) + ', ' + S.home.lon.toFixed(4))) : 'No home location set';
  $('home-current').textContent = 'Current home: ' + homeLine;
  $('home-confirm').textContent = S.home ? ('Current home: ' + homeLine) : '';
  $('traffic').textContent = order.length ? visibleCount() + ' aircraft shown' : 'Traffic unavailable';
  var lbs = document.querySelectorAll('.layer');
  for (var i = 0; i < lbs.length; i++) lbs[i].classList.toggle('on', !!(S.layers & (1 << i)));
  updateFollowChip();
  var detOpen = !$('detail-panel').classList.contains('hidden'), wxOpen = !$('weather-panel').classList.contains('hidden');
  document.body.classList.toggle('controls-open', controlsOpen);
  document.body.classList.toggle('following', !!followHex);
  document.body.classList.toggle('sheet-open', detOpen || wxOpen);
  if (detOpen || wxOpen) {
    var sh = (detOpen ? $('detail-panel') : $('weather-panel')).offsetHeight;
    document.body.style.setProperty('--sheet-h', sh + 'px');
  }
  show($('setup'), !S.home);
  syncPanels();
  syncChoiceButtons();
}
function syncPanels() {
  var sel = !!(selected && aircraft[selected]);
  if (selected && !aircraft[selected]) { selected = ''; sel = false; }
  show($('detail-panel'), sel);
  show($('weather-panel'), controlsOpen && !sel);
  show($('layers-panel'), controlsOpen && !overlayOpen());
  show($('toolbar'), controlsOpen);
  show($('btn-rain'), controlsOpen);
}
function overlayOpen() {
  return !$('legend').classList.contains('hidden') || !$('find').classList.contains('hidden') || !$('settings').classList.contains('hidden');
}
function syncChoiceButtons() {
  var rb = document.querySelectorAll('[data-range]');
  for (var i = 0; i < rb.length; i++) rb[i].classList.toggle('on', +rb[i].getAttribute('data-range') === S.range);
  var ab = document.querySelectorAll('[data-alt]');
  for (var j = 0; j < ab.length; j++) ab[j].classList.toggle('on', +ab[j].getAttribute('data-alt') === S.alt);
  var mb = document.querySelectorAll('[data-mode]');
  for (var m = 0; m < mb.length; m++) mb[m].classList.toggle('on', (+mb[m].getAttribute('data-mode') === 1) === !!S.photo);
  var tb = document.querySelectorAll('[data-theme]');
  for (var t = 0; t < tb.length; t++) tb[t].classList.toggle('on', +tb[t].getAttribute('data-theme') === S.theme);
  var cb = document.querySelectorAll('[data-ring]');
  for (var c = 0; c < cb.length; c++) cb[c].classList.toggle('on', !S.ringRgb && +cb[c].getAttribute('data-ring') === S.ring);
}

/* Tap-only standing data. No location, aircraft hex or registration leaves the app. */
var detailLookup = null, detailRequest = null, detailRoutes = new Map();
var detailQueued = null, detailQueueTimer = null, detailNextStart = 0, detailCooldown = 0;
var DETAIL_MIN_GAP_MS = 1500, DETAIL_DEFAULT_COOLDOWN_MS = 60000, DETAIL_MAX_WAIT_MS = 86400000;
var DETAIL_ROUTE_HOST = 'https://vrs-standing-data.adsb.lol/routes/';
var DETAIL_CARRIERS = Object.freeze({"AAL": "American Airlines", "ACA": "Air Canada", "AFR": "Air France", "ASA": "Alaska Airlines", "ASH": "Mesa Airlines", "BAW": "British Airways", "DAL": "Delta Air Lines", "EDV": "Endeavor Air", "FDX": "FedEx Express", "FFT": "Frontier Airlines", "HAL": "Hawaiian Airlines", "IPA": "IPEC Aviation", "ITY": "ITA Airways", "JBU": "JetBlue Airways", "KLM": "KLM", "PDT": "Piedmont Airlines", "QTR": "Qatar Airways", "QXE": "Horizon Air", "RPA": "Republic Airways", "SKW": "SkyWest Airlines", "SWA": "Southwest Airlines", "UAE": "Emirates", "UAL": "United Airlines", "UPS": "United Parcel Service", "WJA": "WestJet", "WZZ": "Wizz Air"});
var DETAIL_MODELS = Object.freeze({"A21N": "Airbus A-321neo", "A321": "Airbus A-321", "A333": "Airbus A-330-300", "B744": "Boeing 747-400", "B753": "Boeing 757-300", "B763": "Boeing 767-300", "B764": "Boeing 767-400", "B773": "Boeing 777-300", "B779": "Boeing 777-9", "B78X": "Boeing 787-10 Dreamliner", "C25A": "Cessna 525A Citation CJ2", "C25B": "Cessna 525B Citation CJ3"});
function detailLabel(v, max) {
  return typeof v === 'string' && v.length <= max && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>]/u.test(v) ? v.trim() : '';
}
function detailPublicCall(a) {
  if (replay || !a || a.detailRestricted || !a.detailPublic || demo() || provider !== 'adsb.lol' || positionStale(a, Date.now())) return '';
  var c = a.callsign.toUpperCase();
  return /^[A-Z]{3}[0-9][A-Z0-9]{0,4}$/.test(c) ? c : '';
}
function detailAirport(row, expected) {
  if (!row || row.icao !== expected) return '';
  var iata = typeof row.iata === 'string' && /^[A-Z]{3}$/.test(row.iata) ? row.iata : row.icao;
  var city = detailLabel(row.location, 64);
  return city ? city + ' (' + iata + ')' : iata;
}
function detailRouteData(data, call) {
  if (!data || Array.isArray(data) || data.callsign !== call || data.airline_code !== call.slice(0, 3)) return null;
  var codes = typeof data.airport_codes === 'string' ? data.airport_codes.split('-') : [];
  if (codes.length !== 2 || codes[0] === codes[1] || !codes.every(function (v) { return /^[A-Z][A-Z0-9]{3}$/.test(v); }) ||
      !Array.isArray(data._airports) || data._airports.length !== 2) return null;
  var from = detailAirport(data._airports[0], codes[0]), to = detailAirport(data._airports[1], codes[1]);
  if (!from || !to) return null;
  var carrier = DETAIL_CARRIERS[data.airline_code];
  return { route: from + ' → ' + to, airline: carrier ? carrier + ' (' + data.airline_code + ')' : data.airline_code };
}
function detailBoundedJson(response) {
  if (!response.ok) return Promise.resolve(null);
  var limit = 8192, length = response.headers && response.headers.get('Content-Length');
  if (length && Number(length) > limit) return Promise.resolve(null);
  if (!response.body || !response.body.getReader) return response.text().then(function (s) {
    return s.length <= limit ? JSON.parse(s) : null;
  });
  var reader = response.body.getReader(), decoder = new TextDecoder(), size = 0, s = '';
  function read() {
    return reader.read().then(function (chunk) {
      if (chunk.done) return JSON.parse(s + decoder.decode());
      size += chunk.value.byteLength;
      if (size > limit) { reader.cancel().catch(function () {}); return null; }
      s += decoder.decode(chunk.value, { stream: true });
      return read();
    });
  }
  return read();
}
function detailCancel() {
  clearTimeout(detailQueueTimer);
  detailQueueTimer = null;
  detailQueued = null;
  if (!detailRequest) return;
  var req = detailRequest;
  detailRequest = null;
  clearTimeout(req.timer);
  req.controller.abort();
}
function detailSelect(a) {
  var call = detailPublicCall(a);
  var key = call ? a.hex + ':' + call : '';
  if ((detailRequest && detailRequest.key !== key) || (detailQueued && detailQueued.key !== key)) detailCancel();
  detailLookup = key;
  if (!key || detailRequest || detailQueued) return;
  var now = Date.now(), cached = detailRoutes.get(call);
  if (cached && cached.until > now) return;
  detailQueued = { key: key, call: call, hex: a.hex };
  detailSchedule();
}
function detailSchedule() {
  clearTimeout(detailQueueTimer);
  detailQueueTimer = null;
  var queued = detailQueued;
  if (!queued) return;
  if (detailLookup !== queued.key || selected !== queued.hex ||
      detailPublicCall(aircraft[selected]) !== queued.call) { detailQueued = null; return; }
  var wait = Math.max(detailNextStart, detailCooldown) - Date.now();
  if (wait > DETAIL_MAX_WAIT_MS) { detailQueued = null; return; }
  if (wait > 0) {
    detailQueueTimer = setTimeout(detailSchedule, wait);
    return;
  }
  detailQueued = null;
  detailStart(queued);
}
function detailHonorThrottle(response) {
  var raw = response.headers && response.headers.get('Retry-After');
  var now = Date.now(), wait = DETAIL_DEFAULT_COOLDOWN_MS, value;
  if (raw && /^\d+$/.test(raw.trim())) {
    value = Number(raw.trim()) * 1000;
    wait = value > DETAIL_MAX_WAIT_MS ? Infinity : Math.max(DETAIL_MIN_GAP_MS, value);
  } else if (raw) {
    value = Date.parse(raw);
    if (Number.isFinite(value)) {
      value -= now;
      wait = value > DETAIL_MAX_WAIT_MS ? Infinity : Math.max(DETAIL_MIN_GAP_MS, value);
    }
  }
  /* Do not shorten a longer upstream cooldown. Over a day, stop for this
     page lifetime rather than overflowing timers or retrying too early. */
  detailCooldown = Math.max(detailCooldown, now + wait);
  detailSchedule();
}
function detailStart(queued) {
  var key = queued.key, call = queued.call;
  var controller = new AbortController();
  var req = { key: key, call: call, controller: controller };
  detailNextStart = Date.now() + DETAIL_MIN_GAP_MS;
  detailRequest = req;
  function done(value) {
    if (detailRequest !== req) return;
    detailRequest = null;
    clearTimeout(req.timer);
    if (detailLookup !== key || !aircraft[selected] || selected !== queued.hex ||
        detailPublicCall(aircraft[selected]) !== call) return;
    detailRoutes.delete(call);
    detailRoutes.set(call, { until: Date.now() + (value ? 1800000 : 120000), value: value });
    if (detailRoutes.size > 64) detailRoutes.delete(detailRoutes.keys().next().value);
    renderDetail();
  }
  req.timer = setTimeout(function () { controller.abort(); done(null); }, 3500);
  fetch(DETAIL_ROUTE_HOST + call.slice(0, 2) + '/' + call + '.json', {
    credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', signal: controller.signal
  }).then(function (response) {
    if (response.status === 429) { detailHonorThrottle(response); return null; }
    return detailBoundedJson(response);
  }).then(function (data) { done(detailRouteData(data, call)); })
    .catch(function () { done(null); });
}
function detailEnrichmentLines(a) {
  var call = detailPublicCall(a), key = call ? a.hex + ':' + call : '';
  var cached = key && key === detailLookup && detailRoutes.get(call);
  var entry = cached && cached.until > Date.now() ? cached.value : null;
  var pending = key && ((detailRequest && detailRequest.key === key) || (detailQueued && detailQueued.key === key));
  var model = a.detailRestricted ? '' : a.detailModel || DETAIL_MODELS[a.type];
  return [
    'Make and model: ' + (model || 'Unavailable'),
    'Airline: ' + (entry ? entry.airline : pending ? 'Checking callsign…' : 'Not listed'),
    'Route: ' + (entry ? entry.route : pending ? 'Checking callsign…' : 'Unavailable')
  ].concat(entry ? ['Likely route · callsign match (VRS standing data)'] : []);
}

/* ---------------------------------------------------------------- details (flight_aircraft_detail parity) */
function renderDetail() {
  var a = aircraft[selected];
  if (!a) return;
  var name = a.detailRestricted ? 'Identity withheld' : a.callsign || a.hex.toUpperCase();
  $('detail-title').textContent = 'AIRCRAFT  /  ' + name;
  var stale = positionStale(a, Date.now());
  var dist = haversineNm(home().lat, home().lon, a.lat, a.lon);
  var emg = squawkEmergency(a.squawk) || (a.emergFlag ? 'declared' : null);
  var lines = [
    (stale ? 'STALE  ' : '') + (provider || 'Aircraft feed'),
    a.detailRestricted ? 'Aircraft identity withheld' : (a.callsign || 'No callsign') + '  |  ICAO ' + a.hex,
    ...detailEnrichmentLines(a),
    'Position age ' + (a.seenAt === null ? 'Unknown' : Math.max(0, (Date.now() - a.seenAt) / 1000).toFixed(1) + ' s'),
    'Distance ' + dist.toFixed(1) + ' NM',
    'Altitude ' + (a.ground ? 'On ground' : a.altKnown ? a.alt + ' ft' : 'Unknown'),
    'Ground speed ' + (a.gs >= 0 ? Math.round(a.gs) + ' kt' : 'Unknown'),
    'Track ' + (a.track !== null ? pad3(Math.round(a.track)) + ' deg' : 'Unknown'),
    a.lat.toFixed(4) + ', ' + a.lon.toFixed(4),
    'Squawk ' + (a.squawk || 'Unknown') + (emg ? '\nEmergency: ' + emg : '') + (a.mil ? '\nMilitary' : '')
  ];
  var txt = lines.join('\n');
  if ($('detail-body').textContent !== txt) $('detail-body').textContent = txt;
  $('detail-source').textContent = (a.type ? a.type + '  ' : '') + (a.reg ? a.reg + '  ' : '') + SYMBOL_NAMES[symbolFor(a.category)] +
    (followHex === a.hex ? '\nFollowing: path shows last ' + followTrail.length + ' positions' : '');
  var following = followHex === a.hex;
  $('btn-follow').textContent = following ? 'Stop following' : 'Follow';
  $('btn-follow').classList.toggle('on', following);
}
function pad3(n) { return (n < 10 ? '00' : n < 100 ? '0' : '') + n; }

/* ---------------------------------------------------------------- selection & follow */
function selectAircraft(hex) {
  selected = hex || '';
  /* Closing the card or tapping the map leaves follow running. */
  detailSelect(aircraft[selected]);
  if (selected) renderDetail();
  updateChrome();
}
function startFollow(hex) {
  var a = aircraft[hex];
  if (!a) return;
  endMapGestureForModeChange();
  if (selected !== hex) { detailCancel(); detailLookup = ''; }
  selected = hex;
  if (followHex !== hex) { followTrail = a.trail.slice(-TRAIL_POINTS); }
  panWeatherPending = false;
  followHex = hex;
  freeMap = false;
  followLocked = false; acquireStart = Date.now(); acquireFrom = { lat: view.lat, lon: view.lon };
  schedule(200);
  renderDetail();
  updateChrome();
}
function stopFollow(deferPoll) {
  cancelMapHold();
  var oldHex = followHex;
  followHex = '';
  if (oldHex) freeMap = true;
  followTrail = [];
  followLocked = false;
  if (oldHex && positionStale(aircraft[oldHex], Date.now())) {
    delete aircraft[oldHex]; order = Object.keys(aircraft);
  }
  if (!deferPoll) schedule(200);
  if (selected && aircraft[selected]) renderDetail();
  updateChrome();
}
function returnHome() {
  endMapGestureForModeChange();
  centerMap(home(), false);
}
function centerMap(point, temporary) {
  stopFollow(true);
  freeMap = temporary;
  radarAnchor = temporary ? point : null;
  view.lat = point.lat; view.lon = point.lon;
  invalidateGestureRequests();
  panWeatherPending = true;
  schedule(200);
  updateChrome();
}
function doFind(q) {
  q = normQuery(q);
  var best = 0, bestHex = '';
  for (var i = 0; i < order.length; i++) {
    var a = aircraft[order[i]];
    var score = findMatch(q, a.callsign, a.hex);
    if (score > best) { best = score; bestHex = a.hex; }
  }
  if (bestHex) { startFollow(bestHex); show($('find'), false); notice = ''; }
  else { $('find-status').textContent = 'Flight ' + q + ' not in range'; notice = 'Flight ' + q + ' not in range'; }
  updateChrome();
}

/* ---------------------------------------------------------------- weather reports */
function lookupStation(code, fromSettings) {
  code = String(code || '').toUpperCase().replace(/[^A-Z]/g, '');
  if (code.length !== 4) { $('weather-report').textContent = 'Enter four ICAO letters'; return; }
  station = code;
  var fav = S.favorites.filter(function (f) { return f !== code; });
  fav.unshift(code); S.favorites = fav.slice(0, 3); persist();
  if (fromSettings) { controlsOpen = true; }
  showReport();
  updateChrome();
}
function showReport() {
  var out = $('weather-report');
  if (!station) { out.textContent = 'Weather unavailable'; return; }
  out.textContent = station + ' ' + wxTab.toUpperCase() + ' loading...';
  var want = station, tab = wxTab;
  var done = function (text) {
    if (want !== station || tab !== wxTab) return;
    out.textContent = text;
  };
  if (demo()) { done(want + ' DEMO ' + tab.toUpperCase() + '\nSimulated report for preview.'); return; }
  api('/api/weather-report?type=' + tab + '&ids=' + want).then(function (r) { return r.text(); }).then(function (body) {
    var text = body;
    if (tab === 'metar' || tab === 'taf') {
      try { var arr = JSON.parse(body); text = Array.isArray(arr) ? arr.map(function (x) { return x.rawOb || x.rawTAF || JSON.stringify(x); }).join('\n\n') : body; } catch (e) { /* raw text */ }
    }
    if (!text || !text.trim()) text = want + ' ' + tab.toUpperCase() + ' unavailable';
    done(want + '  ' + tab.toUpperCase() + '\n' + REPORT_SOURCE[tab] + (tab === 'atis' ? '\nNOT FOR OPERATIONAL USE' : '') + '\n\n' + text.trim());
  }).catch(function () { done(want + ' ' + tab.toUpperCase() + ' unavailable'); });
}
function cycleFavorite() {
  var fav = S.favorites;
  if (!fav.length) { $('weather-report').textContent = 'No saved airports yet'; return; }
  var idx = fav.indexOf(station);
  var next = idx < 0 ? fav[0] : fav[idx + 1];
  if (!next) { station = ''; $('station').value = ''; $('weather-report').textContent = 'Weather unavailable'; return; }
  station = next; $('station').value = next; showReport();
}

/* ---------------------------------------------------------------- home location */
function parseLatLon(s) {
  var m = /^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/.exec(s);
  if (!m) return null;
  var lat = parseFloat(m[1]), lon = parseFloat(m[2]);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { lat: lat, lon: lon };
}
function setHomeStatus(msg) { $('home-status').textContent = msg; $('setup-status').textContent = msg; }
function applyHome(lat, lon, label) {
  radarAnchor = null;
  S.home = { lat: lat, lon: lon }; S.homeLabel = label || (lat.toFixed(4) + ', ' + lon.toFixed(4));
  persist();
  stopFollow();
  freeMap = false;
  view.lat = lat; view.lon = lon;
  aircraft = {}; order = []; demoSeed = null; alertState.primed = false;
  wxGridKey = ''; metarKey = '';
  setHomeStatus('Home set: ' + S.homeLabel);
  notice = '';
  schedule(50);
  updateChrome();
}
function resolveHome(text) {
  text = String(text || '').trim();
  if (!text) { setHomeStatus('Enter an address, ZIP, or lat, lon.'); return; }
  var ll = parseLatLon(text);
  if (ll) { applyHome(ll.lat, ll.lon, ll.lat.toFixed(4) + ', ' + ll.lon.toFixed(4)); return; }
  setHomeStatus('Looking up "' + text + '"...');
  apiJson('/api/geocode?q=' + encodeURIComponent(text)).then(function (d) {
    if (!d || typeof d.lat !== 'number') throw new Error('not found');
    applyHome(d.lat, d.lon, d.label || text);
  }).catch(function () { setHomeStatus('Address not found. Try a street address, city/state, ZIP, or lat, lon.'); });
}
function useGps() {
  if (!navigator.geolocation) { setHomeStatus('GPS is not available in this browser.'); return; }
  setHomeStatus('Getting GPS location...');
  navigator.geolocation.getCurrentPosition(function (pos) {
    applyHome(pos.coords.latitude, pos.coords.longitude, 'GPS ' + pos.coords.latitude.toFixed(4) + ', ' + pos.coords.longitude.toFixed(4));
  }, function (err) {
    setHomeStatus('GPS unavailable (' + (err && err.message ? err.message : 'denied') + '). Safari allows GPS only over HTTPS or localhost.');
  }, { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 });
}

/* ---------------------------------------------------------------- colour picker */
function hsvToHex(h, s, v) {
  s /= 100; v /= 100;
  var c = v * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = v - c, r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; } else if (h < 120) { r = x; g = c; } else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; } else if (h < 300) { r = x; b = c; } else { r = c; b = x; }
  function hx(n) { var t = Math.round((n + m) * 255).toString(16); return t.length < 2 ? '0' + t : t; }
  return '#' + hx(r) + hx(g) + hx(b);
}
function updatePreview() { $('pick-preview').style.background = hsvToHex(+$('pick-h').value, +$('pick-s').value, +$('pick-v').value); }

/* ---------------------------------------------------------------- build static UI */
function buildLegend() {
  var g = $('legend-symbols');
  for (var i = 0; i <= SYMBOL_NAMES.length; i++) {
    var item = document.createElement('div'); item.className = 'legend-item';
    var cv = document.createElement('canvas'); cv.width = 88; cv.height = 88;
    var c = cv.getContext('2d'); c.scale(2, 2);
    if (i < SYMBOL_NAMES.length) drawSymbol(c, i, 22, 22, 30, 0, '#ffffff', false);
    else drawSymbol(c, 2, 22, 22, 30, 0, '#ff3b30', false);
    var t = document.createElement('span');
    t.textContent = i < SYMBOL_NAMES.length ? SYMBOL_NAMES[i] : 'Emergency: squawk 7500 / 7600 / 7700 (red)';
    item.appendChild(cv); item.appendChild(t); g.appendChild(item);
  }
  RANGES.forEach(function (r) {
    [$('legend-ranges'), $('set-ranges')].forEach(function (host) {
      var b = document.createElement('button'); b.className = 'btn'; b.setAttribute('data-range', r);
      b.textContent = fmtRange(r) + ' NM';
      b.addEventListener('click', function () { setRange(r); });
      host.appendChild(b);
    });
  });
  ALT_LABELS.forEach(function (l, i) {
    var b = document.createElement('button'); b.className = 'btn'; b.setAttribute('data-alt', i); b.textContent = l;
    b.addEventListener('click', function () { S.alt = i; persist(); updateChrome(); });
    $('legend-alts').appendChild(b);
  });
  RING_COLORS.forEach(function (rc, i) {
    var b = document.createElement('button'); b.className = 'btn ring-swatch'; b.setAttribute('data-ring', i); b.textContent = rc.name;
    b.style.background = rc.rgb;
    b.addEventListener('click', function () { S.ring = i; S.ringRgb = null; persist(); updateChrome(); });
    $('ring-options').appendChild(b);
  });
}
function resetRangeLayers() {
  demoSeed = null;
  rainFetched = 0; wxGridKey = ''; metarKey = '';
}
function setRange(r) {
  cancelMapHold();
  S.range = validRange(r);
  resetRangeLayers();
  persist(); schedule(100);
  updateChrome();
}

/* ---------------------------------------------------------------- events */
function showLegend(open) {
  show($('legend'), open);
  $('btn-range').setAttribute('aria-expanded', String(open));
}
function closeLegend() {
  showLegend(false);
  $('btn-range').focus();
  syncPanels();
}
function closeOverlays() { showLegend(false); show($('find'), false); show($('settings'), false); }
$('btn-find').addEventListener('click', function () { var o = $('find').classList.contains('hidden'); closeOverlays(); show($('find'), o); $('find-status').textContent = ''; if (o) $('find-text').focus(); syncPanels(); });
$('find-cancel').addEventListener('click', function () { show($('find'), false); syncPanels(); });
$('find-form').addEventListener('submit', function (e) { e.preventDefault(); doFind($('find-text').value); $('find-text').blur(); });
$('btn-alert').addEventListener('click', function () { S.alerts ^= 1; persist(); updateChrome(); });
$('btn-emrg').addEventListener('click', function () { S.alerts ^= 2; persist(); updateChrome(); });
$('btn-wx').addEventListener('click', function () { S.rain = S.rain ? 0 : 1; if (S.rain) fetchRain(); updateChrome(); });
$('btn-rain').addEventListener('click', function () { S.rain = (S.rain + 1) % 3; if (S.rain) fetchRain(); updateChrome(); });
$('btn-range').addEventListener('click', function () {
  var open = $('legend').classList.contains('hidden');
  closeOverlays();
  showLegend(open);
  if (open) $('legend-close').focus();
  syncPanels();
});
$('legend-close').addEventListener('click', closeLegend);
$('legend').addEventListener('keydown', function (e) {
  if (e.key === 'Escape') { e.preventDefault(); closeLegend(); }
});
function toggleSettings() { var o = $('settings').classList.contains('hidden'); closeOverlays(); show($('settings'), o); syncPanels(); }
$('btn-settings').addEventListener('click', toggleSettings);
$('btn-settings2').addEventListener('click', toggleSettings);
$('settings-close').addEventListener('click', function () { show($('settings'), false); syncPanels(); });
$('btn-controls').addEventListener('click', function () { controlsOpen = !controlsOpen; updateChrome(); });
$('btn-range-cycle').addEventListener('click', function () {
  var next = RANGES.find(function (r) { return r > S.range + 1e-6; });
  setRange(next === undefined ? RANGES[0] : next);
});
$('btn-mode').addEventListener('click', function () { S.photo = !S.photo; persist(); updateChrome(); });
$('btn-theme').addEventListener('click', function () { S.theme ^= 1; persist(); updateChrome(); });
$('btn-wifi').addEventListener('click', function () {
  $('notice-text').textContent = 'Connection\n\n' + $('btm-wifi').textContent + '\nAircraft feed: ' + (demo() ? 'demo simulation' : feedOk ? 'adsb.lol via proxy' : 'unavailable') +
    '\n\nOn the 7B this button opens Wi-Fi setup. On iPhone and iPad, Wi-Fi is managed in iOS Settings.';
  show($('notice'), true);
});
$('notice-close').addEventListener('click', function () { show($('notice'), false); });
$('btn-home').addEventListener('click', function () { if (S.home) returnHome(); else show($('confirm'), true); });
$('confirm-cancel').addEventListener('click', function () { show($('confirm'), false); });
$('confirm-ok').addEventListener('click', function () { show($('confirm'), false); closeOverlays(); show($('settings'), true); $('home-text').focus(); syncPanels(); });
$('detail-close').addEventListener('click', function () { selectAircraft(''); });
$('follow-chip').addEventListener('click', function () { if (followHex) stopFollow(); else if (freeMap) returnHome(); });
$('btn-follow').addEventListener('click', function () {
  if (!selected) return;
  if (followHex === selected) stopFollow();
  else startFollow(selected);
});
document.querySelectorAll('.layer').forEach(function (b) {
  b.addEventListener('click', function () {
    S.layers ^= 1 << (+b.getAttribute('data-layer')); persist();
    if (S.layers & 15) fetchWxGrid();
    if (S.layers & 16) fetchMetars();
    updateChrome();
  });
});
document.querySelectorAll('.tab').forEach(function (b) {
  b.addEventListener('click', function () {
    document.querySelectorAll('.tab').forEach(function (x) { x.classList.remove('on'); });
    b.classList.add('on'); wxTab = b.getAttribute('data-tab'); showReport();
  });
});
$('btn-lookup').addEventListener('click', function () { lookupStation($('station').value); $('station').blur(); });
$('station').addEventListener('keydown', function (e) { if (e.key === 'Enter') { lookupStation($('station').value); $('station').blur(); } });
$('btn-fav').addEventListener('click', cycleFavorite);
$('btn-phone').addEventListener('click', function () {
  $('notice-text').textContent = 'Phone controls\n\nOn the 7B, the Phone button starts a 5-minute paired-phone page for Range, Display, Radar background, Ring color, Airport ICAO and Home location.\n\nOn this device those same controls are in SETTINGS.';
  show($('notice'), true);
});
document.querySelectorAll('[data-mode]').forEach(function (b) { b.addEventListener('click', function () { S.photo = b.getAttribute('data-mode') === '1'; persist(); updateChrome(); }); });
document.querySelectorAll('[data-theme]').forEach(function (b) { b.addEventListener('click', function () { S.theme = +b.getAttribute('data-theme'); persist(); updateChrome(); }); });
['pick-h', 'pick-s', 'pick-v'].forEach(function (id) { $(id).addEventListener('input', updatePreview); });
$('pick-apply').addEventListener('click', function () { S.ringRgb = hsvToHex(+$('pick-h').value, +$('pick-s').value, +$('pick-v').value); persist(); updateChrome(); });
$('home-form').addEventListener('submit', function (e) { e.preventDefault(); resolveHome($('home-text').value); $('home-text').blur(); });
$('setup-form').addEventListener('submit', function (e) { e.preventDefault(); resolveHome($('setup-text').value); $('setup-text').blur(); });
$('btn-gps').addEventListener('click', useGps);
$('setup-gps').addEventListener('click', useGps);
$('settings-station-form').addEventListener('submit', function (e) { e.preventDefault(); lookupStation($('settings-station').value, true); show($('settings'), false); $('settings-station').blur(); });
$('btn-demo').addEventListener('click', function () { S.demo = !S.demo; persist(); returnHome(); aircraft = {}; order = []; demoSeed = null; feedFails = 0; schedule(50); updateChrome(); });
function wakeLive() {
  resetTileRetries();
  if (!demo()) schedule(0);
}
window.addEventListener('online', wakeLive);
document.addEventListener('visibilitychange', function () {
  if (document.visibilityState === 'visible') {
    wakeLive();
    // Demo has no live wake request; rearm only a poll interrupted by a gesture.
    if (gestureRefreshOnResume && demo()) schedule(1000);
    gestureRefreshOnResume = false;
  } else if (document.visibilityState === 'hidden' && downAt) finishMapGesture();
});

/* Keep a finger-drag inside a panel on that panel. The map canvas uses touch-action: none. */
['sheet', 'weather-panel', 'detail-panel', 'control-stack', 'layers-panel', 'toolbar'].forEach(function (id) {
  var el = $(id);
  if (!el) return;
  el.addEventListener('touchstart', function (e) { e.stopPropagation(); }, { passive: true });
  el.addEventListener('touchmove', function (e) { e.stopPropagation(); }, { passive: true });
});

/* Taps select; a one-finger drag pans only outside Follow. Two touch
 * pointers change the map range, not Safari's page magnification. */
var downAt = null, pinch = null, gestureRefreshOnResume = false, mapHoldTimer = null;
var suppressMapClick = false;
function cancelMapHold() {
  if (mapHoldTimer !== null) clearTimeout(mapHoldTimer);
  mapHoldTimer = null;
}
function mapHoldBlocked() {
  return document.visibilityState === 'hidden' || overlayOpen() ||
    !S.home || !$('notice').classList.contains('hidden') || !$('confirm').classList.contains('hidden');
}
function armMapHold(contact) {
  if (mapHoldBlocked()) return;
  var p = unproject(contact.x, contact.y);
  mapHoldTimer = setTimeout(function () {
    mapHoldTimer = null;
    if (downAt !== contact || contact.moved || pinch || mapHoldBlocked()) return;
    suppressMapClick = contact.held = contact.moved = true;
    centerMap({lat: clamp(invMercY(p.y), -85, 85), lon: invMercX(wrapMercX(p.x))}, true);
  }, 500);
}
document.addEventListener('pointerdown', function (e) {
  if (e.target !== canvas || downAt) cancelMapHold();
}, true);
document.addEventListener('click', function (e) {
  if (e.target !== canvas) cancelMapHold();
}, true);
canvas.addEventListener('click', function (e) {
  if (!suppressMapClick) return;
  suppressMapClick = false;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);
function mapGestureInProgress() {
  return !!((downAt && downAt.panning) || (pinch && pinch.changed));
}
function invalidateGestureRequests() {
  // Old traffic/weather responses must not repopulate the moved or resized viewport.
  ++pollGeneration;
  clearTimeout(pollTimer);
  ++panWeatherGeneration;
  wxGridKey = ''; metarKey = '';
  wxGrid = null; metars = null;
  wxGridFailed = false; metarFailed = false;
}
function clearMapContacts() {
  cancelMapHold();
  var first = downAt && downAt.id, second = pinch && pinch.id;
  downAt = null; pinch = null;
  if (canvas.hasPointerCapture && canvas.releasePointerCapture) {
    [first, second].forEach(function (id) {
      if (id !== null && canvas.hasPointerCapture(id)) canvas.releasePointerCapture(id);
    });
  }
}
function endMapGestureForModeChange() {
  var changed = pinch && S.range !== pinch.initialRange;
  clearMapContacts();
  if (changed) { resetRangeLayers(); persist(); }
}
canvas.addEventListener('pointerdown', function (e) {
  if (downAt) {
    cancelMapHold();
    if (downAt.held || pinch || downAt.type !== 'touch' || e.pointerType !== 'touch' || e.pointerId === downAt.id) return;
    var midX = (downAt.px + e.clientX) / 2, midY = (downAt.py + e.clientY) / 2;
    pinch = {
      id: e.pointerId, x: e.clientX, y: e.clientY,
      span: Math.max(1, Math.hypot(e.clientX - downAt.px, e.clientY - downAt.py)),
      midX: midX, midY: midY, anchor: freeMap && !followHex ? unproject(midX, midY) : null,
      initialRange: S.range, firstUp: false, secondUp: false, changed: false
    };
    downAt.moved = true; // Two fingers must never select or dismiss an aircraft.
  } else {
    if (e.isPrimary === false || (e.button !== undefined && e.button !== 0)) return;
    suppressMapClick = false;
    downAt = { id: e.pointerId, type: e.pointerType, x: e.clientX, y: e.clientY,
               cx: e.clientX, cy: e.clientY, px: e.clientX, py: e.clientY, moved: false, panning: false };
    if (e.pointerType === 'touch') armMapHold(downAt);
  }
  if (canvas.setPointerCapture) canvas.setPointerCapture(e.pointerId);
});
function movePinch(e) {
  if (pinch.firstUp || pinch.secondUp) return;
  if (e.pointerId === downAt.id) { downAt.px = e.clientX; downAt.py = e.clientY; }
  else if (e.pointerId === pinch.id) { pinch.x = e.clientX; pinch.y = e.clientY; }
  else return;
  var span = Math.max(1, Math.hypot(pinch.x - downAt.px, pinch.y - downAt.py));
  var midX = (pinch.x + downAt.px) / 2, midY = (pinch.y + downAt.py) / 2;
  var anchored = pinch.anchor && freeMap && !followHex;
  var centroidShift = anchored && Math.hypot(midX - pinch.midX, midY - pinch.midY) >= 12;
  if (!pinch.changed && Math.abs(span - pinch.span) < 12 && !centroidShift) return;
  var range = clamp(pinch.initialRange * pinch.span / span, MIN_MAP_RANGE, MAX_MAP_RANGE);
  if (range === S.range && !anchored) return;
  if (!pinch.changed && !downAt.panning) invalidateGestureRequests();
  pinch.changed = true;
  S.range = range;
  if (anchored) anchorMapPoint(pinch.anchor, midX, midY);
  updateRangeReadouts();
}
function dragMap(e) {
  if (!downAt || downAt.held || e.pointerId !== downAt.id) return;
  if (Math.hypot(e.clientX - downAt.x, e.clientY - downAt.y) > 8) cancelMapHold();
  downAt.px = e.clientX; downAt.py = e.clientY;
  if (Math.abs(e.clientX - downAt.x) + Math.abs(e.clientY - downAt.y) > 12) downAt.moved = true;
  if (!downAt.moved || followHex) return;
  if (!downAt.panning) {
    downAt.panning = true;
    invalidateGestureRequests();
  }
  var sc = scale();
  var x = mercX(view.lon) - (e.clientX - downAt.cx) / sc;
  var y = mercY(view.lat) - (e.clientY - downAt.cy) / sc;
  view.lon = invMercX(((x % 1) + 1) % 1);
  view.lat = clamp(invMercY(y), -85, 85);
  downAt.cx = e.clientX; downAt.cy = e.clientY;
  if (!freeMap) { freeMap = true; updateChrome(); }
}
function finishMapGesture() {
  var gesture = downAt;
  var resized = pinch && pinch.changed;
  var rangeChanged = pinch && S.range !== pinch.initialRange;
  clearMapContacts();
  if (rangeChanged) { resetRangeLayers(); persist(); } // No writes for intermediate scale previews.
  if (resized) updateChrome();
  if (resized || (gesture.panning && freeMap && !followHex)) {
    panWeatherPending = true;
    if (document.visibilityState === 'hidden') gestureRefreshOnResume = true;
    else schedule(200);
  }
  return gesture.moved;
}
canvas.addEventListener('pointermove', function (e) {
  if (pinch) movePinch(e); else dragMap(e);
});
canvas.addEventListener('pointercancel', function (e) {
  if (downAt && (e.pointerId === downAt.id || (pinch && e.pointerId === pinch.id))) finishMapGesture();
});
canvas.addEventListener('lostpointercapture', function (e) {
  if (!downAt) return;
  // The implicit release after the first normal pinch pointerup is not a cancel.
  if ((e.pointerId === downAt.id && (!pinch || !pinch.firstUp)) ||
      (pinch && e.pointerId === pinch.id && !pinch.secondUp)) finishMapGesture();
});
canvas.addEventListener('pointerup', function (e) {
  if (!downAt) return;
  if (pinch) {
    if (e.pointerId === downAt.id) pinch.firstUp = true;
    else if (e.pointerId === pinch.id) pinch.secondUp = true;
    if (pinch.firstUp && pinch.secondUp) finishMapGesture();
    return;
  }
  if (e.pointerId !== downAt.id) return;
  dragMap(e);
  if (finishMapGesture()) return;
  var best = null, bd = 1e9;
  for (var i = 0; i < hitBoxes.length; i++) {
    var h = hitBoxes[i], d = Math.hypot(e.clientX - h.x, e.clientY - h.y);
    if (d < h.r + 8 && d < bd) { bd = d; best = h.hex; }
  }
  if (best) { notice = ''; selectAircraft(best); return; }  /* a plane tap shows ONLY the details panel */
  /* Keith's rule: tapping empty map closes the aircraft panel. */
  if (selected) selectAircraft('');
});
canvas.addEventListener('contextmenu', function (e) {
  if (e.pointerType === 'touch' || (downAt && downAt.type === 'touch')) e.preventDefault();
});
document.addEventListener('gesturestart', function (e) { e.preventDefault(); });

/* layer refresh timers */
setInterval(function () {
  if (S.rain) fetchRain();
  if (S.layers & 15) fetchWxGrid();
  if (S.layers & 16) fetchMetars();
}, 60000);
setInterval(function () { if (S.layers & 15) { wxGridKey = ''; fetchWxGrid(); } }, 300000);

/* ---------------------------------------------------------------- private tab replay */
function createReplayHistory(options) {
  options = options || {};
  var span = options.span || 900000, maxFrames = options.maxFrames || 180;
  var maxPoints = options.maxPoints || 18000, framePoints = options.framePoints || 400;
  var restricted = new Map(), privacyHold = 0;
  var gap = options.gap || 8000, frames = [], seen = new Map(), size = 0, newest = 0;
  function discard() { size -= frames.shift().points.length; }
  function prune(now) {
    var cutoff = now - span;
    while (frames.length && frames[0].stamp < cutoff) discard();
    // A position is older than its snapshot by at most gap; prune each
    // individual observation at the privacy cutoff, independent of frame age.
    for (var i = 0; i < frames.length && frames[i].stamp < cutoff + gap; i++) {
      var frame = frames[i], kept = frame.points.filter(function (point) { return point.at >= cutoff; });
      size -= frame.points.length - kept.length;
      if (kept.length !== frame.points.length) frame.points = kept;
    }
    seen.forEach(function (at, id) { if (at < cutoff) seen.delete(id); });
    restricted.forEach(function (at, id) { if (at < cutoff) restricted.delete(id); });
  }
  function exclude(ids, now) {
    if (!ids.size) return;
    prune(now);
    ids.forEach(function (id) { restricted.set(id, now); seen.delete(id); });
    // Bound memory without re-admitting an excluded aircraft under pressure.
    if (restricted.size > maxPoints * 2) {
      restricted.clear();
      frames.length = 0; size = 0; seen.clear();
      privacyHold = now + span;
      return;
    }
    for (var i = 0; i < frames.length; i++) {
      var frame = frames[i], kept = frame.points.filter(function (point) { return !ids.has(point.hex); });
      size -= frame.points.length - kept.length;
      if (kept.length !== frame.points.length) frame.points = kept;
    }
  }
  function record(stamp, now, rows) {
    prune(now);
    if (now < privacyHold || !Number.isFinite(stamp) || stamp <= newest || stamp > now + 1000 || now - stamp > gap) return false;
    var canonical = new Map(), points = [];
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i];
      if (!r || restricted.has(r.hex) || !Number.isFinite(r.at) || r.at > stamp || stamp - r.at > gap) continue;
      var previous = canonical.get(r.hex);
      if (!previous || r.at > previous.at) canonical.set(r.hex, r);
    }
    canonical.forEach(function (r, id) {
      if (points.length >= framePoints || (seen.has(id) && r.at <= seen.get(id) + 1000)) return;
      seen.delete(id);
      seen.set(id, r.at);
      points.push(r);
    });
    while (seen.size > maxPoints * 2) seen.delete(seen.keys().next().value);
    newest = stamp;
    frames.push({ stamp: stamp, points: points });
    size += points.length;
    while (frames.length > maxFrames || size > maxPoints) discard();
    return true;
  }
  function range(now) {
    prune(now);
    return frames.length > 1 ? { start: frames[0].stamp, end: frames[frames.length - 1].stamp } : null;
  }
  function at(when, now) {
    prune(now);
    for (var i = frames.length - 1; i >= 0; i--) {
      if (frames[i].stamp <= when) return when - frames[i].stamp <= gap ? frames[i] : null;
    }
    return null;
  }
  function trail(id, when, now) {
    prune(now);
    var points = [];
    for (var i = 0; i < frames.length && frames[i].stamp <= when; i++) {
      for (var j = 0; j < frames[i].points.length; j++) {
        if (frames[i].points[j].hex === id) points.push(frames[i].points[j]);
      }
    }
    return points.slice(-60);
  }
  return { record: record, exclude: exclude, range: range, at: at, trail: trail };
}
/* replay-history end */

var replayHistory = createReplayHistory();
var replay = null, replayHits = [], replayPointer = null;
function recordLiveReplay(payload, received) {
  if (demo()) return;
  var excluded = new Set();
  for (var j = 0; j < payload.ac.length; j++) {
    var raw = payload.ac[j];
    if (raw && typeof raw.hex === 'string' && /^~?[0-9a-f]{6}$/i.test(raw.hex) && aircraftPrivacyRestricted(raw)) {
      excluded.add(raw.hex.toLowerCase());
    }
  }
  if (excluded.size) {
    replayHistory.exclude(excluded, received);
    if (replay) {
      replayHits = [];
      if (replay.pick && excluded.has(replay.pick.hex)) replay.pick = replay.pickTrail = null;
      refreshReplay();
    }
  }
  if (typeof payload.now !== 'number' || !Number.isFinite(payload.now)) return;
  var stamp = payload.now >= 1e12 ? payload.now : payload.now >= 1e9 ? payload.now * 1000 : 0;
  if (!stamp || received - stamp > 8000) return;
  var rows = [];
  for (var i = 0; i < payload.ac.length; i++) {
    var row = payload.ac[i];
    if (aircraftPrivacyRestricted(row) ||
        !Number.isFinite(row.seen_pos) || row.seen_pos < 0) continue;
    var id = row.hex.toLowerCase(), live = aircraft[id];
    if (!live || live.missing || live.lat !== row.lat || live.lon !== row.lon || !Number.isFinite(live.seenAt)) continue;
    var observed = stamp - row.seen_pos * 1000;
    if (Math.abs(live.seenAt - observed) > 1000) continue;
    rows.push({ hex: id, at: observed, lat: live.lat, lon: live.lon,
      label: String(live.callsign || id.toUpperCase()).slice(0, 12), track: live.track });
  }
  replayHistory.record(stamp, received, rows);
}
function replayClock(at) {
  return new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
}
function replayText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}
function refreshReplay() {
  if (!replay) return;
  var now = Date.now(), limits = replayHistory.range(now), slider = $('replay-time'), note = $('replay-note');
  slider.disabled = !limits;
  replay.expiryAt = Infinity;
  if (!limits) {
    replay.shown = null; replay.pick = null; replay.pickTrail = null;
    replayText($('replay-heading'), 'REPLAY · waiting for history');
    replayText(note, 'Not enough history yet. Leave the live map open for at least two real updates.');
  } else {
    if (replay.when === null) replay.when = limits.end;
    // Do not jump forward when new live reports arrive. An expired range is explicit.
    slider.min = Math.ceil(limits.start / 1000);
    slider.max = Math.ceil(now / 1000);
    slider.value = Math.ceil(replay.when / 1000);
    slider.setAttribute('aria-valuetext', replayClock(replay.when));
    replay.shown = replayHistory.at(replay.when, now);
    if (replay.pick && (!replay.shown || !replay.shown.points.some(function (r) {
      return r.hex === replay.pick.hex && r.at === replay.pick.at;
    }))) replay.pick = null;
    replay.pickTrail = replay.pick ? replayHistory.trail(replay.pick.hex, replay.when, now) : null;
    if (replay.shown) {
      var oldest = replay.shown.stamp;
      replay.shown.points.forEach(function (r) { oldest = Math.min(oldest, r.at); });
      if (replay.pickTrail) replay.pickTrail.forEach(function (r) { oldest = Math.min(oldest, r.at); });
      replay.expiryAt = oldest + 900001;
    }
    replayText($('replay-heading'), 'REPLAY · ' + replayClock(replay.when));
    var detail = replay.pick ? replay.pick.label + ' (' + replay.pick.hex.toUpperCase() +
      ') · observed ' + replayClock(replay.pick.at) + '. ' : '';
    var status = replay.when < limits.start ? 'That time is no longer retained. Move the slider.' :
      !replay.shown ? 'Feed gap: no recorded update at this time.' :
      !replay.shown.points.length ? 'No new aircraft positions recorded for this update.' :
      replay.shown.points.length + ' recorded positions at ' + replayClock(replay.shown.stamp) + '.';
    replayText(note, detail + status + ' Blank areas may not have been seen.');
  }
}
function enterReplay() {
  if (replay || mapGestureInProgress()) return;
  endMapGestureForModeChange();
  // Never complete or display a live-only metadata lookup inside Replay.
  detailCancel(); detailLookup = '';
  replay = { when: null, pick: null, shown: null, lat: view.lat, lon: view.lon, radarAnchor: radarAnchor || home() };
  document.body.classList.toggle('replaying', true);
  show($('replay-panel'), true);
  $('btn-replay').setAttribute('aria-expanded', 'true');
  refreshReplay();
  $('replay-live').focus();
}
function leaveReplay() {
  if (!replay) return;
  replay = null; replayPointer = null; replayHits = [];
  document.body.classList.toggle('replaying', false);
  show($('replay-panel'), false);
  $('btn-replay').setAttribute('aria-expanded', 'false');
  $('btn-replay').focus();
  if (selected && aircraft[selected]) renderDetail();
  updateChrome();
}
function replayProject(lat, lon) {
  var dx = mercX(lon) - mercX(replay.lon);
  if (dx > 0.5) dx -= 1;
  if (dx < -0.5) dx += 1;
  var sc = scaleAt(replay.lat);
  return { x: W / 2 + dx * sc, y: H / 2 + (mercY(lat) - mercY(replay.lat)) * sc };
}
function drawReplay() {
  ctx.fillStyle = '#171326'; ctx.fillRect(0, 0, W, H);
  drawMapGrid();
  drawRings(replay.radarAnchor, replayProject);
  replayHits = [];
  if (!replay.shown) return;
  var trail = replay.pickTrail || [];
  ctx.save();
  ctx.fillStyle = 'rgba(216,180,254,0.55)';
  for (var i = 0; i < trail.length; i++) {
    var tp = replayProject(trail[i].lat, trail[i].lon);
    ctx.beginPath(); ctx.arc(tp.x, tp.y, 2.4, 0, 2 * Math.PI); ctx.fill();
  }
  ctx.font = '600 12px -apple-system, Helvetica, Arial, sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  for (var j = 0; j < replay.shown.points.length; j++) {
    var row = replay.shown.points[j], p = replayProject(row.lat, row.lon);
    if (p.x < 0 || p.y < 0 || p.x > W || p.y > H) continue;
    var picked = replay.pick && replay.pick.hex === row.hex;
    drawSymbol(ctx, 0, p.x, p.y, 23, row.track, '#d8b4fe', picked);
    ctx.fillStyle = '#f5eafe'; ctx.fillText(row.label, p.x, p.y + 21);
    replayHits.push({ x: p.x, y: p.y, row: row });
  }
  ctx.restore();
}
$('btn-replay').addEventListener('click', enterReplay);
$('replay-live').addEventListener('click', leaveReplay);
$('replay-time').addEventListener('input', function () {
  if (!replay) return;
  var limits = replayHistory.range(Date.now());
  if (!limits) return;
  replay.when = clamp(Number(this.value) * 1000, limits.start, Date.now());
  replay.pick = null; replay.pickTrail = null;
  refreshReplay();
});
$('replay-panel').addEventListener('keydown', function (e) {
  if (e.key === 'Escape') { e.preventDefault(); leaveReplay(); }
});
// Capture only while Replay is visibly active; normal map tap/hold/drag/pinch
// listeners are untouched. Replay never changes the live camera or query.
['pointerdown','pointerup','pointermove','pointercancel','lostpointercapture'].forEach(function (type) {
  document.addEventListener(type, function (e) {
    if (!replay || e.target !== canvas) return;
    e.stopImmediatePropagation();
    if (type === 'pointerdown') {
      replayPointer = replayPointer ? null : { id: e.pointerId, x: e.clientX, y: e.clientY };
      return;
    }
    var p = replayPointer;
    if (!p || p.id !== e.pointerId) return;
    if (type === 'pointermove') {
      if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > 12) replayPointer = null;
      return;
    }
    replayPointer = null;
    if (type !== 'pointerup' || Math.hypot(e.clientX - p.x, e.clientY - p.y) > 12) return;
    var best = null, distance = 25;
    for (var i = 0; i < replayHits.length; i++) {
      var hit = replayHits[i], d = Math.hypot(e.clientX - hit.x, e.clientY - hit.y);
      if (d < distance) { best = hit.row; distance = d; }
    }
    replay.pick = best;
    replay.pickTrail = best ? replayHistory.trail(best.hex, replay.when, Date.now()) : null;
    refreshReplay();
  }, true);
});

/* ---------------------------------------------------------------- boot */
layout();
buildLegend();
updatePreview();
view.lat = home().lat; view.lon = home().lon;
var params = new URLSearchParams(location.search);
if (params.get('demo') === '1') S.demo = true;
if (params.get('crowd') === '1') { S.demo = true; crowdN = 160; S.range = 1000; }
if (params.get('home') && !S.home) { var ph = parseLatLon(params.get('home')); if (ph) { S.home = ph; S.homeLabel = ph.lat.toFixed(4) + ', ' + ph.lon.toFixed(4); } }
if (params.get('photo') === '1') S.photo = true;
updateChrome();
panWeatherPending = true;
poll();
if (S.rain) fetchRain();
requestAnimationFrame(frame);
setInterval(updateChrome, 2000);

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations().then(function (regs) {
    for (var i = 0; i < regs.length; i++) regs[i].unregister();
  }).catch(function () {});
}
if (window.caches && caches.keys) {
  caches.keys().then(function (keys) {
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].indexOf('flight-web-') === 0) caches.delete(keys[i]);
    }
  }).catch(function () {});
}
window.FlightWeb = { state: function () { return { S: S, selected: selected, followHex: followHex, view: view, count: order.length, demo: demo() }; } };
})();
