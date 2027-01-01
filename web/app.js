/* Airspace Personal — iPhone / iPad Air 2 (iPadOS 15.8) Safari PWA.
 * Vanilla ES2020, no frameworks. Mirrors the Waveshare 7B "Airspace Personal" UI and behaviour. */
(function () {
'use strict';

/* ---------------------------------------------------------------- config */
var CFG = window.FLIGHT_WEB_CONFIG || {};
var API = (CFG.apiBase || '').replace(/\/$/, '');
var RANGES = [10, 25, 50, 100, 250, 300, 400, 500, 1000]; /* quick presets, tenths of NM */
var MIN_MAP_RANGE = 0.5, MAX_MAP_RANGE = 2500; /* 0.05–250 NM display radius; not feed coverage */
var ALT_LABELS = ['ALL', '< 5k ft', '< 10k ft', '10k-30k ft', '> 30k ft'];
var RING_COLORS = [{ name: 'White', rgb: '#ffffff' }, { name: 'Cyan', rgb: '#55eaff' },
                   { name: 'Green', rgb: '#8cff7e' }, { name: 'Amber', rgb: '#ffc45b' }];
/* Airport markers: index 0 keeps the flight-category colors (VFR/MVFR/IFR/LIFR); others are one fixed color. */
var AIRPORT_COLORS = [{ name: 'Category', rgb: null }, { name: 'Cyan', rgb: '#55eaff' }, { name: 'White', rgb: '#ffffff' },
                      { name: 'Green', rgb: '#8cff7e' }, { name: 'Amber', rgb: '#ffc45b' },
                      { name: 'Yellow', rgb: '#fff35c' }, { name: 'Magenta', rgb: '#ff5cf0' }];
var SYMBOL_NAMES = ['Unknown type', 'Light (A1-A2)', 'Large (A0, A3-A4)', 'Heavy (A5)', 'Fighter / high perf (A6)',
  'Rotorcraft (A7)', 'Glider / balloon (B1-B4)', 'UAV / drone (B6)', 'Ground vehicle (C0-C2)', 'Obstruction / space (C3-C4, B7)'];
var REPORT_TABS = ['metar', 'taf', 'atis', 'asos', 'awos'];
var REPORT_SOURCE = { metar: 'aviationweather.gov', taf: 'aviationweather.gov', atis: 'ATIS Relay / FAA SWIM',
                      asos: 'Iowa Environmental Mesonet ASOS', awos: 'aviationweather.gov' };
var POLL_MS = 5000, TRAIL_POINTS = 128, NM_M = 1852, D2R = Math.PI / 180;
var STORE_KEY = 'flight-web-settings-v1';

function $(id) { return document.getElementById(id); }
function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
var chromeBatchDepth = 0;
function show(el, on) {
  if (!el) return;
  var changed = el.classList.contains('hidden') === on;
  if (changed &&
      /^(legend|find|settings|notice|confirm|setup|detail-panel|weather-panel|airport-panel|layers-panel|toolbar)$/.test(el.id)) {
    cancelMapHold();
  }
  el.classList.toggle('hidden', !on);
  /* v31: keep the bottom-left cloud legend clear of sheets and overlays (no :has(), iPad Air 2). */
  if (el.id === 'detail-panel' || el.id === 'weather-panel' || el.id === 'airport-panel')
    document.body.classList.toggle('v31-sheet-open', !$('detail-panel').classList.contains('hidden') || !$('weather-panel').classList.contains('hidden') || (!!$('airport-panel') && !$('airport-panel').classList.contains('hidden')));
  if (el.id === 'legend') document.body.classList.toggle('v31-overlay-open', !!on);
  if (changed && el.id === 'setup') syncSetupModal(el, on);
  if (changed && !chromeBatchDepth && typeof syncHudRepaint === 'function') syncHudRepaint();
  if (changed && !on && (el.id === 'settings' || el.id === 'setup')) cancelHomeChoice(el.id);
  if (changed && el.id === 'settings') syncSettingsModal(el, on);
}
var setupFocusState = null;
function syncSetupModal(el, open) {
  if (!el.parentElement) return;
  if (open && !setupFocusState) {
    var prior = document.activeElement;
    var siblings = Array.prototype.filter.call(el.parentElement.children, function (node) { return node !== el; });
    setupFocusState = { prior: prior, inert: siblings.map(function (node) {
      var entry = [node, node.inert]; node.inert = true; return entry;
    }) };
    $('setup-title').focus({ preventScroll: true });
  } else if (!open && setupFocusState) {
    var state = setupFocusState; setupFocusState = null;
    state.inert.forEach(function (entry) { entry[0].inert = entry[1]; });
    var restore = state.prior && state.prior !== document.body && state.prior.isConnected &&
      state.prior.getClientRects().length ? state.prior : $('btn-find');
    restore.focus({ preventScroll: true });
  }
}
var settingsFocusState = null, settingsOpening = null;
function canFocusSettingsNode(node) {
  return !!(node && node.isConnected && !node.disabled && node.getClientRects().length &&
    !node.closest('[inert]') && window.getComputedStyle(node).visibility === 'visible');
}
function syncSettingsModal(el, open) {
  if (!el.parentElement) return;
  if (open && !settingsFocusState) {
    var entry = settingsOpening || { trigger: document.activeElement, focus: $('settings-title') };
    var siblings = Array.prototype.filter.call(el.parentElement.children, function (node) { return node !== el; });
    settingsFocusState = { trigger: entry.trigger, inert: siblings.map(function (node) {
      var saved = [node, node.inert]; node.inert = true; return saved;
    }) };
    (entry.focus || $('settings-title')).focus({ preventScroll: !entry.focus || entry.focus.id === 'settings-title' });
  } else if (!open && settingsFocusState) {
    var state = settingsFocusState; settingsFocusState = null;
    state.inert.forEach(function (entry) { entry[0].inert = entry[1]; });
    var restore = canFocusSettingsNode(state.trigger) ? state.trigger : $('btn-settings');
    if (canFocusSettingsNode(restore)) restore.focus({ preventScroll: true });
  }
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
          alerts: 3, layers: 0, rain: 0, favorites: [], airport: 0 };
try {
  var saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
  if (saved && typeof saved === 'object') { for (var k in S) { if (saved[k] !== undefined) S[k] = saved[k]; } }
} catch (e) { /* ignore corrupt storage */ }
S.range = validRange(S.range);
S.airport = Number.isInteger(S.airport) && S.airport >= 0 && S.airport < AIRPORT_COLORS.length ? S.airport : 0;
function airportColor() { return AIRPORT_COLORS[S.airport] ? AIRPORT_COLORS[S.airport].rgb : null; }
/* Airport markers are wanted for the Airports layer, and whenever the Sectional chart (which prints
   airport symbols) is selected, so airports can stay visible after the chart fades at high zoom. */
function airportMarkersWanted() { return !!((S.layers & 16) || (S.layers & 32)); }
function drawAirportMarkers() { return !!((S.layers & 16) || ((S.layers & 32) && sectionalFade < 0.99)); }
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
/* v35 review: deadline of the latest HTTP 429 aircraft rejection (every provider
   limited or relay capacity). Unlike a Retry-After delivered with a successful
   fallback scan, a gesture rescan never bypasses it. */
var adsbHardHoldUntil = 0;
var forcedViewportScan = false;
/* v35 Qodex round 7: unified viewport-replacement helper so no viewport/mode
   transition can carry a pending gesture forcedViewportScan into a new view. */
function clearForcedViewportScan(reason) { forcedViewportScan = false; return reason; }
var pollTimer = null, pollGeneration = 0, lastFrame = 0, sweepPhase = 0;
var controlsOpen = false, wxTab = 'metar', station = '';
var banner = null;
var alertState = { seen: new Map(), primed: false, text: '', until: 0, hex: '' };
var acceptedAircraftScan = false;
var tiles = {};             /* url -> {img, ok, failed, t} */
var rainInfo = null, rainFetched = 0, radarCoverage = 0;
var wxRequestId = 0, metarRequestId = 0, reportGeneration = 0, reportRequestedAt = 0;
var wxSourceAt = 0, metarSourceAt = 0, wxSourceKey = '', metarSourceKey = '';
var wxGrid = null, wxGridKey = '', wxGridAt = 0, wxGridFailed = false;
var metars = null, metarKey = '', metarAt = 0, metarFailed = false, metarEmptyAt = null;
var panWeatherGeneration = 0, panWeatherPending = false;
var notice = '', photoViewport = null;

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
  var oldW = W, oldH = H;
  W = window.innerWidth; H = window.innerHeight;
  /* v32: while pinch-zoomed, #app is fitted to the visual viewport. */
  var shell = document && typeof document.getElementById === 'function' ? document.getElementById('app') : null;
  /* v34 PR #11 HOLD: a height-only #app override (landscape visible-bottom fit) sizes the canvas too. */
  if (shell && shell.style && (shell.style.width || shell.style.height) && shell.clientWidth > 0 && shell.clientHeight > 0) {
    W = shell.clientWidth; H = shell.clientHeight;
  }
  DPR = Math.min(window.devicePixelRatio || 1, 3);
  canvas.width = Math.round(W * DPR); canvas.height = Math.round(H * DPR);
  /* FC-78: keep the explicit CSS px size (pinch mapping and an auto-sized #app rely on it),
     but cap it in app.css to the viewport (max-width/max-height 100vw/100vh) so a size left
     over from the previous orientation cannot widen the iPhone page during rotation. */
  canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
  portrait = H > W;
  document.body.classList.toggle('portrait', portrait);
  document.body.classList.toggle('landscape', !portrait);
  if (typeof updateConnectionText === "function") updateConnectionText();
  if (downAt && (W !== oldW || H !== oldH)) finishMapGesture();
}
window.addEventListener('resize', layout);
window.addEventListener('orientationchange', function () { setTimeout(layout, 150); });

/* FC-78: iPhone Safari / home-screen PWA can keep a stale scroll offset or an automatic
   page zoom (visualViewport.scale > 1) across portrait <-> landscape rotations, which
   pushes the top bar off the top and clips Controls / RANGE on the right; repeated
   rotations compound it. After every orientation or viewport change, and again after
   iOS settles (rAF, 120 ms, 350 ms, 700 ms), clear scroll offsets, drop any stale inline
   canvas size, and if the page is zoomed or offset right after a rotation, reset the
   zoom by briefly applying maximum-scale=1 and then restoring the normal viewport meta
   (page zoom stays available for accessibility the rest of the time). */
(function orientationFramingRecovery() {
  if (!document || typeof document.querySelector !== 'function' || typeof window.addEventListener !== 'function') return;
  var timers = [], rotatedAt = -1e9, meta = document.querySelector('meta[name="viewport"]');
  var baseContent = meta ? meta.getAttribute('content') : '';
  var restoreTimer = null;
  function now() { return (window.performance && performance.now) ? performance.now() : Date.now(); }
  function resetZoom() {
    if (!meta || restoreTimer != null) return;
    meta.setAttribute('content', baseContent + ', maximum-scale=1');
    restoreTimer = setTimeout(function () { restoreTimer = null; meta.setAttribute('content', baseContent); }, 400);
  }
  function settle() {
    try {
      if (window.scrollX || window.scrollY) window.scrollTo(0, 0);
      var de = document.documentElement, b = document.body;
      if (de && (de.scrollTop || de.scrollLeft)) { de.scrollTop = 0; de.scrollLeft = 0; }
      if (b && (b.scrollTop || b.scrollLeft)) { b.scrollTop = 0; b.scrollLeft = 0; }
      var vv = window.visualViewport;
      if (vv && now() - rotatedAt < 2500 && ((vv.scale && vv.scale > 1.01) || vv.offsetLeft > 0.5 || vv.offsetTop > 0.5)) resetZoom();
      layout();
    } catch (e) {}
  }
  function schedule(rotated) {
    if (rotated) rotatedAt = now();
    for (var i = 0; i < timers.length; i++) clearTimeout(timers[i]);
    timers = [];
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(settle); else settle();
    var delays = rotated ? [120, 350, 700] : [150, 400];
    for (var j = 0; j < delays.length; j++) timers.push(setTimeout(settle, delays[j]));
  }
  window.addEventListener('orientationchange', function () { schedule(true); });
  if (window.screen && screen.orientation && screen.orientation.addEventListener) screen.orientation.addEventListener('change', function () { schedule(true); });
  window.addEventListener('resize', function () { schedule(false); });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', function () { schedule(false); });
  }
  window.addEventListener('pageshow', function () { schedule(false); });
})();

/* ---------------------------------------------------------------- networking */
function api(path, opts) {
  var o = opts || {};
  o.cache = 'no-store';
  return fetch(API + path, o).then(function (r) {
    if (r.status === 429) noteHostRateLimit(r);
    if (!r.ok && r.status !== 204) {
      var error = new Error('HTTP ' + r.status);
      error.status = r.status;
      error.retryAfter = r.headers && r.headers.get('Retry-After');
      throw error;
    }
    return r;
  });
}
// Bound one same-origin operation through headers AND body. The timer also
// settles legacy/mocked fetch implementations even if abort alone does not.
function boundedApi(workFn) {
  var controller = typeof AbortController === 'function' ? new AbortController() : null;
  var timer;
  var deadline = new Promise(function (_, reject) {
    timer = setTimeout(function () {
      reject(new Error('Request timed out'));
      if (controller) controller.abort();
    }, 15000);
  });
  var work;
  try { work = workFn(controller ? controller.signal : undefined); }
  catch (error) { work = Promise.reject(error); }
  return Promise.race([work, deadline]).finally(function () { clearTimeout(timer); });
}
function apiOperation(path, consume) {
  return boundedApi(function (signal) { return api(path, signal ? { signal: signal } : {}).then(consume); });
}
function apiJson(path) { return apiOperation(path, function (r) { return r.status === 204 ? null : r.json(); }); }

/* FC-77: the published apps.grok.bot host sits behind an edge request limiter that
   answers bursts with an HTML 429 + Retry-After. A cold 152 NM landscape open with WX on
   sent ~270-310 requests in ~15 s (72 satellite + parents, ~72 cloud and ~72 precip
   tiles, plus retries), and the edge began rejecting after ~50-110 requests: satellite
   tiles failed ("Satellite coverage incomplete (unavailable)"), retries kept the limit
   tripped, and /api/adsb could be rejected too ("Live feed retrying... Updated --").
   Only the hosted edge answers 429 with HTML; the relay's own 429 is JSON, so relay
   quota semantics are unchanged. While the edge hold lasts, new tile/weather requests
   wait and failed tiles retry when it ends instead of re-tripping the limiter. */
var hostEdgeHoldUntil = 0;
function hostedEdge() {
  try { return /(^|\.)apps\.grok\.bot$/.test(location.hostname); } catch (e) { return false; }
}
function noteHostRateLimit(r) {
  if (!hostedEdge()) return;
  var type = (r.headers && r.headers.get && r.headers.get('Content-Type')) || '';
  if (!/text\/html/i.test(type)) return;
  var raw = String((r.headers.get && r.headers.get('Retry-After')) || '').trim();
  var wait = /^\d{1,4}$/.test(raw) ? Number(raw) * 1000 : 8000;
  hostEdgeHoldUntil = Math.max(hostEdgeHoldUntil, Date.now() + clamp(wait, 1000, 30000) + 500);
}
function hostEdgeHeld(now) { return now < hostEdgeHoldUntil; }
var tileInFlight = 0, photoTileInFlight = 0, secTileInFlight = 0, tileDecodedBytes = 0;
var PHOTO_PRIMARY_SOURCE = 'arcgis-world-imagery';
var photoSource = PHOTO_PRIMARY_SOURCE, photoSourceFallbackAt = 0, PHOTO_SOURCE_RETRY_MS = 300000;
function activePhotoSource() {
  if (photoSource !== PHOTO_PRIMARY_SOURCE && photoSourceFallbackAt && Date.now() - photoSourceFallbackAt > PHOTO_SOURCE_RETRY_MS) {
    photoSource = PHOTO_PRIMARY_SOURCE; photoSourceFallbackAt = 0;
  }
  return photoSource;
}
var TILE_LIMIT = 24, TILE_TIMEOUT_MS = 8000, TILE_DECODED_LIMIT = 64 * 1024 * 1024;
function tile(url) {
  var now = Date.now(), t = tiles[url];
  if (t) t.usedAt = now;
  if (t && t.ok) {
    /* v33 follow-up: a fallback radar tile (HTTP max-age=90) that stays on screen
       must be requested again once it is older than 90 s; the old bitmap stays
       visible until the refreshed one decodes. */
    if (t.radarFallback && !t.loading && now - (t.loadedAt || 0) > RADAR_FALLBACK_REFRESH_MS &&
        now >= (t.refreshAt || 0) && tileInFlight < TILE_LIMIT && radarTileUrl(url) && radarHeaderFetchSupported()) {
      refreshRadarFallbackTile(url, t);
    }
    return t.img;
  }
  if (t && (t.loading || (t.failed && now < t.retryAt))) return null;
  var limit = TILE_LIMIT;
  /* FC-78: on the hosted edge, keep satellite bursts small so the edge limiter is not tripped.
     Count satellite tiles separately so radar/other tiles already in flight cannot starve them,
     while the shared TILE_LIMIT still bounds the total. */
  var hostedPhoto = typeof hostedEdge === 'function' && hostedEdge() && url.indexOf('/tiles/eox/') !== -1;
  var hostedSec = typeof hostedEdge === 'function' && hostedEdge() && url.indexOf('/tiles/sectional/') !== -1;
  if (hostedPhoto && photoTileInFlight >= Math.min(TILE_LIMIT, 6)) return null;
  if (hostedSec && secTileInFlight >= Math.min(TILE_LIMIT, 6)) return null;
  if (tileInFlight >= limit || (typeof hostEdgeHeld === 'function' && hostEdgeHeld(now))) return null;
  t = t || (tiles[url] = { tries: 0, usedAt: now });
  var img = new Image();
  t.img = img; t.ok = false; t.failed = false; t.loading = true; t.startedAt = now;
  t.radarFallback = false; t.objectUrl = null;
  tileInFlight++;
  if (hostedPhoto) photoTileInFlight++;
  if (hostedSec) secTileInFlight++;
  img.crossOrigin = 'anonymous';
  function finish(loaded, timedOut) {
    if (!t.loading || t.img !== img) return;
    clearTimeout(deadline);
    img.onload = img.onerror = null;
    tileInFlight--;
    if (hostedPhoto) photoTileInFlight = Math.max(0, photoTileInFlight - 1);
    if (hostedSec) secTileInFlight = Math.max(0, secTileInFlight - 1);
    t.loading = false;
    var bytes = img.naturalWidth * img.naturalHeight * 4;
    if (loaded && Number.isFinite(bytes) && bytes > 0 && bytes <= TILE_DECODED_LIMIT) {
      t.ok = true; t.tries = 0; t.bytes = bytes; tileDecodedBytes += bytes; t.loadedAt = Date.now();
      releaseTileObjectUrl(t); /* decoded bitmap no longer needs the blob: URL */
      pruneTiles();
      return;
    }
    t.img = null; t.failed = true;
    if (t.abort) { try { t.abort.abort(); } catch (e) { /* ignore */ } }
    t.abort = null;
    releaseTileObjectUrl(t);
    if (timedOut) {
      if (img.removeAttribute) img.removeAttribute('src');
      else img.src = '';
    }
    t.tries++;
    var wait = [3000, 6000, 12000, 12000, 12000][t.tries - 1] || 12000;
    /* Keep retrying failed visible tiles. Stopping after 5 tries left an edge
       column on a stretched parent ("Satellite: lower detail") after a transient failure. */
    t.retryAt = Date.now() + (t.tries >= 5 ? 15000 : wait);
    if (typeof hostEdgeHoldUntil === 'number' && t.retryAt < hostEdgeHoldUntil) t.retryAt = hostEdgeHoldUntil;
  }
  var deadline = setTimeout(function () { finish(false, true); }, TILE_TIMEOUT_MS);
  img.onload = function () { finish(true, false); };
  img.onerror = function () { finish(false, false); };
  if (radarTileUrl(url) && radarHeaderFetchSupported()) loadRadarTileViaFetch(url, t, img, finish);
  else if (url.indexOf('/tiles/eox/') !== -1 && photoTileFetchSupported()) loadPhotoTileViaFetch(url, t, img, finish);
  else if (typeof hostedEdge === 'function' && hostedEdge() && photoTileFetchSupported()) loadPhotoTileViaFetch(url, t, img, finish);
  else img.src = url;
  return null;
}
/* FC-77: on the hosted edge, satellite tiles load through fetch so an edge HTML 429 and
   its Retry-After are visible (an <img> error hides the status). The decoded bitmap is
   shown from a blob: URL that is revoked once it decodes, fails, times out, or is superseded. */
function photoTileFetchSupported() {
  return typeof fetch === 'function' && typeof Blob === 'function' && typeof URL === 'function' &&
    typeof URL.createObjectURL === 'function' && typeof URL.revokeObjectURL === 'function';
}
function loadPhotoTileViaFetch(url, t, img, finish) {
  var controller = typeof AbortController === 'function' ? new AbortController() : null;
  t.abort = controller;
  function current() { return t.loading && t.img === img; }
  var opts = { credentials: 'same-origin' };
  if (controller) opts.signal = controller.signal;
  var pending;
  try { pending = fetch(url, opts); } catch (e) { pending = Promise.reject(e); }
  Promise.resolve(pending).then(function (r) {
    if (!current()) return null;
    if (r && r.status === 429) noteHostRateLimit(r);
    if (!r || !r.ok) throw new Error('HTTP ' + (r && r.status));
    if (url.indexOf('/tiles/eox/') !== -1 && r.headers && typeof r.headers.get === 'function') {
      var tileSrc = r.headers.get('X-Tile-Source');
      if (tileSrc) {
        t.tileSource = tileSrc;
        if (tileSrc !== photoSource) {
          photoSource = tileSrc;
          photoSourceFallbackAt = tileSrc === PHOTO_PRIMARY_SOURCE ? 0 : Date.now();
        }
      }
    }
    return r.blob().then(function (blob) {
      if (!current()) return;
      if (!blob || !blob.size) throw new Error('Empty photo tile');
      var objectUrl = URL.createObjectURL(blob);
      t.objectUrl = objectUrl;
      img.src = objectUrl;
    });
  }).catch(function () {
    if (current()) finish(false, false);
  });
}
/* v31 final audit (Codex r4995446864): radar provenance must not depend on the
   browser's bounded resource-timing buffer (250 entries by default), which fills
   in long sessions on an iPad or desktop. Radar tiles are fetched, their real
   X-Radar-Fallback / X-Radar-Source response headers are read directly, and the
   decoded image is shown from a blob: URL that is revoked as soon as it decodes
   (or fails, times out, or is superseded), so nothing leaks. */
function radarTileUrl(url) { return typeof url === 'string' && url.indexOf('/tiles/rain/') !== -1; }
function radarHeaderFetchSupported() {
  return typeof fetch === 'function' && typeof Blob === 'function' && typeof URL === 'function' &&
    typeof URL.createObjectURL === 'function' && typeof URL.revokeObjectURL === 'function';
}
function releaseTileObjectUrl(t) {
  if (t && t.objectUrl) {
    try { URL.revokeObjectURL(t.objectUrl); } catch (e) { /* already released */ }
    t.objectUrl = null;
  }
}
function radarResponseIsFallback(headers) {
  if (!headers || typeof headers.get !== 'function') return false;
  var flag = headers.get('X-Radar-Fallback'), source = headers.get('X-Radar-Source') || '';
  return flag === '1' || /^(iem|noaa)-/i.test(source);
}
function loadRadarTileViaFetch(url, t, img, finish) {
  var controller = typeof AbortController === 'function' ? new AbortController() : null;
  t.abort = controller;
  function current() { return t.loading && t.img === img; }
  // Use the browser HTTP cache (RainViewer max-age=3600, fallback max-age=90); cached
  // responses keep their X-Radar-* headers, so fallback labelling still works.
  var opts = { credentials: 'same-origin' };
  if (controller) opts.signal = controller.signal;
  var pending;
  try { pending = fetch(url, opts); } catch (e) { pending = Promise.reject(e); }
  Promise.resolve(pending).then(function (r) {
    if (!current()) return null;
    if (!r || !r.ok) throw new Error('HTTP ' + (r && r.status));
    var fallback = radarResponseIsFallback(r.headers);
    return r.blob().then(function (blob) {
      if (!current()) return;
      if (!blob || !blob.size) throw new Error('Empty radar tile');
      t.radarFallback = fallback;
      var objectUrl = URL.createObjectURL(blob);
      t.objectUrl = objectUrl;
      img.src = objectUrl;
    });
  }).catch(function () {
    if (current()) finish(false, false);
  });
}
var RADAR_FALLBACK_REFRESH_MS = 90000;
function refreshRadarFallbackTile(url, t) {
  var img = new Image(), oldBytes = t.bytes || 0;
  t.loading = true; t.refreshing = true; t.refreshAt = Date.now() + RADAR_FALLBACK_REFRESH_MS;
  tileInFlight++;
  img.crossOrigin = 'anonymous';
  function done(loaded) {
    if (!t.loading || t.refreshImg !== img) return;
    clearTimeout(timer);
    img.onload = img.onerror = null;
    tileInFlight--;
    t.loading = false; t.refreshing = false; t.refreshImg = null;
    var bytes = img.naturalWidth * img.naturalHeight * 4;
    if (loaded && Number.isFinite(bytes) && bytes > 0 && bytes <= TILE_DECODED_LIMIT) {
      t.img = img; tileDecodedBytes += bytes - oldBytes; t.bytes = bytes; t.loadedAt = Date.now();
      if (t.refreshFallback !== null && t.refreshFallback !== undefined) t.radarFallback = t.refreshFallback;
    }
    t.abort = null;
    releaseTileObjectUrl(t);
    pruneTiles();
  }
  var timer = setTimeout(function () { if (t.abort) { try { t.abort.abort(); } catch (e) { /* ignore */ } } done(false); }, TILE_TIMEOUT_MS);
  img.onload = function () { done(true); };
  img.onerror = function () { done(false); };
  t.refreshImg = img;
  t.refreshFallback = null;
  var controller = typeof AbortController === 'function' ? new AbortController() : null;
  t.abort = controller;
  var opts = { credentials: 'same-origin' };
  if (controller) opts.signal = controller.signal;
  var pending;
  try { pending = fetch(url, opts); } catch (e) { pending = Promise.reject(e); }
  Promise.resolve(pending).then(function (r) {
    if (!t.loading || t.refreshImg !== img) return null;
    if (!r || !r.ok) throw new Error('HTTP ' + (r && r.status));
    var fallback = radarResponseIsFallback(r.headers);
    return r.blob().then(function (blob) {
      if (!t.loading || t.refreshImg !== img) return;
      if (!blob || !blob.size) throw new Error('Empty radar tile');
      t.refreshFallback = fallback;
      var objectUrl = URL.createObjectURL(blob);
      t.objectUrl = objectUrl;
      img.src = objectUrl;
    });
  }).catch(function () { done(false); });
}
function releaseAbandonedTiles() {
  var now = Date.now();
  Object.keys(tiles).forEach(function (url) {
    var t = tiles[url];
    if (!t.loading || t.refreshing || !t.startedAt || now - t.startedAt < TILE_TIMEOUT_MS) return;
    var img = t.img;
    t.loading = false;
    tileInFlight = Math.max(0, tileInFlight - 1);
    if (url.indexOf('/tiles/eox/') !== -1 && typeof hostedEdge === 'function' && hostedEdge()) photoTileInFlight = Math.max(0, photoTileInFlight - 1);
    if (url.indexOf('/tiles/sectional/') !== -1 && typeof hostedEdge === 'function' && hostedEdge()) secTileInFlight = Math.max(0, secTileInFlight - 1);
    if (img) { img.onload = img.onerror = null; if (img.removeAttribute) img.removeAttribute('src'); }
    if (t.abort) { try { t.abort.abort(); } catch (e) { /* ignore */ } }
    t.abort = null;
    releaseTileObjectUrl(t);
    t.img = null; t.failed = true; t.retryAt = 0;
  });
}
function resetTileRetries() {
  Object.keys(tiles).forEach(function (url) {
    var t = tiles[url];
    if (t.failed) { t.tries = 0; t.retryAt = 0; }
  });
}
function pruneTiles() {
  var keys = Object.keys(tiles);
  if (keys.length <= 900 && tileDecodedBytes <= TILE_DECODED_LIMIT) return;
  keys.sort(function (a, b) { return tiles[a].usedAt - tiles[b].usedAt; });
  var count = keys.length, maxCount = count > 900 ? 750 : 900;
  for (var i = 0; i < keys.length && (count > maxCount || tileDecodedBytes > TILE_DECODED_LIMIT); i++) {
    var key = keys[i], t = tiles[key];
    if (t.loading) continue;
    tileDecodedBytes -= t.bytes || 0;
    releaseTileObjectUrl(t);
    delete tiles[key]; count--;
  }
}
setInterval(pruneTiles, 15000);

/* v35: DPR-aware tile zoom. Pick the smallest zoom whose native pixels are at least
   the device pixels on screen (ceil), so Retina iPhones never show upscaled tiles
   while a sharper native level exists; only the source max zoom can force upscaling. */
function idealTileZoom() { return Math.log(scale() * DPR / 256) / Math.LN2; }
function tileZoomFor(minZ, maxZ) { return clamp(Math.ceil(idealTileZoom() - 0.02), minZ, maxZ); }
function tileOverzoom(z) { return Math.pow(2, idealTileZoom() - z); }
/* Draw a slippy tile layer covering the screen. urlFn(z, x, y). */
function drawTileLayer(kind, urlFn, minZ, maxZ, alpha, filter) {
  var sc = scale();
  var hosted = typeof hostedEdge === 'function' && hostedEdge();
  var z;
  if (kind === 'sec') {
    var secDpr = Math.min(DPR, 2);
    z = clamp(Math.ceil(Math.log(sc * secDpr / 256) / Math.LN2 - 0.02), minZ, maxZ);
    if (DPR > secDpr) {
      var sharpSecZ = clamp(Math.ceil(Math.log(sc * DPR / 256) / Math.LN2 - 0.02), minZ, maxZ);
      if (sharpSecZ > z) {
        var sharpSecN = Math.pow(2, sharpSecZ), sharpSecSize = sc / sharpSecN;
        var sharpSecCx = mercX(view.lon) * sharpSecN, sharpSecCy = mercY(view.lat) * sharpSecN;
        var sharpSecCols = Math.floor(sharpSecCx + W / (2 * sharpSecSize)) - Math.floor(sharpSecCx - W / (2 * sharpSecSize)) + 1;
        var sharpSecRows = Math.floor(sharpSecCy + H / (2 * sharpSecSize)) - Math.floor(sharpSecCy - H / (2 * sharpSecSize)) + 1;
        if (sharpSecCols * sharpSecRows <= (hosted ? 32 : 112)) z = sharpSecZ;
      }
    }
  } else {
    z = tileZoomFor(minZ, maxZ);
  }
  var n = Math.pow(2, z), size = sc / n; /* CSS px per tile */
  var cx = mercX(view.lon) * n, cy = mercY(view.lat) * n;
  var x0 = Math.floor(cx - (W / 2) / size), x1 = Math.floor(cx + (W / 2) / size);
  var y0 = Math.max(0, Math.floor(cy - (H / 2) / size)), y1 = Math.min(n - 1, Math.floor(cy + (H / 2) / size));
  /* FC-84: keep hosted-edge Sectional bursts under the apps.grok.bot rate limiter at every
     range (<= 48 tiles below 100 NM, <= 32 at 100+ NM) so 6 NM stays at full z12 while
     mid-range views (10-56 NM) never fire 90-160 tile bursts that trip HTTP 429. */
  if (kind === 'sec' && hosted) {
    var secBudget = S.range >= 1000 ? 32 : 48;
    while (z > minZ && (x1 - x0 + 1) * (y1 - y0 + 1) > secBudget) {
      z -= 1;
      n = Math.pow(2, z); size = sc / n;
      cx = mercX(view.lon) * n; cy = mercY(view.lat) * n;
      x0 = Math.floor(cx - (W / 2) / size); x1 = Math.floor(cx + (W / 2) / size);
      y0 = Math.max(0, Math.floor(cy - (H / 2) / size)); y1 = Math.min(n - 1, Math.floor(cy + (H / 2) / size));
    }
  }
  ctx.save();
  ctx.globalAlpha = alpha;
  if (filter) ctx.filter = filter;
  if (kind === 'sec') {
    ctx.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
  }
  /* v31 polish: translucent raster layers (radar, night lights, sectional)
     snap tile edges to device pixels and no longer overdraw by 0.6 px, so
     neighbouring tiles meet without darker/lighter seam lines. */
  var snap = function (v) { return Math.round(v * DPR) / DPR; };
  var cells = [];
  for (var ty = y0; ty <= y1; ty++) {
    for (var tx = x0; tx <= x1; tx++) {
      cells.push({ tx: tx, ty: ty, d: Math.pow(tx + 0.5 - cx, 2) + Math.pow(ty + 0.5 - cy, 2) });
    }
  }
  if (kind === 'sec') {
    cells.sort(function (a, b) { return a.d - b.d; });
    var preview = !!(pinch && pinch.changed);
    var prepared = [], allExactReady = true, missing = 0, total = cells.length;
    for (var ci = 0; ci < cells.length; ci++) {
      var tx = cells[ci].tx, ty = cells[ci].ty;
      var wx = ((tx % n) + n) % n;
      var u = urlFn(z, wx, ty);
      var img;
      if (preview) {
        var ct = tiles[u];
        img = ct && ct.ok ? (ct.usedAt = Date.now(), ct.img) : null;
      } else {
        img = tile(u);
      }
      if (!img) { allExactReady = false; missing++; }
      var sx0 = W / 2 + (tx - cx) * size, sy0 = H / 2 + (ty - cy) * size;
      var sx = snap(sx0), sy = snap(sy0), sw = snap(sx0 + size) - sx, sh = snap(sy0 + size) - sy;
      prepared.push({ wx: wx, ty: ty, sx: sx, sy: sy, sw: sw, sh: sh, img: img });
    }
    var uniformFallbackZ = null;
    if (!allExactReady && prepared.length > 0) {
      for (var candZ = z - 1; candZ >= minZ; candZ--) {
        var candF = Math.pow(2, z - candZ);
        var coversAll = true;
        for (var pi = 0; pi < prepared.length; pi++) {
          var pit = prepared[pi];
          var pt = tiles[urlFn(candZ, Math.floor(pit.wx / candF), Math.floor(pit.ty / candF))];
          if (!(pt && pt.ok && pt.img)) { coversAll = false; break; }
        }
        if (coversAll) { uniformFallbackZ = candZ; break; }
      }
    }
    if (allExactReady) {
      for (var ei = 0; ei < prepared.length; ei++) {
        var eit = prepared[ei];
        ctx.drawImage(eit.img, eit.sx, eit.sy, eit.sw, eit.sh);
      }
    } else if (uniformFallbackZ !== null) {
      var uf = Math.pow(2, z - uniformFallbackZ);
      var nowU = Date.now();
      for (var ui = 0; ui < prepared.length; ui++) {
        var uit = prepared[ui];
        var upt = tiles[urlFn(uniformFallbackZ, Math.floor(uit.wx / uf), Math.floor(uit.ty / uf))];
        upt.usedAt = nowU;
        var upimg = upt.img;
        var uiw = upimg.naturalWidth || upimg.width || 256, uih = upimg.naturalHeight || upimg.height || 256;
        ctx.drawImage(upimg, (uit.wx % uf) / uf * uiw, (uit.ty % uf) / uf * uih, uiw / uf, uih / uf, uit.sx, uit.sy, uit.sw, uit.sh);
      }
    } else {
      for (var ri = 0; ri < prepared.length; ri++) {
        var rit = prepared[ri];
        if (rit.img) { ctx.drawImage(rit.img, rit.sx, rit.sy, rit.sw, rit.sh); continue; }
        for (var up = 1; up <= 3; up++) {
          if (z - up < minZ) break;
          var f = Math.pow(2, up);
          var purl = urlFn(z - up, Math.floor(rit.wx / f), Math.floor(rit.ty / f));
          var pt2 = tiles[purl];
          var pimg = pt2 && pt2.ok ? pt2.img : null;
          if (pimg) {
            pt2.usedAt = Date.now();
            var piw = pimg.naturalWidth || pimg.width || 256, pih = pimg.naturalHeight || pimg.height || 256;
            ctx.drawImage(pimg, (rit.wx % f) / f * piw, (rit.ty % f) / f * pih, piw / f, pih / f, rit.sx, rit.sy, rit.sw, rit.sh);
            break;
          }
        }
      }
    }
    ctx.restore();
    return total ? 1 - missing / total : 1;
  }
  var missing = 0, total = 0;
  for (var ci = 0; ci < cells.length; ci++) {
    var tx = cells[ci].tx, ty = cells[ci].ty;
    var wx = ((tx % n) + n) % n;
    total++;
    var u = urlFn(z, wx, ty);
    var img = tile(u);
    if (img && kind === 'rain' && radarTileIsFallback(u, img)) radarFallback = true;
    var sx0 = W / 2 + (tx - cx) * size, sy0 = H / 2 + (ty - cy) * size;
    var sx = snap(sx0), sy = snap(sy0), sw = snap(sx0 + size) - sx, sh = snap(sy0 + size) - sy;
    if (img) ctx.drawImage(img, sx, sy, sw, sh);
    else {
      missing++;
      /* Fall back only to an already-cached parent within [minZ, z-1]; never fire extra HTTP
         requests for lower zooms (especially z < minZ which are guaranteed 404s on Sectional). */
      for (var up = 1; up <= 3; up++) {
        if (z - up < minZ) break;
        var f = Math.pow(2, up);
        var purl = urlFn(z - up, Math.floor(wx / f), Math.floor(ty / f));
        var pt = tiles[purl];
        var pimg = pt && pt.ok ? pt.img : null;
        if (pimg) {
          pt.usedAt = Date.now();
          if (kind === 'rain' && radarTileIsFallback(purl, pimg)) radarFallback = true;
          var piw2 = pimg.naturalWidth || pimg.width || 256, pih2 = pimg.naturalHeight || pimg.height || 256;
          var ox = (wx % f) / f * piw2, oy = (ty % f) / f * pih2;
          ctx.drawImage(pimg, ox, oy, piw2 / f, pih2 / f, sx, sy, sw, sh);
          break;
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
/* ?v=esri1: cache-bust so devices holding the old 1 h EOX-primary photo tiles load Esri World Imagery now. */
function eoxTileUrl(z, x, y, src) {
  var s = src || activePhotoSource();
  var base = API + '/tiles/eox/' + z + '/' + y + '/' + x + '.jpg?v=esri1';
  return s && s !== PHOTO_PRIMARY_SOURCE ? base + '&src=' + encodeURIComponent(s) : base;
}
function loadedPhoto(z, x, y, src) {
  var s = src || activePhotoSource();
  var t = tiles[eoxTileUrl(z, x, y, s)];
  if (!t || !t.ok) return null;
  if (t.tileSource && t.tileSource !== s) return null;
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
function photoLoading(url) {
  /* A tile not yet started is queued (still loading) when the in-flight limit that applies
     to it is reached, or while the hosted edge hold defers new requests. A failed tile that
     is waiting to retry is not loading, so a real failure still reports lower detail. */
  if (!tiles[url]) {
    if (typeof hostEdgeHeld === 'function' && hostEdgeHeld(Date.now())) return true;
    if (tileInFlight >= TILE_LIMIT) return true;
    return typeof hostedEdge === 'function' && hostedEdge() && url.indexOf('/tiles/eox/') !== -1 &&
      photoTileInFlight >= Math.min(TILE_LIMIT, 6);
  }
  if (tiles[url].loading) return true;
  return !!(tiles[url].failed && typeof hostEdgeHeld === 'function' && hostEdgeHeld(Date.now()));
}
function drawPhotoLayer() {
  var minZ = 2, maxZ = 19, sc = scale(); /* Esri World Imagery serves native tiles through z19, so close zoom stays sharp */
  var hosted = typeof hostedEdge === 'function' && hostedEdge();
  /* FC-84: when FAA Sectional covers the map at full opacity (not Photo mode and not faded
     out at extreme zoom), the satellite underlay is only for transparent voids and 15%
     bleed-through; on the hosted edge keep it lightweight (<= 12 tiles, no redundant coarse
     fetch) so Sectional + underlay never double-burst the apps.grok.bot rate limiter. */
  var secUnderlayHosted = hosted && !!(S.layers & 32) && !S.photo && sectionalDetailFade() >= 0.99;
  /* Cap the photo tile DPR at 2x: a 3x iPhone otherwise asks for ~3-4x more tiles per view,
     which queued behind the download limit and left the lower rows as stretched fallbacks. */
  var photoDpr = Math.min(DPR, 2);
  if (secUnderlayHosted) photoDpr = 1;
  var requestedZ = Math.ceil(Math.log(sc * photoDpr / 256) / Math.LN2 - 0.02);
  /* Use the full device DPR when the sharper zoom still fits a modest tile budget
     (about 45-50 NM on a 3x iPhone). Keep the 2x cap at close zoom, where the
     sharper level would request ~128-200 tiles and stall edge rows. */
  if (!secUnderlayHosted && DPR > photoDpr) {
    var sharpRequestedZ = Math.ceil(Math.log(sc * DPR / 256) / Math.LN2 - 0.02);
    if (sharpRequestedZ > requestedZ) {
      var sharpZ = clamp(sharpRequestedZ, minZ, maxZ);
      var sharpN = Math.pow(2, sharpZ), sharpSize = sc / sharpN;
      var sharpCx = mercX(view.lon) * sharpN, sharpCy = mercY(view.lat) * sharpN;
      var sharpCols = Math.floor(sharpCx + W / (2 * sharpSize)) - Math.floor(sharpCx - W / (2 * sharpSize)) + 1;
      var sharpRows = Math.floor(sharpCy + H / (2 * sharpSize)) - Math.floor(sharpCy - H / (2 * sharpSize)) + 1;
      if (sharpCols * sharpRows <= 112 && (!hosted || sharpCols * sharpRows <= 32)) {
        photoDpr = DPR;
        requestedZ = sharpRequestedZ;
      }
    }
  }
  var z = clamp(requestedZ, minZ, maxZ);
  var n = Math.pow(2, z), size = sc / n;
  var cx = mercX(view.lon) * n, cy = mercY(view.lat) * n;
  var x0 = Math.floor(cx - W / (2 * size)), x1 = Math.floor(cx + W / (2 * size));
  var y0 = Math.floor(cy - H / (2 * size)), y1 = Math.floor(cy + H / (2 * size));
  /* FC-78 / FC-84: on the hosted edge, keep satellite requests under the edge limiter at
     every range (<= 12 tiles as Sectional underlay, <= 32 at 100+ NM, <= 48 in close Photo
     mode) so panning/zooming on a 3x phone never trips HTTP 429 or delays ADS-B rescans. */
  if (hosted) {
    var photoBudget = secUnderlayHosted ? 12 : (S.range >= 1000 ? 32 : 48);
    while (z > minZ && (x1 - x0 + 1) * (y1 - y0 + 1) > photoBudget) {
      z -= 1;
      n = Math.pow(2, z); size = sc / n;
      cx = mercX(view.lon) * n; cy = mercY(view.lat) * n;
      x0 = Math.floor(cx - W / (2 * size)); x1 = Math.floor(cx + W / (2 * size));
      y0 = Math.floor(cy - H / (2 * size)); y1 = Math.floor(cy + H / (2 * size));
    }
  }
  var coverage = { missing: 0, lower: 0, ready: 0, loading: false, lowerLoading: false, detailLimited: requestedZ > maxZ };
  var preview = pinch && pinch.changed;
  /* Request visible tiles center-outward so the middle of the map sharpens first. */
  var visible = [];
  for (var ty = y0; ty <= y1; ty++) {
    for (var tx = x0; tx <= x1; tx++) {
      var sx = W / 2 + (tx - cx) * size, sy = H / 2 + (ty - cy) * size;
      var rect = photoRect(sx, sy, size);
      if (!rect.area) continue;
      visible.push({ tx: tx, ty: ty, sx: sx, sy: sy, rect: rect, d: Math.pow(tx + 0.5 - cx, 2) + Math.pow(ty + 0.5 - cy, 2) });
    }
  }
  visible.sort(function (a, b) { return a.d - b.d; });
  var src = activePhotoSource();
  var inRange = [], allExactReady = true, anyExactFailed = false;
  for (var vi = 0; vi < visible.length; vi++) {
    var cell = visible[vi], tx = cell.tx, ty = cell.ty, rect = cell.rect;
    if (ty < 0 || ty >= n) { coverage.missing += rect.area; continue; }
    var wx = ((tx % n) + n) % n;
    var exact = loadedPhoto(z, wx, ty, src);
    var exactUrl = eoxTileUrl(z, wx, ty, src);
    var coarseUrl = null;
    if (!exact) {
      allExactReady = false;
      if (tiles[exactUrl] && tiles[exactUrl].failed && !photoLoading(exactUrl)) anyExactFailed = true;
      var hasParent = false, pf = 1;
      for (var pz = z - 1; pz >= minZ; pz--) {
        pf *= 2;
        if (loadedPhoto(pz, Math.floor(wx / pf), Math.floor(ty / pf), src)) { hasParent = true; break; }
      }
      if (!preview) {
        if (!hasParent && z > minZ && !secUnderlayHosted) {
          var coarseZ = Math.max(minZ, z - 2);
          while (true) {
            var k = Math.pow(2, z - coarseZ);
            coarseUrl = eoxTileUrl(coarseZ, Math.floor(wx / k), Math.floor(ty / k), src);
            if (coarseZ <= minZ || !tiles[coarseUrl] || !tiles[coarseUrl].failed) break;
            coarseZ--;
          }
          tile(coarseUrl);
        }
        tile(exactUrl);
      }
    }
    inRange.push({ cell: cell, wx: wx, ty: ty, exact: exact, exactUrl: exactUrl, coarseUrl: coarseUrl });
  }
  var uniformFallbackZ = null;
  if (!allExactReady && inRange.length > 0) {
    for (var candZ = z - 1; candZ >= minZ; candZ--) {
      var candFactor = Math.pow(2, z - candZ);
      var coversAll = true;
      for (var ci = 0; ci < inRange.length; ci++) {
        var it = inRange[ci];
        if (!loadedPhoto(candZ, Math.floor(it.wx / candFactor), Math.floor(it.ty / candFactor), src)) {
          coversAll = false; break;
        }
      }
      if (coversAll) { uniformFallbackZ = candZ; break; }
    }
  }
  if (allExactReady) {
    for (var i = 0; i < inRange.length; i++) {
      drawPhotoImage(inRange[i].exact, inRange[i].cell.rect);
      coverage.ready += inRange[i].cell.rect.area;
    }
    return coverage;
  }
  if (uniformFallbackZ !== null) {
    var uf = Math.pow(2, z - uniformFallbackZ);
    for (var ui = 0; ui < inRange.length; ui++) {
      var uit = inRange[ui], urect = uit.cell.rect;
      var pimg = loadedPhoto(uniformFallbackZ, Math.floor(uit.wx / uf), Math.floor(uit.ty / uf), src);
      var iw = pimg.naturalWidth || pimg.width, ih = pimg.naturalHeight || pimg.height;
      if (iw > 0 && ih > 0) {
        drawPhotoImage(pimg, urect, { x: (uit.wx % uf) * iw / uf, y: (uit.ty % uf) * ih / uf,
          w: iw / uf, h: ih / uf });
        coverage.lower += urect.area;
        if (!uit.exact && photoLoading(uit.exactUrl)) coverage.lowerLoading = true;
      } else {
        coverage.missing += urect.area;
      }
    }
    if (!anyExactFailed && coverage.lower > 0) coverage.lowerLoading = true;
    return coverage;
  }
  for (var ri = 0; ri < inRange.length; ri++) {
    var rit = inRange[ri], rrect = rit.cell.rect;
    if (rit.exact) { drawPhotoImage(rit.exact, rrect); coverage.ready += rrect.area; continue; }
    var parent = null, factor = 1;
    for (var fpz = z - 1; fpz >= minZ; fpz--) {
      factor *= 2;
      parent = loadedPhoto(fpz, Math.floor(rit.wx / factor), Math.floor(rit.ty / factor), src);
      if (parent) break;
    }
    if (parent) {
      var piw = parent.naturalWidth || parent.width, pih = parent.naturalHeight || parent.height;
      if (piw > 0 && pih > 0) {
        drawPhotoImage(parent, rrect, { x: (rit.wx % factor) * piw / factor, y: (rit.ty % factor) * pih / factor,
          w: piw / factor, h: pih / factor });
        coverage.lower += rrect.area;
        if (photoLoading(rit.exactUrl)) coverage.lowerLoading = true;
        continue;
      }
    }
    var missingBefore = coverage.missing;
    if (z === maxZ) coverage.missing += rrect.area;
    else drawCachedPhotoChildren(z, rit.wx, rit.ty, rit.cell.sx, rit.cell.sy, size, Math.min(maxZ, z + 2), coverage);
    if (coverage.missing > missingBefore && (photoLoading(rit.exactUrl) || (rit.coarseUrl && photoLoading(rit.coarseUrl)))) {
      coverage.loading = true;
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
  var searched = lastAircraftCoverage;
  var confirmed = searched && Number.isFinite(searched.lat) && Number.isFinite(searched.lon) &&
      Number.isFinite(searched.radius) && searched.radius > 0;
  /* v34: judge coverage by the map centre, not the farthest viewport corner. On wide
     landscape screens the corner radius exceeds the 250 NM API cap, so a corner test
     showed "not scanned" while the centre and dozens of live aircraft were scanned. */
  if (confirmed && haversineNm(view.lat, view.lon, searched.lat, searched.lon) <= searched.radius) return '';
  var pending = viewportAircraftRequest;
  if (pending && pending.ticket === pollGeneration && !mapGestureInProgress() &&
      haversineNm(view.lat, view.lon, pending.lat, pending.lon) <= pending.radius) return 'Updating aircraft here…';
  if (forcedViewportScan && hostEdgeHeld(Date.now()) && !mapGestureInProgress()) return 'Updating aircraft here…';
  return confirmed ? 'Outside last ADS-B search: not scanned' : 'ADS-B coverage not confirmed';
}
function updateCoverageReadout() {
  var parts = [];
  /* v35 review: chart mode also draws the satellite base under the Sectional, so report its gaps too. */
  var satelliteBase = S.photo || !!(S.layers & 32);
  if (satelliteBase && photoViewport && photoViewport.missing > 0) {
    parts.push(photoViewport.loading ? 'Satellite coverage incomplete (loading)' : 'Satellite coverage incomplete (unavailable)');
  } else if (satelliteBase && photoViewport && photoViewport.lower > 0 && !photoViewport.lowerLoading) parts.push('Satellite: lower detail');
  else if (satelliteBase && photoViewport && photoViewport.detailLimited) parts.push('Satellite detail limit');
  /* v35 Qodex PR #13: say so whenever the selected Sectional is suppressed at high overzoom. */
  if ((S.layers & 32) && sectionalFade <= 0.01) parts.push('Sectional hidden: zoom limit (satellite shown)');
  var traffic = trafficCoverageNotice();
  if (traffic) parts.push(traffic);
  var label = $('map-coverage');
  if (label.textContent !== parts.join(' · ')) label.textContent = parts.join(' · ');
  show(label, parts.length > 0);
  if (typeof syncHudRepaint === 'function') syncHudRepaint();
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
function drawSymbol(c, sym, x, y, span, track, color, selectedRing, heavy, wideT) {
  var unknown = track === null || track === undefined || isNaN(track);
  var wt = wideT > 0 ? clamp(wideT, 0, 1) : 0;
  var outlineColor = heavy ? '#1a0018' : (wt > 0 ? 'rgba(15,23,42,' + (1 - 0.48 * wt).toFixed(2) + ')' : '#000');
  if (selectedRing) {
    c.beginPath(); c.arc(x, y, span / 2 + 4, 0, 2 * Math.PI);
    c.strokeStyle = color; c.lineWidth = 2; c.stroke();
  }
  c.save();
  c.translate(x, y);
  c.rotate(unknown ? 0 : track * D2R);
  if (sym <= 3) {
    var s = sym === 1 ? Math.max(7, span * 0.7) : sym === 3 ? span * 1.3 : span;
    var halo = heavy ? 1.28 : (1.12 - 0.07 * wt);
    planePath(c, s * halo); c.fillStyle = outlineColor; c.fill();
    if (heavy) { c.lineWidth = 3; c.strokeStyle = '#0b1020'; c.stroke(); }
    planePath(c, s); c.fillStyle = color; c.fill();
  } else {
    c.lineJoin = 'round'; c.lineCap = 'round';
    if (sym === 5) {
      var halo5 = heavy ? 1.32 : (1.18 - 0.10 * wt);
      shapePath(c, sym, span * halo5); c.strokeStyle = heavy ? '#0b1020' : outlineColor; c.lineWidth = heavy ? 7 : (5 - 2.2 * wt); c.stroke();
      shapePath(c, sym, span); c.strokeStyle = color; c.lineWidth = heavy ? 3.5 : (2.5 - 0.6 * wt); c.stroke();
    } else {
      var haloS = heavy ? 1.32 : (1.18 - 0.10 * wt);
      shapePath(c, sym, span * haloS); c.fillStyle = outlineColor; c.fill();
      if (sym === 7 || heavy) { c.strokeStyle = heavy ? '#0b1020' : outlineColor; c.lineWidth = heavy ? 4 : (4 - 1.6 * wt); c.stroke(); }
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
function currentSquawk(a, now) {
  var at = a.messageTimes && a.messageTimes.squawk;
  return Number.isFinite(at) && now - at <= 30000 ? a.squawk : null;
}
function currentEmergency(a, now) {
  if (liveAircraftStale(a, now)) return null;
  var declaredAt = a.messageTimes && a.messageTimes.emergency;
  return squawkEmergency(currentSquawk(a, now)) ||
    (Number.isFinite(declaredAt) && now - declaredAt <= 30000 && a.emergFlag ? 'declared' : null);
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
var newestAircraftStamp = Object.create(null), lastAircraftScanEmpty = false;
var aircraftRetryAt = 0;
function aircraftSource(response) {
  var raw = response.headers && response.headers.get('X-Flight-Aircraft-Source');
  return raw === 'adsb.lol' || raw === 'airplanes.live' || raw === 'adsb.fi' ? raw : 'Aircraft feed';
}
var AIRCRAFT_MAX_AGE_MS = 60000;
var AIRCRAFT_MISS_GRACE_MS = 12000;
var AIRCRAFT_MISS_SCANS = 2;
function aircraftScansHeldOrFailing(now) {
  return (!feedOk && feedFails > 0) ||
    hostEdgeHeld(now) ||
    now < adsbHardHoldUntil ||
    now < adsbRetryUntil ||
    now < aircraftRetryAt;
}
function liveAircraftStale(a, now) {
  return positionStale(a, now) || (!feedOk && feedFails > 0);
}
function expireLiveAircraft(now) {
  var changed = false;
  var held = aircraftScansHeldOrFailing(now);
  for (var h in aircraft) {
    if (h === followHex) continue;
    var a = aircraft[h];
    if (now - a.seenAt > AIRCRAFT_MAX_AGE_MS) {
      delete aircraft[h]; changed = true;
    } else if (!held && a.missing && a.missedSince && now - a.missedSince >= AIRCRAFT_MISS_GRACE_MS) {
      delete aircraft[h]; changed = true;
    }
  }
  markFollowedIdentityStale(now);
  if (changed) {
    order = Object.keys(aircraft);
    if (selected && !aircraft[selected]) selectAircraft('');
  }
}
/* v33 HOLD: a followed aircraft is retained after it drops from the feed. If its
   track has been lost for more than 60 s, its callsign identity is no longer
   current: clear it and mark it stale so a later position for the same hex that
   carries no flight/callsign cannot revive the old commercial route. */
function markFollowedIdentityStale(now) {
  var a = followHex ? aircraft[followHex] : null;
  if (!a || !Number.isFinite(a.seenAt) || now - a.seenAt <= 60000) return;
  a.callsignStale = true;
  a.callsign = '';
  if (a.messageTimes) a.messageTimes.call = undefined;
}
function applyAircraftMessage(a, r, at) {
  if (!Number.isFinite(at)) return;
  var times = a.messageTimes || (a.messageTimes = Object.create(null));
  function field(key, valid, update) {
    if (valid && (!Number.isFinite(times[key]) || at > times[key])) {
      times[key] = at; update();
    }
  }
  field('call', typeof r.flight === 'string' && r.flight.length <= 16,
    function () { a.callsign = r.flight.trim(); });
  field('ground', r.alt_baro === 'ground' || Number.isFinite(r.alt_baro), function () {
    a.ground = r.alt_baro === 'ground'; a.altKnown = Number.isFinite(r.alt_baro);
    a.alt = a.altKnown ? r.alt_baro : 0;
    a.altGeom = Number.isFinite(r.alt_geom) ? r.alt_geom : null;
  });
  field('squawk', typeof r.squawk === 'string' && /^[0-7]{4}$/.test(r.squawk),
    function () { a.squawk = r.squawk; });
  field('emergency', typeof r.emergency === 'string' &&
    /^(none|general|lifeguard|minfuel|nordo|unlawful|downed|reserved)$/.test(r.emergency),
    function () { a.emergFlag = r.emergency !== 'none'; });
  a.emergency = !!squawkEmergency(a.squawk) || !!a.emergFlag;
}
function ingest(list, prov, now, sourceLagMs, coverage, obsolete) {
  var seen = {}, restricted = new Set();
  list.forEach(function (row) {
    if (!row || typeof row.hex !== 'string' || !/^~?[0-9a-f]{6}$/i.test(row.hex) ||
        !aircraftPrivacyRestricted(row)) return;
    var id = row.hex.toLowerCase(), prior = aircraft[id];
    restricted.add(id);
    if (prior) {
      prior.detailRestricted = true;
      prior.callsign = prior.reg = '';
    }
  });
  if (obsolete) {
    if (!replay && selected && restricted.has(selected)) renderDetail();
    return;
  }
  acceptedAircraftScan = true;
  provider = prov;
  lastSourceLagMs = sourceLagMs || 0;
  for (var i = 0; i < list.length; i++) {
    var r = list[i];
    if (!r || typeof r.hex !== 'string' || !/^~?[a-f0-9]{6}$/i.test(r.hex)) continue;
    var hex = r.hex.toLowerCase(), a = aircraft[hex];
    var msgAge = Number.isFinite(r.seen) && r.seen >= 0 ? r.seen * 1000 + lastSourceLagMs : Infinity;
    var msgAt = msgAge <= 30000 ? now - msgAge : null;
    if (a) {
      applyAircraftMessage(a, r, msgAt);
      if (restricted.has(hex) || replayHistory.identityHeld(hex, now)) a.callsign = '';
      /* v34 Codex HOLD: a followed hex reacquired without a callsign is marked stale.
         When a later row carries a fresh permitted callsign that was accepted, clear
         the stale flag even if its position is unchanged (seen_pos older than the
         stored position), so the route lookup re-enables. */
      /* v34 PR #11 HOLD: independent of follow mode (Follow may have been stopped
         after the callsign-less reacquisition). */
      if (a.callsignStale && msgAt !== null &&
          typeof r.flight === 'string' && r.flight.trim() && a.callsign === r.flight.trim() &&
          a.messageTimes && a.messageTimes.call === msgAt &&
          !restricted.has(hex) && !replayHistory.identityHeld(hex, now) && !aircraftPrivacyRestricted(r)) {
        a.callsignStale = false;
      }
    }
    if (!Number.isFinite(r.lat) || !Number.isFinite(r.lon) || Math.abs(r.lat) > 90 || Math.abs(r.lon) > 180) continue;
    seen[hex] = true;
    var posAge = Number.isFinite(r.seen_pos) && r.seen_pos >= 0 ? r.seen_pos + lastSourceLagMs / 1000 : null;
    var posAt = posAge === null ? null : now - posAge * 1000;
    /* Duplicate snapshots are not fresh observations and do not move
       a marker, advance its clock, or revive a missing aircraft. */
    if (posAt === null || posAge > 60 || (a && Number.isFinite(a.seenAt) && posAt <= a.seenAt))
      continue;
    if (!a) {
      a = aircraft[hex] = { hex: hex, dLat: r.lat, dLon: r.lon, trail: [], first: now, callsign: '', squawk: '' };
    }
    var changed = a.lat !== r.lat || a.lon !== r.lon;
    if (hex === followHex && Number.isFinite(a.seenAt) && posAt - a.seenAt > 60000) {
      a.callsignStale = true; a.callsign = '';
      if (a.messageTimes) a.messageTimes.call = undefined;
    }
    applyAircraftMessage(a, r, msgAt === null && r.seen === undefined ? posAt : msgAt);
    if (a.callsignStale && typeof r.flight === 'string' && r.flight.trim()) a.callsignStale = false;
    a.detailRestricted = restricted.has(hex) || aircraftPrivacyRestricted(r) ||
      replayHistory.identityHeld(hex, now);
    a.reg = a.detailRestricted ? '' : registrationLabel(r.r);
    if (a.detailRestricted) a.callsign = '';
    a.gs = typeof r.gs === 'number' ? r.gs : -1;
    var tr = typeof r.track === 'number' ? r.track : (typeof r.true_heading === 'number' ? r.true_heading : (typeof r.mag_heading === 'number' ? r.mag_heading : null));
    a.track = tr;
    a.category = r.category || '';
    a.mil = !!(r.dbFlags & 1);
    a.lat = r.lat; a.lon = r.lon;
    a.seenPos = posAge;
    a.seenAt = posAt;
    a.positionSource = prov === 'adsb.lol' || prov === 'airplanes.live' || prov === 'adsb.fi' ? prov : '';
    a.missing = false;
    a.missedScans = 0;
    a.missedSince = 0;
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
  var hasCoverage = !!(coverage && Number.isFinite(coverage.lat) && Number.isFinite(coverage.lon) &&
    Number.isFinite(coverage.radius) && coverage.radius > 0);
  var dropped = false;
  for (var h in aircraft) {
    if (seen[h]) continue;
    var cur = aircraft[h];
    cur.missing = true;
    if (h === followHex) continue;
    if (hasCoverage) {
      var inside = Number.isFinite(cur.lat) && Number.isFinite(cur.lon) &&
        haversineNm(cur.lat, cur.lon, coverage.lat, coverage.lon) <= coverage.radius;
      if (!inside) {
        delete aircraft[h];
        dropped = true;
        continue;
      }
      cur.missedScans = (cur.missedScans || 0) + 1;
      if (!cur.missedSince) cur.missedSince = now;
      if (cur.missedScans >= AIRCRAFT_MISS_SCANS || now - cur.missedSince >= AIRCRAFT_MISS_GRACE_MS) {
        delete aircraft[h];
        dropped = true;
        continue;
      }
    }
  }
  expireLiveAircraft(now);
  if (dropped && selected && !aircraft[selected]) selectAircraft('');
  order = Object.keys(aircraft);
  lastUpdate = now;
  if (coverage) {
    lastAircraftCoverage = coverage;
    /* v30: restriction-only notices appended by the relay carry no position;
       they revoke identities but do not make an empty scan non-empty. */
    lastAircraftScanEmpty = !list.some(function (row) {
      if (!row || typeof row.hex !== 'string') return false;
      if (Number.isFinite(row.lat) && Number.isFinite(row.lon)) return true;
      /* v31 HOLD: a genuine unpositioned aircraft is still a detection even
         when restricted (dbFlags 8). Relay notices are compacted to identity
         and restriction markers only; any other field (seen, rssi, ...) marks
         a real scan row. */
      if (!aircraftPrivacyRestricted(row)) return true;
      return Object.keys(row).some(function (k) {
        return k !== 'hex' && k !== 'dbFlags' && k !== 'type' && k !== 'flight';
      });
    });
  }
  scanAlerts(now / 1000);
  if (!replay && aircraft[selected]) renderDetail();
}

// Keep one network operation per exact query already underway. Reattaching to it
// transfers display eligibility, not data between different viewport queries.
function requestAircraft(path) {
  var existing = pendingAircraft.get(path);
  if (existing) return existing;
  var promise = apiOperation(path, function (response) {
    var source = aircraftSource(response);
    var quotaHold = response.headers && response.headers.get('Retry-After');
    return (response.status === 204 ? Promise.resolve(null) : response.json()).then(function (data) {
      var sameOrigin = false;
      try {
        var delivered = new URL(response.url);
        sameOrigin = response.status === 200 && response.redirected === false &&
          delivered.origin === window.location.origin && delivered.pathname === '/api/adsb' &&
          delivered.search === path.slice(path.indexOf('?'));
      } catch (_) { /* No verified delivery origin. */ }
      return { data: data, source: source, quotaHold: quotaHold,
        privacyEligible: sameOrigin && (source === 'adsb.lol' || source === 'airplanes.live' || source === 'adsb.fi') };
    });
  }).catch(function (error) {
    if (error && error.status === 429) {
      /* v35 Qodex round 2: the hard hold is this 429's own Retry-After deadline, never a
         longer fallback hold already stored in adsbRetryUntil. */
      var rejectedAt = Date.now();
      noteAdsbQuota(error.retryAfter, rejectedAt);
      adsbHardHoldUntil = Math.max(adsbHardHoldUntil, adsbQuotaDeadline(error.retryAfter, rejectedAt));
    }
    throw error;
  }).finally(function () { pendingAircraft.delete(path); });
  pendingAircraft.set(path, promise);
  return promise;
}
function adsbQuotaDeadline(raw, now) {
  var value = String(raw || '').trim(), wait = 60000;
  if (/^\d{1,9}$/.test(value)) wait = Number(value) * 1000;
  else if (/^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(value)) {
    var date = Date.parse(value);
    if (Number.isFinite(date)) wait = date - now;
  }
  return now + Math.max(wait, POLL_MS);
}
function noteAdsbQuota(raw, now) {
  adsbRetryUntil = Math.max(adsbRetryUntil, adsbQuotaDeadline(raw, now));
}
function releasePendingMapWeather() {
  if (!panWeatherPending) return;
  panWeatherPending = false;
  if (S.layers & FORECAST_LAYERS) fetchWxGrid();
  if (airportMarkersWanted()) fetchMetars();
}
function providerLagMs(stamp, received) {
  if (typeof stamp !== 'number' || !Number.isFinite(stamp)) return 0;
  var stampMs = stamp >= 1e12 ? stamp : stamp >= 1e9 ? stamp * 1000 : 0;
  return stampMs ? Math.max(0, received - stampMs) : 0;
}
function poll(ticket) {
  if (ticket === undefined) ticket = ++pollGeneration;
  if (ticket !== pollGeneration || document.visibilityState === 'hidden') return;
  if (mapGestureInProgress()) { schedule(400); return; }
  var now = Date.now();
  /* FC-77: while the hosted edge is rejecting bursts, do not add ADS-B requests to it. */
  if (hostEdgeHeld(now)) { schedule(hostEdgeHoldUntil - now); return; }
  /* v35: a Retry-After hold delivered alongside a successful fallback scan must not
     block the FREE MAP rescan after the user pans/zooms away from the last search;
      the relay itself fails over between providers. Failure backoff still applies.
      v35 review: an HTTP 429 rejection (possibly from a superseded request, which
      leaves feedOk/aircraftRetryAt unchanged) is a hard hold a gesture cannot bypass. */
  /* v35 Qodex PR #13/#16: a pending forced gesture scan waits only for the hard hold
     and failure backoff, never the longer fallback hold, and clears only when it starts. */
  var retryAt = Math.max(forcedViewportScan ? adsbHardHoldUntil : adsbRetryUntil, aircraftRetryAt);
  if (now < retryAt) {
    releasePendingMapWeather();
    schedule(retryAt - now);
    return;
  }
  var wasForced = forcedViewportScan;
  forcedViewportScan = false;
  var c = followHex ? (aircraft[followHex] || view) : (freeMap ? view : home());
  var lat = c.lat.toFixed(4), lon = c.lon.toFixed(4);
  /* v30: Follow searches at least the whole visible viewport, so zoomed-in
     landscape screens never leave corners unscanned. */
  var dist = clamp(Math.ceil(followHex ? Math.max(viewportRadiusNm(+lat, +lon), S.range / 10 * 1.6) : viewportRadiusNm(+lat, +lon)), 1, 250);
  /* Broaden the next stale-target query, not the display zoom or request rate. */
  if (followHex && positionStale(aircraft[followHex], now)) dist = Math.max(dist, 10);
  var pending = viewportAircraftRequest = { ticket: ticket, lat: +lat, lon: +lon, radius: dist };
  var response = requestAircraft('/api/adsb?lat=' + lat + '&lon=' + lon + '&dist=' + dist);
  // Dispatch ADS-B before optional weather, without serializing either response.
  releasePendingMapWeather();
  response.then(function (result) {
    if (viewportAircraftRequest === pending) viewportAircraftRequest = null;
    var d = result.data;
    // v30: a revocation-only delivery that also carries the backup quota hold.
    if (result.quotaHold && result.privacyEligible) noteAdsbQuota(result.quotaHold, Date.now());
    if (ticket !== pollGeneration) {
      // A completed, trusted request can revoke an identity, but cannot
      // publish observations, coverage, provider status, or scheduling.
      if (result.privacyEligible && d && Array.isArray(d.ac))
        recordLiveReplay(d, Date.now(), true, true);
      return;
    }
    if (!d || !Array.isArray(d.ac)) throw new Error('bad feed');
    var received = Date.now();
    var stamp = typeof d.now === 'number' && Number.isFinite(d.now) ?
      (d.now >= 1e12 ? d.now : d.now >= 1e9 ? d.now * 1000 : 0) : 0;
    var source = result.source, known = source === 'adsb.lol' || source === 'airplanes.live' || source === 'adsb.fi';
    var invalidTime = !stamp || stamp > received || received - stamp > 30000;
    var obsolete = invalidTime || (known && stamp < (newestAircraftStamp[source] || 0));
    if (invalidTime) {
      feedOk = false; feedFails = Math.max(feedFails, 1);
    } else if (!obsolete) {
      feedOk = true; feedFails = 0; aircraftRetryAt = 0;
      if (known) newestAircraftStamp[source] = stamp;
    }
    /* v31 HOLD: apply a privacyReset hold before ingest renders the detail
       card, so an overflow reset cannot race an /api/route lookup. */
    if (d.privacyReset === true) recordLiveReplay(d, received, true);
    ingest(d.ac, result.source, received, providerLagMs(d.now, received),
      { lat: +lat, lon: +lon, radius: dist, receivedAt: received }, obsolete);
    recordLiveReplay(d, received, obsolete);
    /* v35 round 9 (Qodex PR #21): a restriction-only HTTP 200 without an observation
       timestamp confirms no coverage; keep a pending forced scan armed and retry with
       failure backoff (schedule() still honors the hard hold). */
    if (wasForced && invalidTime && freeMap && !followHex) {
      forcedViewportScan = freeMap && !followHex;
      var noticeBackoff = feedFails <= 1 ? 4000 : feedFails === 2 ? 8000 : 15000;
      aircraftRetryAt = Date.now() + noticeBackoff;
      schedule(noticeBackoff);
      return;
    }
    schedule(POLL_MS);
  }).catch(function () {
    if (viewportAircraftRequest === pending) viewportAircraftRequest = null;
    if (ticket !== pollGeneration) return;
    feedOk = false; feedFails++;
    if (followHex && aircraft[followHex]) aircraft[followHex].missing = true;
    updateChrome();
    var backoff = feedFails <= 1 ? 4000 : feedFails === 2 ? 8000 : 15000;
    aircraftRetryAt = Date.now() + backoff;
    if (wasForced) forcedViewportScan = freeMap && !followHex;
    schedule(backoff);
  });
}
function schedule(ms) {
  var ticket = ++pollGeneration;
  clearTimeout(pollTimer);
  if (!panWeatherPending) {
    var quotaHoldUntil = adsbRetryUntil;
    /* v35 Qodex PR #13: a pending eligible forced scan is not postponed to the fallback hold. */
    if (forcedViewportScan) quotaHoldUntil = Math.min(quotaHoldUntil, adsbHardHoldUntil);
    ms = Math.max(ms, quotaHoldUntil - Date.now());
  }
  // Browsers clamp oversized timer values to a short delay. Keep long provider
  // holds intact by waking at a bounded interval and rechecking in poll().
  pollTimer = setTimeout(function () { pollTimer = null; poll(ticket); }, Math.min(ms, 86400000));
  pollTimerDueAt = Date.now() + Math.min(ms, 86400000);
}

/* ---------------------------------------------------------------- alerts (flight_alert_scan parity) */
function scanAlerts(now) {
  var emg = null, emergencyHex = '', fresh = false;
  alertState.seen.forEach(function (lastSeen, hex) {
    if (now - lastSeen > 1800) alertState.seen.delete(hex);
  });
  for (var i = 0; i < order.length; i++) {
    var a = aircraft[order[i]];
    if (!a || a.hex.length !== 6) continue;
    var eligible = !liveAircraftStale(a, now * 1000);
    var reason = currentEmergency(a, now * 1000);
    a.emergency = !!reason;
    if ((S.alerts & 2) && reason && !emg) {
      emergencyHex = a.hex;
      emg = (reason === 'declared' ? 'EMERGENCY' : reason) + '  ' +
        (a.detailRestricted ? 'Identity withheld' : a.callsign || a.hex) + '  SQUAWK ' + (currentSquawk(a, now * 1000) || '----');
    }
    var first = !a.alertNotified && !alertState.seen.has(a.hex);
    if (eligible && (first || alertState.seen.has(a.hex))) {
      a.alertNotified = true;
      if (first && alertState.seen.size >= 1024) alertState.seen.delete(alertState.seen.keys().next().value);
      if (!first) alertState.seen.delete(a.hex);
      alertState.seen.set(a.hex, now);
      if (first && alertState.primed) {
        alertState.text = 'NEW AIRCRAFT  ' + (a.detailRestricted ? 'Identity withheld' : a.callsign || a.hex).slice(0, 16);
        alertState.until = now + 10; alertState.hex = a.hex;
      }
    }
    if (eligible && a.hex === alertState.hex) fresh = true;
  }
  if (acceptedAircraftScan) alertState.primed = true;
  if (emg) { banner = { text: emg, emergency: true, hex: emergencyHex }; return; }
  if (!fresh) alertState.until = 0;
  if ((S.alerts & 1) && alertState.text && now < alertState.until) { banner = { text: alertState.text, emergency: false, hex: alertState.hex }; return; }
  banner = null;
}

/* ---------------------------------------------------------------- motion: glide between updates */
function glide(dt) {
  var k = 1 - Math.exp(-dt / 0.9);
  for (var i = 0; i < order.length; i++) {
    var a = aircraft[order[i]];
    if (!a) continue;
    if (liveAircraftStale(a, Date.now())) {
      /* Do not continue projecting a missing target as live traffic. */
      a.dLat = a.lat; a.dLon = a.lon;
      continue;
    }
    var age = a.seenAt === null ? 0 : Math.max(0, Math.min(30, (Date.now() - a.seenAt) / 1000)) + 1.0; /* feed latency compensation */
    var t = { lat: a.lat, lon: a.lon };
    if (a.gs > 1 && a.track !== null && !a.ground) t = destPoint(a.lat, a.lon, a.track, a.gs * age / 3600);
    /* limit extrapolation jumps */
    a.dLat += (t.lat - a.dLat) * k;
    a.dLon = normalizeLongitude(a.dLon + shortestLongitudeDelta(a.dLon, t.lon) * k);
  }
}

function normalizeLongitude(lon) {
  return lon >= -180 && lon <= 180 ? lon : ((lon + 180) % 360 + 360) % 360 - 180;
}
function shortestLongitudeDelta(from, to) {
  return normalizeLongitude(to - from);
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
      view.lon = p >= 1 ? f.dLon : normalizeLongitude(acquireFrom.lon + shortestLongitudeDelta(acquireFrom.lon, f.dLon) * e);
      if (p >= 1) followLocked = true;
    } else { view.lat = f.dLat; view.lon = f.dLon; }
  } else if (!followHex && !freeMap) {
    var kk = 1 - Math.exp(-dt / 0.6);
    view.lat += (home().lat - view.lat) * kk;
    var d = shortestLongitudeDelta(view.lon, home().lon);
    view.lon = normalizeLongitude(view.lon + d * kk);
    if (Math.abs(home().lat - view.lat) < 1e-7 && Math.abs(d) < 1e-7) { view.lat = home().lat; view.lon = home().lon; }
  }
}

/* ---------------------------------------------------------------- weather layers data */
function weatherSourceMs(value, utcDefault) {
  var stamp = 0;
  if (typeof value === 'number' && Number.isFinite(value)) {
    stamp = value >= 1e12 ? value : value >= 1e9 ? value * 1000 : 0;
  } else if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2})?$/.test(value)) {
    var hasZone = /(?:Z|[+-]\d{2}:\d{2})$/.test(value);
    if (hasZone || utcDefault) stamp = Date.parse(value + (hasZone ? '' : 'Z'));
  }
  return Number.isFinite(stamp) && stamp > 0 && stamp <= Date.now() + 120000 ? stamp : 0;
}
function weatherFresh(stamp, maxAge) {
  return stamp > 0 && Date.now() - stamp <= maxAge;
}
function weatherUTC(stamp) { return (new Date(stamp)).toISOString().slice(11, 16) + 'Z'; }
/* weather-clock helpers end */
function viewKey() { return view.lat.toFixed(1) + ',' + view.lon.toFixed(1) + ',' + S.range; }
function weatherCanFetch() {
  return document.visibilityState === 'visible' && navigator.onLine !== false;
}
var wxPointClock = new Map(), wxOlder = false, wxEmptyAt = null;
function wrapWeatherLon(lon) { return ((lon + 180) % 360 + 360) % 360 - 180; }
var wxQueryArea = null, wxSourceArea = null, metarQueryArea = null, metarSourceArea = null;
function weatherArea(dLat, dLon) {
  return {lat: view.lat, lon: view.lon, dLat: dLat, dLon: dLon};
}
function weatherAreaContainsCenter(area) {
  return !!area && Math.abs(view.lat - area.lat) <= area.dLat &&
    Math.abs(shortestLongitudeDelta(area.lon, view.lon)) <= area.dLon;
}
function fetchWxGrid() {
  if (!weatherCanFetch() || panWeatherPending || mapGestureInProgress()) return;
  var key = viewKey(), generation = panWeatherGeneration;
  if (key === wxGridKey && weatherAreaContainsCenter(wxQueryArea) && Date.now() - wxGridAt < 300000) return;
  wxGridKey = key; wxGridAt = Date.now();
  var requestId = ++wxRequestId;
  var cols = 7, rows = 5, lats = [], lons = [], pts = [];
  var halfNm = S.range / 10 * Math.max(W, H) / Math.min(W, H) * 0.75;
  var area = wxQueryArea = weatherArea(halfNm / 60, halfNm / (60 * Math.max(0.1, Math.cos(view.lat * D2R))));
  for (var r = 0; r < rows; r++) for (var c = 0; c < cols; c++) {
    var fx = cols > 1 ? c / (cols - 1) * 2 - 1 : 0, fy = rows > 1 ? 1 - r / (rows - 1) * 2 : 0;
    var lat = clamp(view.lat + fy * halfNm / 60, -90, 90);
    var lon = wrapWeatherLon(view.lon + fx * halfNm / (60 * Math.max(0.1, Math.cos(view.lat * D2R))));
    lats.push(lat.toFixed(3)); lons.push(lon.toFixed(3)); pts.push({ lat: lat, lon: lon });
  }
  var q = '/api/weather?latitude=' + lats.join(',') + '&longitude=' + lons.join(',') +
    '&current=temperature_2m,wind_speed_10m,wind_direction_10m&temperature_unit=fahrenheit&wind_speed_unit=kn';
  var done = function (arr) {
    if (generation !== panWeatherGeneration || key !== wxGridKey || requestId !== wxRequestId) return;
    wxSourceArea = area;
    wxOlder = false;
    wxEmptyAt = Array.isArray(arr) && arr.length === 0 ? Date.now() : null;
    if (wxEmptyAt !== null) {
      wxGrid = []; wxSourceAt = 0; wxSourceKey = key; wxGridFailed = false;
      return;
    }
    var next = pts.map(function (p, i) {
      var cur = arr && arr[i] && arr[i].current ? arr[i].current : {};
      var hasSample = Number.isFinite(cur.temperature_2m) ||
        (Number.isFinite(cur.wind_speed_10m) && Number.isFinite(cur.wind_direction_10m));
      var at = hasSample ? weatherSourceMs(cur.time, true) : 0;
      if (at) {
        var pointKey = lats[i] + ',' + lons[i], previous = wxPointClock.get(pointKey);
        if (previous && at < previous) { wxOlder = true; at = 0; }
        else {
          wxPointClock.delete(pointKey); wxPointClock.set(pointKey, at);
          if (wxPointClock.size > 4096) wxPointClock.delete(wxPointClock.keys().next().value);
        }
      }
      return { lat: p.lat, lon: p.lon, sourceAt: at, temp: cur.temperature_2m, wind: cur.wind_speed_10m, dir: cur.wind_direction_10m };
    });
    var sourceAt = next.reduce(function (m, p) { return p.sourceAt ? Math.max(m, p.sourceAt) : m; }, 0);
    wxGrid = next; wxSourceAt = sourceAt; wxSourceKey = key;
    wxGridFailed = false;
  };
  apiOperation(q, function (r) { return r.status === 204 ? [] : r.json(); }).then(function (d) {
    done(Array.isArray(d) ? d : [d]);
  }).catch(function () {
    if (generation === panWeatherGeneration && key === wxGridKey && requestId === wxRequestId) wxGridFailed = true;
  });
}
var metarGroup = null, metarQueued = false, metarPartial = false, metarOlder = false;
var metarStationClock = new Map();
function metarBounds(lat, lon, dLat, dLon) {
  var south = clamp(lat - dLat, -90, 90).toFixed(3), north = clamp(lat + dLat, -90, 90).toFixed(3);
  var west = +(wrapWeatherLon(lon) - dLon).toFixed(3), east = +(wrapWeatherLon(lon) + dLon).toFixed(3);
  var spans = west < -180 ? [[west + 360, 180], [-180, east]] :
    east > 180 ? [[west, 180], [-180, east - 360]] : [[west, east]];
  return spans.filter(function (span) { return span[0] < span[1] && +south < +north; }).map(function (span) {
    return '/api/metar?bbox=' + [south, span[0].toFixed(3), north, span[1].toFixed(3)].join(',');
  });
}
function fetchMetars() {
  if (!weatherCanFetch() || panWeatherPending || mapGestureInProgress()) return;
  var key = viewKey(), generation = panWeatherGeneration;
  if (key === metarKey && weatherAreaContainsCenter(metarQueryArea) && Date.now() - metarAt < 300000) return;
  if (metarGroup) { metarQueued = true; return; }
  metarKey = key; metarAt = Date.now();
  var requestId = ++metarRequestId;
  var halfNm = S.range / 10 * 1.8;
  var dLat = halfNm / 60, dLon = halfNm / (60 * Math.max(0.1, Math.cos(view.lat * D2R)));
  /* Airports: cover the whole visible viewport (+40 px margin), not just 1.8 radii; on a tall
     portrait phone the screen reaches ~2.7 radii above/below centre, so a refetch after zooming
     dropped airports that were still on screen. */
  if (W > 0 && H > 0) {
    var metarPpn = pxPerNm();
    if (metarPpn > 0) {
      dLat = Math.max(dLat, ((H / 2 + 40) / metarPpn) / 60);
      dLon = Math.max(dLon, ((W / 2 + 40) / metarPpn) / (60 * Math.max(0.1, Math.cos(view.lat * D2R))));
    }
  }
  dLat = Math.max(dLat, 0.01); dLon = Math.max(dLon, 0.01);
  var area = metarQueryArea = weatherArea(dLat, dLon);
  var paths = metarBounds(view.lat, view.lon, dLat, dLon);
  var halves = new Array(paths.length);
  function publish() {
    if (generation !== panWeatherGeneration || key !== metarKey || key !== viewKey() ||
        requestId !== metarRequestId) return;
    var results = halves.filter(function (rows) { return Array.isArray(rows); });
    metarFailed = results.length === 0;
    metarPartial = results.length > 0 && results.length < paths.length;
    metarOlder = false;
    if (metarFailed) return;
    var stations = new Map(), rawRows = 0;
    results.forEach(function (rows) {
      rawRows += rows.length;
      rows.forEach(function (r) {
        if (!r || typeof r.icaoId !== 'string' || !/^[A-Z0-9]{4}$/i.test(r.icaoId) ||
            !Number.isFinite(r.lat) || Math.abs(r.lat) > 90 || !Number.isFinite(r.lon) || Math.abs(r.lon) > 180) return;
        var id = r.icaoId.toUpperCase(), at = weatherSourceMs(r.obsTime), previous = stations.get(id);
        if (!previous || at > previous.at) stations.set(id, { at: at, row: Object.assign({}, r, { icaoId: id, sourceAt: at }) });
      });
    });
    var next = [], stamp = 0;
    stations.forEach(function (hit, id) {
      var highWater = metarStationClock.get(id);
      if (highWater && hit.at > 0 && hit.at < highWater) { metarOlder = true; return; }
      if (hit.at) {
        metarStationClock.delete(id); metarStationClock.set(id, hit.at);
        if (metarStationClock.size > 1024) metarStationClock.delete(metarStationClock.keys().next().value);
      }
      next.push(hit.row); stamp = Math.max(stamp, hit.at);
    });
    metars = next; metarSourceArea = area; metarSourceAt = stamp; metarSourceKey = key; metarEmptyAt = rawRows === 0 && !metarPartial ? Date.now() : null;
  }
  metarGroup = boundedApi(function (signal) {
    return Promise.all(paths.map(function (path, i) {
      return api(path, signal ? { signal: signal } : {}).then(function (r) { return r.status === 204 ? [] : r.json(); })
        .then(function (rows) { if (Array.isArray(rows)) halves[i] = rows; }, function () {});
    }));
  }).then(publish, publish).finally(function () {
    metarGroup = null;
    if (metarQueued) { metarQueued = false; if (airportMarkersWanted()) fetchMetars(); }
  });
}
function fetchRain() {
  if (!weatherCanFetch()) return;
  if (rainInfo && (rainInfo.state === 'loading' || Date.now() - rainFetched < 300000)) return;
  rainFetched = Date.now();
  radarCoverage = 0;
  rainInfo = { frame: null, state: 'loading' };
  apiJson('/api/rainviewer').then(function (d) {
    var past = d && d.radar && d.radar.past;
    if (!Array.isArray(past) || !past.length) {
      rainInfo = { frame: null, state: Array.isArray(past) ? 'empty' : 'failed' };
      return;
    }
    var best = null, time = 0;
    past.forEach(function (frame) {
      var stamp = frame && weatherSourceMs(frame.time);
      if (stamp > time && /^\/v2\/radar\/[a-f0-9]{6,32}$/.test(frame.path || '')) { best = frame; time = stamp; }
    });
    if (!best) { rainInfo = { frame: null, state: 'failed' }; return; }
    if (time < rainLatestTime) {
      rainInfo = { frame: null, state: 'stale' }; return;
    }
    rainLatestTime = time;
    rainInfo = { frame: best, state: 'ready' };
  }).catch(function () { rainInfo = { frame: null, state: 'failed' }; });
}

var rainLatestTime = 0;

/* FC-77: on the hosted edge, weather tiles yield to the satellite base map and ADS-B on a
   cold open, so the burst stays under the edge request limit. They start once every
   visible satellite tile is exact (or stopped loading), and in any case 6 s after boot. */
var observedTilesOpenAt = Date.now() + 6000;
function observedTilesAllowed() {
  if (!hostedEdge()) return true;
  var now = Date.now();
  if (hostEdgeHeld(now)) return false;
  if (now >= observedTilesOpenAt) return true;
  var pv = photoViewport;
  if (!pv) return !(S.photo || (S.layers & 32));
  return !(pv.missing > 0 || pv.loading || pv.lowerLoading);
}
/* observed precipitation start */
var PRECIP_LAYER = 4, CLOUD_LAYER = 2, FORECAST_LAYERS = 9;
/* Each observed layer keeps well above the ~120 tiles a Retina view can show. */
var OBSERVED_TILE_CACHE = 256;
function createObservedLayer(config) {
  var frame = 0, highWater = 0, checkedAt = 0, loading = false;
  var records = new Map(), inFlight = 0, visible = null;
  function refresh() {
    if (!(S.layers & config.layer) || !weatherCanFetch() || loading ||
        Date.now() - checkedAt < (frame ? 60000 : 15000)) return;
    loading = true; checkedAt = Date.now();
    apiJson(config.endpoint).then(function (info) {
      var next = info && Number.isSafeInteger(info.frame) ? info.frame : 0;
      var stamp = weatherSourceMs(next);
      if (!weatherFresh(stamp, config.maxAge) || next < highWater) { frame = 0; return; }
      highWater = frame = next;
    }).catch(function () { frame = 0; }).finally(function () { loading = false; });
  }
  function readTile(path) {
    if (config.readTile) return config.readTile(path);
    return apiOperation(path, function (r) {
      var coverage = r.headers.get(config.coverageHeader), present = r.headers.get(config.presentHeader);
      if (!/^(none|partial|full)$/.test(coverage || '') || !/^[01]$/.test(present || '') ||
          (coverage === 'none' && present === '1') || (r.headers.get('Content-Type') || '').split(';')[0] !== 'image/png' ||
          Number(r.headers.get('Content-Length')) > 524288) throw new Error('Invalid weather tile');
      var result = { coverage: coverage, present: present === '1', img: null };
      if (!result.present) {
        if (r.body && r.body.cancel) r.body.cancel().catch(function () {});
        return result;
      }
      return r.blob().then(function (blob) {
        if (blob.size > 524288) throw new Error('Weather tile too large');
        return new Promise(function (resolve, reject) {
          var image = new Image(), url = URL.createObjectURL(blob);
          var timer = setTimeout(function () { finish(false); }, 6000);
          function finish(ok) {
            clearTimeout(timer); image.onload = image.onerror = null; URL.revokeObjectURL(url);
            if (!ok || image.naturalWidth !== 256 || image.naturalHeight !== 256) {
              reject(new Error('Invalid weather image')); return;
            }
            result.img = image; resolve(result);
          }
          image.onload = function () { finish(true); };
          image.onerror = function () { finish(false); };
          image.src = url;
        });
      });
    });
  }
  function lookup(z, x, y) {
    var path = config.tileBase + frame + '/' + z + '/' + x + '/' + y + '.png';
    var tile = records.get(path), now = Date.now();
    if (tile) { records.delete(path); records.set(path, tile); }
    if (tile && (tile.value || tile.loading || now < tile.retryAt)) return tile;
    if (inFlight >= (typeof hostedEdge === 'function' && hostedEdge() ? 2 : 6) || !weatherCanFetch() ||
        (typeof observedTilesAllowed === 'function' && !observedTilesAllowed())) return tile;
    while (records.size >= OBSERVED_TILE_CACHE) {
      var evict = Array.from(records.entries()).find(function (pair) { return !pair[1].loading; });
      if (!evict) return tile;
      records.delete(evict[0]);
    }
    tile = { loading: true, retryAt: 0, value: null };
    records.set(path, tile); inFlight++;
    readTile(path).then(function (value) { tile.value = value; }).catch(function (error) {
      var wait = error && error.status === 429 && /^[0-9]{1,3}$/.test(error.retryAfter || '') ?
        clamp(Number(error.retryAfter), 1, 30) * 1000 : 12000;
      tile.retryAt = Date.now() + wait;
      if (typeof hostEdgeHoldUntil === 'number' && tile.retryAt < hostEdgeHoldUntil) tile.retryAt = hostEdgeHoldUntil;
    }).finally(function () { tile.loading = false; inFlight--; });
    return tile;
  }
  /* Whole-tile presence can come from weather pixels that fall outside the
     viewport. Count only pixels that are actually on screen. */
  function tilePresentInView(value, left, top, size) {
    if (!value.present) return false;
    if (!value.img || !(size > 0) || (left >= 0 && top >= 0 && left + size <= W && top + size <= H)) return value.present;
    if (value.alpha === undefined) {
      value.alpha = null;
      try {
        var probe = document.createElement('canvas');
        probe.width = 256; probe.height = 256;
        var pc = probe.getContext && probe.getContext('2d', { willReadFrequently: true });
        if (pc && pc.getImageData) {
          pc.imageSmoothingEnabled = false;
          pc.drawImage(value.img, 0, 0);
          var data = pc.getImageData(0, 0, 256, 256).data;
          if (data && data.length === 256 * 256 * 4) {
            var alpha = new Uint8Array(256 * 256);
            for (var i = 0; i < alpha.length; i++) alpha[i] = data[i * 4 + 3];
            value.alpha = alpha;
          }
        }
      } catch (_) { value.alpha = null; }
    }
    // v30: failed readback cannot verify which pixels are on screen; unknown.
    if (!value.alpha) return null;
    var px0 = clamp(Math.floor((0 - left) / size * 256), 0, 255), px1 = clamp(Math.ceil((W - left) / size * 256), 1, 256);
    var py0 = clamp(Math.floor((0 - top) / size * 256), 0, 255), py1 = clamp(Math.ceil((H - top) / size * 256), 1, 256);
    for (var py = py0; py < py1; py++) for (var px = px0; px < px1; px++) {
      if (value.alpha[py * 256 + px]) return true;
    }
    return false;
  }
  /* v31: clouds are drawn as one mosaic at native tile resolution and then
     scaled once with high-quality smoothing, so upscaled 2 km satellite pixels
     blend smoothly and no seams appear between neighbouring tiles. */
  var smoothCanvas = null;
  function drawSmoothObserved(paints, cols, rows, size, opacity) {
    if (!paints.length || !(cols > 0) || !(rows > 0)) return;
    try {
      if (!smoothCanvas) smoothCanvas = document.createElement('canvas');
      var mw = cols * 256, mh = rows * 256;
      if (smoothCanvas.width !== mw || smoothCanvas.height !== mh) { smoothCanvas.width = mw; smoothCanvas.height = mh; }
      var mc = smoothCanvas.getContext && smoothCanvas.getContext('2d');
      if (!mc) throw new Error('no mosaic context');
      mc.clearRect(0, 0, mw, mh);
      mc.imageSmoothingEnabled = false;
      for (var i = 0; i < paints.length; i++) mc.drawImage(paints[i][0], paints[i][1] * 256, paints[i][2] * 256, 256, 256);
      var originLeft = paints[0][3] - paints[0][1] * size, originTop = paints[0][4] - paints[0][2] * size;
      ctx.save(); ctx.globalAlpha = opacity;
      ctx.imageSmoothingEnabled = true;
      if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(smoothCanvas, 0, 0, mw, mh, originLeft, originTop, cols * size, rows * size);
      ctx.restore();
    } catch (_) {
      ctx.save(); ctx.globalAlpha = opacity; ctx.imageSmoothingEnabled = true;
      for (var j = 0; j < paints.length; j++) ctx.drawImage(paints[j][0], paints[j][3], paints[j][4], size, size);
      ctx.restore();
    }
  }
  function draw() {
    visible = null;
    if (!(S.layers & config.layer) || !weatherFresh(weatherSourceMs(frame), config.maxAge)) return;
    var sc = scale(), z = clamp(Math.round(Math.log(sc * DPR / 256) / Math.LN2), 1, 9);
    var n = Math.pow(2, z), size = sc / n, cx = mercX(view.lon) * n, cy = mercY(view.lat) * n;
    var x0 = Math.floor(cx - W / 2 / size), x1 = Math.ceil(cx + W / 2 / size) - 1;
    var ty0 = Math.floor(cy - H / 2 / size), ty1 = Math.ceil(cy + H / 2 / size) - 1;
    var y0 = Math.max(0, ty0), y1 = Math.min(n - 1, ty1);
    var state = { frame: frame, total: 0, ready: 0, full: 0, covered: 0, present: false, unknown: false, failed: 0, clipped: y0 !== ty0 || y1 !== ty1 };
    var paints = [];
    for (var y = y0; y <= y1; y++) for (var x = x0; x <= x1; x++) {
      state.total++;
      var tile = lookup(z, ((x % n) + n) % n, y);
      if (!tile || !tile.value) {
        if (tile && !tile.loading && tile.retryAt > Date.now()) state.failed++;
        continue;
      }
      var value = tile.value;
      state.ready++; state.covered += value.coverage !== 'none' ? 1 : 0;
      state.full += value.coverage === 'full' ? 1 : 0;
      var left = (x - cx) * size + W / 2, top = (y - cy) * size + H / 2;
      var inView = tilePresentInView(value, left, top, size);
      if (inView === null) state.unknown = true;
      else state.present = state.present || inView;
      if (value.img) paints.push([value.img, x - x0, y - y0, left, top]);
    }
    if (config.smooth) drawSmoothObserved(paints, x1 - x0 + 1, y1 - y0 + 1, size, config.opacity);
    else {
      ctx.save(); ctx.globalAlpha = config.opacity; ctx.imageSmoothingEnabled = false;
      for (var k = 0; k < paints.length; k++) ctx.drawImage(paints[k][0], paints[k][3], paints[k][4], size, size);
      ctx.restore();
    }
    visible = state;
  }
  function status() {
    var stamp = weatherSourceMs(frame), last = weatherSourceMs(highWater), label = config.label;
    if (!stamp) return loading || !last && !checkedAt ? label + ' loading' :
        last && !weatherFresh(last, config.maxAge) ? label + ' stale · ' + weatherUTC(last) : label + ' unavailable';
    if (!weatherFresh(stamp, config.maxAge)) return label + ' stale · ' + weatherUTC(stamp);
    var state = visible;
    if (!state || state.frame !== frame) return label + ' loading';
    if (!state.total || state.ready === state.total && !state.covered) return label + ': ' + config.noCoverage;
    if (state.ready < state.total) {
      if (state.failed || !weatherCanFetch()) return state.ready ? label + ' partial · tiles unavailable' : label + ' tiles unavailable';
      return label + ' loading';
    }
    if (state.clipped || state.full < state.total) return label + ' partial coverage · ' + weatherUTC(stamp);
    if (!state.present && state.unknown) return label + ' unverified · ' + weatherUTC(stamp);
    return state.present ? label + ' observed · ' + weatherUTC(stamp) : label + ': ' + config.clear + ' · ' + weatherUTC(stamp);
  }
  function hasVisibleCloud() {
    return !!((S.layers & config.layer) && visible && visible.frame === frame &&
      visible.present && weatherFresh(weatherSourceMs(frame), config.maxAge));
  }
  return { refresh: refresh, draw: draw, status: status, hasVisibleCloud: hasVisibleCloud, frame: function () { return frame; } };
}
var observedPrecip = createObservedLayer({
  layer: PRECIP_LAYER, maxAge: 600000, opacity: 0.72, label: 'Precip',
  endpoint: '/api/observed-precip', tileBase: '/tiles/precip/',
  coverageHeader: 'X-Precip-Coverage', presentHeader: 'X-Precip-Wet', smooth: true,
  noCoverage: 'no radar coverage', clear: 'no precipitation detected'
});
var observedCloud = createObservedLayer({
  layer: CLOUD_LAYER, maxAge: 900000, opacity: 1, label: 'Clouds', smooth: true,
  endpoint: '/api/observed-cloud', tileBase: '/tiles/cloud/',
  coverageHeader: 'X-Cloud-Coverage', presentHeader: 'X-Cloud-Present',
  noCoverage: 'no satellite coverage', clear: 'no clouds detected'
});
/* observed precipitation end */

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
  /* v34: FAA Sectional tiles are transparent outside US chart coverage (south of the
     border, ocean). Always draw the satellite base map underneath the Sectional layer,
     even in Map: Radar mode, so there is never a dark rectangular void there. */
  if (!S.photo && !(S.layers & 32)) { photoViewport = null; return; }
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

/* v35: FAA Sectional tiles stop at z12. When the view needs more detail than z12 can
   provide (overzoom > 1.5x), fade the chart out smoothly so the sharp satellite base
   underneath shows instead of a blurry, blocky upscaled chart. */
var sectionalFade = 1;
function sectionalDetailFade() {
  var z = tileZoomFor(8, 12), over = tileOverzoom(z);
  if (!(over > 1.5)) return 1;
  return clamp(1 - (over - 1.5) / 1.0, 0, 1);
}
function drawSectional() {
  if (!(S.layers & 32)) { sectionalFade = 1; return; }
  sectionalFade = sectionalDetailFade();
  /* v35 review: never fade the chart out where the satellite base is missing or
     still loading; otherwise the basemap shows dark gaps until imagery arrives. */
  if (sectionalFade < 1 && !(photoViewport && photoViewport.missing === 0 &&
      photoViewport.lower === 0 && photoViewport.ready > 0 && !photoViewport.detailLimited)) sectionalFade = 1;
  if (sectionalFade <= 0.01) return;
  ctx.save();
  drawTileLayer('sec', function (z, x, y) { return API + '/tiles/sectional/' + z + '/' + y + '/' + x + '?v=sec2'; }, 7, 12, (S.photo ? 0.72 : 0.85) * sectionalFade, null);
  ctx.restore();
}

function radarTileIsFallback(url, img) {
  // Radar tiles served by the IEM/NOAA fallback carry X-Radar-Fallback: 1 (and
  // X-Radar-Source: iem-.../noaa-...); their observation time is not the RainViewer
  // frame time. The flag is stored on the tile record when its response headers are
  // read, so it never depends on performance resource-timing entries.
  var t = tiles[url];
  return !!(t && t.ok && t.img === img && t.radarFallback);
}
var radarFallback = false;
function drawRain() {
  radarFallback = false;
  if (!S.rain) return;
  if (!rainInfo || !rainInfo.frame || !weatherFresh(weatherSourceMs(rainInfo.frame.time), 1200000)) { radarCoverage = 0; return; }
  var path = rainInfo.frame.path;
  radarCoverage = drawTileLayer('rain', function (z, x, y) { return API + '/tiles/rain' + path + '/256/' + Math.min(z, 7) + '/' + x + '/' + y + '/2/1_1.png'; }, 1, 7, S.rain === 1 ? 0.45 : 0.75, null);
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
    var half = Math.max(8, (ctx.measureText ? ctx.measureText(dirs[d][0]).width : 8) / 2 + 2);
    ctx.fillText(dirs[d][0], clamp(sq.x, half, W - half), clamp(sq.y, 9, H - 9));
  }
  /* ring labels along the NE diagonal-ish top, like the 7B: at the top of each ring */
  for (var k = 1; k <= 3; k++) {
    var lab = fmtRange(S.range * k / 3);
    var lp = destPoint(center.lat, center.lon, 28, R * k / 3);
    var sl = mapPoint(lp.lat, lp.lon);
    var labHalf = Math.max(8, (ctx.measureText ? ctx.measureText(lab).width : String(lab).length * 8) / 2 + 2);
    ctx.fillText(lab, clamp(sl.x, labHalf, W - labHalf), clamp(sl.y, 9, H - 9));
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

var hitBoxes = [], labelHitBoxes = [];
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
function onAircraftCanvas(point, margin) {
  return point.x >= -margin && point.y >= -margin && point.x <= W + margin && point.y <= H + margin;
}
/* v34: visible map frame between the bottom of #topbar and the top of #bottom (footer),
   in canvas CSS pixels, with a small margin. Aircraft symbols and callsign pills that
   would be sliced by (or show through) the translucent bars are not drawn. */
var MAP_FRAME_MARGIN = 5;
function mapFrameBounds() {
  var frame = { top: MAP_FRAME_MARGIN, bottom: H - MAP_FRAME_MARGIN, left: 2, right: W - 2 };
  try {
    var cr = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
    var oy = cr ? cr.top : 0, ox = cr ? cr.left : 0;
    var tb = $('topbar'), bb = $('bottom');
    if (tb && tb.getBoundingClientRect) {
      var tr = tb.getBoundingClientRect();
      if (tr.height > 0) frame.top = Math.max(frame.top, tr.bottom - oy + MAP_FRAME_MARGIN);
    }
    if (bb && bb.getBoundingClientRect) {
      var br = bb.getBoundingClientRect();
      if (br.height > 0 && br.top - oy < H) frame.bottom = Math.min(frame.bottom, br.top - oy - MAP_FRAME_MARGIN);
    }
    if (cr && cr.left) frame.left = Math.max(frame.left, -ox + 2);
  } catch (e) { /* geometry unavailable (non-DOM test harness) */ }
  return frame;
}
function rectInsideFrame(b, f) {
  return b.x >= f.left && b.y >= f.top && b.x + b.w <= f.right && b.y + b.h <= f.bottom;
}
var placedLabelRects = [];
/* v35: floating HUD controls drawn above the canvas are exclusion boxes for callsign
   labels, so a label never renders behind or on top of FREE MAP / Home, Controls,
   weather radar, status pills, banners or the replay panel. */
var HUD_OBSTACLE_IDS = ['follow-chip', 'btn-controls', 'btn-rain', 'banner', 'map-coverage', 'weather-data-pill', 'replay-panel'];
function hudObstacleRects() {
  var out = [];
  try {
    var cr = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : null;
    var ox = cr ? cr.left : 0, oy = cr ? cr.top : 0;
    for (var i = 0; i < HUD_OBSTACLE_IDS.length; i++) {
      var el = document.getElementById(HUD_OBSTACLE_IDS[i]);
      if (!el || !el.getBoundingClientRect) continue;
      if (el.classList && (el.classList.contains('hidden') || el.classList.contains('weather-pill-faded'))) continue;
      if (el.parentElement && el.parentElement.classList && el.parentElement.classList.contains('hidden')) continue;
      var r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) continue;
      out.push({ x: r.left - ox - 3, y: r.top - oy - 3, w: r.width + 6, h: r.height + 6 });
    }
    if (document.body && document.body.classList && document.body.classList.contains('controls-open')) {
      var sheet = document.getElementById('sheet');
      if (sheet && sheet.getBoundingClientRect && portrait) {
        var sr = sheet.getBoundingClientRect();
        if (sr.width > 0 && sr.height > 0) out.push({ x: sr.left - ox, y: sr.top - oy, w: sr.width, h: sr.height });
      }
      /* v35 round 9 (Qodex PR #21): in landscape the open control stack floats over the
         bottom-left of the map, so callsign labels must avoid it too. */
      var stack = portrait ? null : document.getElementById('control-stack');
      if (stack && stack.getBoundingClientRect &&
          !(stack.classList && stack.classList.contains('hidden'))) {
        var kr = stack.getBoundingClientRect();
        if (kr.width > 0 && kr.height > 0) out.push({ x: kr.left - ox, y: kr.top - oy, w: kr.width, h: kr.height });
      }
    }
  } catch (e) { /* geometry unavailable (non-DOM test harness) */ }
  return out;
}
/* v34 PR #11 HOLD: one frame-eligibility rule shared by rendering and the
   "N aircraft shown" status count, so an edge-clipped symbol that is not drawn
   (e.g. centre (8,195), left edge -3 at 844x390) is never counted as shown. */
function aircraftBaseSpan() { return clamp(Math.min(W, H) / 26, 20, 30); }
function aircraftRangeScale(rangeNm) {
  var r = rangeNm === undefined ? S.range / 10 : rangeNm;
  var t = clamp((r - 40) / 210, 0, 1);
  return 1 - 0.42 * t;
}
function aircraftWideOutlineT(rangeNm) {
  var r = rangeNm === undefined ? S.range / 10 : rangeNm;
  return clamp((r - 40) / 210, 0, 1);
}
function aircraftExemptFromScale(a) {
  return !!(a && (a.hex === followHex || a.hex === selected || a.emergency));
}
function aircraftSpan(a) {
  var base = aircraftBaseSpan();
  if (a && a.hex === followHex) return base * 1.15;
  if (aircraftExemptFromScale(a)) return base;
  return base * aircraftRangeScale();
}
function aircraftInMapFrame(a, frame, span) {
  if (!a || !altPasses(a)) return false;
  var p = project(a.dLat, a.dLon);
  if (!onAircraftCanvas(p, 40)) return false;
  var drawSpan = a ? aircraftSpan(a) : span;
  var half = drawSpan * 0.55;
  return rectInsideFrame({ x: p.x - half, y: p.y - half, w: half * 2, h: half * 2 }, frame);
}
function drawAircraft() {
  hitBoxes = []; labelHitBoxes = []; placedLabelRects = [];
  var frame = mapFrameBounds();
  var span = aircraftSpan();
  var wideT = aircraftWideOutlineT();
  var now = Date.now();
  ctx.font = '600 12px -apple-system, Helvetica, Arial, sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  var items = [], symbolRects = [], priority = [];
  for (var i = 0; i < order.length; i++) {
    var a = aircraft[order[i]];
    if (!aircraftInMapFrame(a, frame, span)) continue;
    var p = project(a.dLat, a.dLon);
    var followed = a.hex === followHex;
    var exempt = aircraftExemptFromScale(a);
    var drawSpan = aircraftSpan(a);
    var half = drawSpan * 0.55;
    var stale = liveAircraftStale(a, now);
    var col = followed ? '#ff2ed1' : stale ? '#94a3b8' : (a.emergency ? '#ff3b30' : ringColor());
    if (!followed) {
      if (exempt) {
        priority.push({ a: a, p: p, span: drawSpan, col: col });
      } else {
        drawSymbol(ctx, symbolFor(a.category), p.x, p.y, drawSpan, a.track, col, false, false, wideT);
        hitBoxes.push({ hex: a.hex, x: p.x, y: p.y, r: Math.max(22, drawSpan) });
      }
    }
    symbolRects.push({ x: p.x - half, y: p.y - half, w: half * 2, h: half * 2, hex: a.hex });
    var cap = (a.detailRestricted ? 'Identity withheld' : a.callsign || a.hex.toUpperCase()) + (a.track === null ? ' ?' : '') + (stale ? ' \u00b7 STALE' : '');
    items.push({ a: a, p: p, cap: cap, tw: ctx.measureText(cap).width + 8, ly: p.y + drawSpan / 2 + 11, rank: labelRank(a, p.x, p.y), span: drawSpan, followed: followed });
  }
  for (var pr = 0; pr < priority.length; pr++) {
    var pa = priority[pr];
    drawSymbol(ctx, symbolFor(pa.a.category), pa.p.x, pa.p.y, pa.span, pa.a.track, pa.col, pa.a.hex === selected, false, 0);
    hitBoxes.push({ hex: pa.a.hex, x: pa.p.x, y: pa.p.y, r: Math.max(22, pa.span) });
  }
  for (var f = 0; f < items.length; f++) {
    if (!items[f].followed) continue;
    var fp = items[f];
    var pulse = positionStale(fp.a, now) ? 0.25 : 0.35 + 0.45 * (0.5 + 0.5 * Math.sin(now / 260));
    ctx.beginPath(); ctx.arc(fp.p.x, fp.p.y, fp.span * 0.95, 0, 2 * Math.PI);
    ctx.strokeStyle = 'rgba(255,46,209,' + pulse.toFixed(3) + ')'; ctx.lineWidth = 3; ctx.stroke();
    drawSymbol(ctx, symbolFor(fp.a.category), fp.p.x, fp.p.y, fp.span, fp.a.track, '#ff2ed1', true, true, 0);
    hitBoxes.push({ hex: fp.a.hex, x: fp.p.x, y: fp.p.y, r: Math.max(22, fp.span) });
  }
  items.sort(function (u, v) { return v.rank - u.rank; });
  var placed = hudObstacleRects();
  function otherSymbols(hex) {
    return symbolRects.filter(function (r) { return r.hex !== hex; });
  }
  function candidates(it) {
    var below = it.p.y + it.span / 2 + 11, above = it.p.y - it.span / 2 - 11;
    var side = it.span / 2 + it.tw / 2 + 5;
    return [{ x: it.p.x, y: below }, { x: it.p.x, y: above }, { x: it.p.x + side, y: it.p.y }, { x: it.p.x - side, y: it.p.y }];
  }
  function choose(it, avoidSymbols) {
    var cs = candidates(it);
    for (var k = 0; k < cs.length; k++) {
      var box = { x: cs[k].x - it.tw / 2 - 2, y: cs[k].y - 10, w: it.tw + 4, h: 20 };
      if (!rectInsideFrame(box, frame)) continue;
      if (labelsOverlap(box, placed)) continue;
      if (avoidSymbols && labelsOverlap(box, otherSymbols(it.a.hex))) continue;
      return { x: cs[k].x, y: cs[k].y, box: box };
    }
    return null;
  }
  /* Followed aircraft label is always drawn (priority 1), placed at the first free spot. */
  var followedSpot = null;
  for (var m = 0; m < items.length; m++) {
    if (!items[m].followed) continue;
    var fl = items[m];
    followedSpot = choose(fl, true) || choose(fl, false);
    if (!followedSpot) {
      /* v35 review: the fallback may overlap other labels but never a HUD control. */
      var hudRects = hudObstacleRects();
      var fcs = candidates(fl);
      for (var fc = 0; fc < fcs.length && !followedSpot; fc++) {
        var fbc = { x: fcs[fc].x - fl.tw / 2 - 2, y: fcs[fc].y - 10, w: fl.tw + 4, h: 20 };
        if (rectInsideFrame(fbc, frame) && !labelsOverlap(fbc, hudRects)) followedSpot = { x: fcs[fc].x, y: fcs[fc].y, box: fbc };
      }
    }
    if (followedSpot) placed.push(followedSpot.box);
  }
  for (var n = 0; n < items.length; n++) {
    var it = items[n];
    if (it.followed) continue;
    var must = it.a.hex === selected || it.a.emergency;
    /* greedy: try below, above, right, left; prefer spots that also avoid other aircraft symbols */
    var spot = choose(it, true) || (must ? choose(it, false) : null);
    if (!spot && must) {
      var c0 = candidates(it)[1];
      var mb = { x: c0.x - it.tw / 2 - 2, y: c0.y - 10, w: it.tw + 4, h: 20 };
      if (rectInsideFrame(mb, frame) && !labelsOverlap(mb, placed)) spot = { x: c0.x, y: c0.y, box: mb };
    }
    if (!spot) continue; /* crowded: suppress the pill; the plane icon stays drawn and tappable */
    placed.push(spot.box);
    placedLabelRects.push({ hex: it.a.hex, text: it.cap, x: spot.box.x, y: spot.box.y, w: spot.box.w, h: spot.box.h });
    roundRect(ctx, spot.x - it.tw / 2, spot.y - 8, it.tw, 16, 3);
    ctx.fillStyle = 'rgba(4, 14, 24, 0.78)'; ctx.fill();
    ctx.fillStyle = it.a.emergency ? '#ff6b61' : '#e8f7ff';
    ctx.fillText(it.cap, spot.x, spot.y);
    labelHitBoxes.push({ hex: it.a.hex, x: spot.x - it.tw / 2, y: spot.y - 8, w: it.tw, h: 16 });
  }
  for (var q = 0; q < items.length; q++) {
    if (!items[q].followed || !followedSpot) continue;
    var fq = items[q], fs = followedSpot;
    placedLabelRects.push({ hex: fq.a.hex, text: fq.cap, x: fs.box.x, y: fs.box.y, w: fs.box.w, h: fs.box.h });
    roundRect(ctx, fs.x - fq.tw / 2, fs.y - 8, fq.tw, 16, 3);
    ctx.fillStyle = 'rgba(26, 0, 24, 0.92)'; ctx.fill();
    ctx.strokeStyle = '#ff2ed1'; ctx.lineWidth = 2; ctx.stroke();
    ctx.fillStyle = '#ff2ed1';
    ctx.fillText(fq.cap, fs.x, fs.y);
    labelHitBoxes.push({ hex: fq.a.hex, x: fs.x - fq.tw / 2 - 1, y: fs.y - 9, w: fq.tw + 2, h: 18 });
  }
}

function drawWx() {
  var on = S.layers;
  if (!(on & 31) && !drawAirportMarkers()) return;
  ctx.save();
  ctx.font = '600 12px -apple-system, Helvetica, Arial, sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  if (wxGrid && (on & FORECAST_LAYERS) && !wxGridFailed && weatherAreaContainsCenter(wxSourceArea)) {
    for (var i = 0; i < wxGrid.length; i++) {
      var c = wxGrid[i];
      if (!weatherFresh(c.sourceAt, 1800000)) continue;
      var p = project(c.lat, c.lon);
      if (p.x < -40 || p.y < -40 || p.x > W + 40 || p.y > H + 40) continue;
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
  /* Airports: draw every fresh station inside the viewport at every zoom level; a failed or
     out-of-area refresh no longer hides stations that are still on screen. */
  if (drawAirportMarkers() && metars) {
    for (var m = 0; m < metars.length; m++) {
      var s = metars[m];
      if (!Number.isFinite(s.lat) || !Number.isFinite(s.lon) || !weatherFresh(s.sourceAt, 5400000)) continue;
      var q = project(s.lat, s.lon);
      if (q.x < -30 || q.y < -30 || q.x > W + 30 || q.y > H + 30) continue;
      var col = airportColor() || (s.fltCat === 'VFR' ? '#22c55e' : s.fltCat === 'MVFR' ? '#3b82f6' : s.fltCat === 'IFR' ? '#ef4444' : s.fltCat === 'LIFR' ? '#d946ef' : '#9ca3af');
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
  paintLiveMap();
  requestAnimationFrame(frame);
}

var hudPainting = false;
function paintLiveMap() {
  hudPainting = true;
  try { paintLiveMapLayers(); } finally { hudPainting = false; }
  hudPaintedSignature = hudObstacleSignature();
}
function paintLiveMapLayers() {
  drawBasemap();
  drawSectional();
  observedCloud.draw();
  drawRain();
  observedPrecip.draw();
  drawSweep(Date.now());
  drawRings();
  drawWx();
  drawTrails();
  /* v35 MSI run 51010641680: the floating HUD (map-coverage text/visibility, FREE MAP
     chip, banner) used to be updated AFTER drawAircraft() placed the callsign labels,
     so a pill that grew or appeared (e.g. "Satellite coverage incomplete (loading)" ->
     "(unavailable)") could cover a label that was placed against the previous pill
     until the next frame. Settle the HUD first, and read the coverage pill every frame
     (it follows photoViewport computed by drawBasemap above and is not subject to the
     500 ms text throttle), so labels always avoid the HUD geometry that is painted. */
  updateDynamicText();
  updateCoverageReadout();
  drawAircraft();
}

/* v35 MSI run 51010641680 (second cause): floating HUD controls also change outside the
   animation frame, e.g. the pan pointermove that enters FREE MAP calls updateChrome(),
   which shows "FREE MAP · Home" and pushes #map-coverage down over labels placed while it
   sat higher. The browser paints that DOM change before the next animation frame, so the
   stale labels were visible under the moved pill. Observe the HUD controls and, when their
   geometry/visibility signature differs from the one the labels were placed against,
   repaint the live map synchronously (microtask, before paint) so labels are re-placed
   against the HUD that is actually shown. */
var hudPaintedSignature = null, hudRepaintQueued = false, hudRepaintCount = 0;
function hudObstacleSignature() {
  var parts = [];
  try {
    for (var i = 0; i < HUD_OBSTACLE_IDS.length; i++) {
      var el = document.getElementById(HUD_OBSTACLE_IDS[i]);
      if (!el || !el.getBoundingClientRect) { parts.push('-'); continue; }
      var hidden = (el.classList && (el.classList.contains('hidden') || el.classList.contains('weather-pill-faded'))) ||
        (el.parentElement && el.parentElement.classList && el.parentElement.classList.contains('hidden'));
      var r = el.getBoundingClientRect();
      parts.push(hidden ? 'h' : [Math.round(r.left * 2), Math.round(r.top * 2), Math.round(r.width * 2), Math.round(r.height * 2)].join(','));
    }
    var controlsOpen = !!(document.body && document.body.classList && document.body.classList.contains('controls-open'));
    parts.push(String(controlsOpen));
    /* v35 Qodex PR #17: label placement also avoids the open portrait controls sheet,
       so its bounds belong in the signature even when no tracked control moves. */
    if (controlsOpen && portrait) {
      var sheet = document.getElementById('sheet');
      if (sheet && sheet.getBoundingClientRect) {
        var sr = sheet.getBoundingClientRect();
        parts.push(['sheet', Math.round(sr.left * 2), Math.round(sr.top * 2), Math.round(sr.width * 2), Math.round(sr.height * 2)].join(','));
      }
    }
    /* v35 round 9: track the open landscape control stack geometry for HUD repaints. */
    if (controlsOpen && !portrait) {
      var stackSig = document.getElementById('control-stack');
      if (stackSig && stackSig.getBoundingClientRect) {
        var skr = stackSig.getBoundingClientRect();
        parts.push(['control-stack', Math.round(skr.left * 2), Math.round(skr.top * 2), Math.round(skr.width * 2), Math.round(skr.height * 2)].join(','));
      }
    }
  } catch (e) { return null; }
  return parts.join('|');
}
function hudChangedSincePaint() {
  if (replay || hudPaintedSignature === null || !ctx) return false;
  var sig = hudObstacleSignature();
  return sig !== null && sig !== hudPaintedSignature;
}
function repaintForHudChange() {
  hudRepaintQueued = false;
  if (!hudChangedSincePaint()) return;
  hudRepaintCount++;
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  paintLiveMap();
}
/* Called synchronously right after code changes a HUD control, so the repaint happens in
   the same task as the DOM change (before MutationObserver records and before paint). */
function syncHudRepaint() {
  if (hudPainting || !hudChangedSincePaint()) return;
  repaintForHudChange();
}
function queueHudRepaint() {
  if (hudPainting) return;
  if (hudRepaintQueued || !hudChangedSincePaint()) return;
  hudRepaintQueued = true;
  if (typeof queueMicrotask === 'function') queueMicrotask(repaintForHudChange);
  else Promise.resolve().then(repaintForHudChange);
}
function observeHudObstacles() {
  if (typeof MutationObserver !== 'function' || typeof document === 'undefined' || !document.body) return;
  var mo = new MutationObserver(queueHudRepaint);
  var opts = { attributes: true, childList: true, characterData: true, subtree: true };
  for (var i = 0; i < HUD_OBSTACLE_IDS.length; i++) {
    var el = document.getElementById(HUD_OBSTACLE_IDS[i]);
    if (el) mo.observe(el, opts);
  }
  var live = document.getElementById('live-hud');
  if (live) mo.observe(live, opts);
  mo.observe(document.body, { attributes: true, attributeFilter: ['class'] });
  if (typeof ResizeObserver === 'function') {
    var ro = new ResizeObserver(queueHudRepaint);
    for (var j = 0; j < HUD_OBSTACLE_IDS.length; j++) {
      var e2 = document.getElementById(HUD_OBSTACLE_IDS[j]);
      if (e2) ro.observe(e2);
    }
    var sheetEl = document.getElementById('sheet'); /* v35 Qodex PR #17 */
    if (sheetEl) ro.observe(sheetEl);
    var stackEl = document.getElementById('control-stack'); /* v35 round 9 */
    if (stackEl) ro.observe(stackEl);
  }
}
observeHudObstacles();

/* ---------------------------------------------------------------- chrome text */
var lastTextTick = 0;
function updateDynamicText() {
  var now = Date.now();
  if (now - lastTextTick < 500) return;
  lastTextTick = now;
  expireLiveAircraft(now);
  scanAlerts(now / 1000);
  updateTrafficText();
  updateCoverageReadout();
  if (lastUpdate) {
    var age = Math.round((now - lastUpdate) / 1000);
    var feedStale = !feedOk || now - lastUpdate + lastSourceLagMs > 60000;
    $('btm-age').textContent = compactFooter()
      ? (feedStale ? 'Stale ' + age + 's' : age + 's ago')
      : (feedStale ? 'Feed stale · updated ' + age + ' s ago' : 'Updated ' + age + ' s ago');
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
  reserveHudHeight();
  fitFooterText();
  recoverUnscannedViewport();
}

/* v35: FREE MAP safety net. If the map centre is outside the last ADS-B search and no
   poll is scheduled or in flight (a dropped pointerup, a superseded generation, or a
   failed request whose retry was cancelled), schedule a rescan centred on the view. */
var lastCoverageRecoveryAt = 0;
function recoverUnscannedViewport() {
  clearOrphanedMapGesture();
  if (replay || document.visibilityState === 'hidden' || mapGestureInProgress()) return;
  if (!trafficCoverageNotice() || viewportAircraftRequest) return;
  var now = Date.now();
  if (now < Math.max(forcedViewportScan ? adsbHardHoldUntil : adsbRetryUntil, aircraftRetryAt)) return;
  /* v35 review: the 4 s grace belongs to the current poll timer. A fired or replaced
     timer (or no timer) restarts it, so a fresh timer is never cancelled early. */
  if (pollTimer == null) {
    /* No poll is scheduled. A dropped gesture or an early poll return used to
       leave the timer empty, and this branch returned without rescheduling,
       so FREE MAP stayed on "Outside last ADS-B search: not scanned". */
    pollTimerStaleSince = 0; pollTimerObserved = null;
    if (now - lastCoverageRecoveryAt < 3000) return;
    lastCoverageRecoveryAt = now;
    panWeatherPending = true;
    schedule(0);
    return;
  }
  else if (pollTimerObserved !== pollTimer || !pollTimerStaleSince) {
    pollTimerObserved = pollTimer; pollTimerStaleSince = now; return;
  } else if (pollTimerDueAt > 0 ? now < pollTimerDueAt + 4000 : now - pollTimerStaleSince < 4000) return;
  if (now - lastCoverageRecoveryAt < 3000) return;
  lastCoverageRecoveryAt = now;
  panWeatherPending = true;
  schedule(0);
}
var pollTimerStaleSince = 0, pollTimerObserved = null, pollTimerDueAt = 0;

function visibleCount(now) {
  var n = 0, frame = mapFrameBounds(), span = aircraftSpan();
  for (var i = 0; i < order.length; i++) {
    var a = aircraft[order[i]];
    // v34 PR #11 HOLD: count exactly the aircraft the renderer draws in the map frame.
    if (a && !liveAircraftStale(a, now) && aircraftInMapFrame(a, frame, span)) n++;
  }
  return n;
}
function reserveHudHeight() {
  var hud = $('live-hud');
  if (!hud || !document.body || !document.body.style || !document.body.style.setProperty) return;
  var height = Math.ceil((hud.offsetTop || 0) + (hud.offsetHeight || 0));
  if (height !== reservedHudBottom) {
    reservedHudBottom = height;
    document.body.style.setProperty('--hud-bottom', height + 'px');
  }
}
var reservedHudBottom = -1;
function updateFollowChip() {
  var chip = $('follow-chip'), target = aircraft[followHex];
  if (followHex) {
    chip.textContent = 'FOLLOWING  ' + ((target && target.detailRestricted) ? 'Identity withheld' : (target && target.callsign) || followHex.toUpperCase()) +
      (positionStale(target, Date.now()) ? ' · STALE' : '') + '  ✕ STOP';
    chip.setAttribute('aria-label', 'Stop following' + (positionStale(target, Date.now()) ? ', position stale' : ''));
    show(chip, true);
  } else if (freeMap) {
    chip.textContent = 'FREE MAP · Home';
    chip.setAttribute('aria-label', 'Return to saved home map');
    show(chip, true);
  } else show(chip, false);
}
/* v35: narrow iPhone portrait footers use compact status wording so no item is ellipsized. */
function compactFooter() { return !!portrait && W > 0 && W <= 480; }
/* If compact text still overflows (very narrow screens, long clock zone), shrink the
   footer font in 0.5px steps down to 8.5px instead of truncating with an ellipsis. */
var lastFooterFitKey = null;
function fitFooterText() {
  var bar = $('bottom');
  if (!bar || !bar.style || !bar.querySelectorAll) return;
  /* v35 round 9 (Qodex PR #21): skip the synchronous refit when the footer text and
     available width are unchanged since the last fit. */
  var fitKey = (portrait ? 'p|' : 'l|') + bar.clientWidth + 'x' + bar.clientHeight + '|' + bar.textContent;
  if (fitKey === lastFooterFitKey) return;
  lastFooterFitKey = fitKey;
  bar.style.fontSize = '';
  var spans = bar.querySelectorAll('span'), i, over = false;
  for (i = 0; i < spans.length; i++) if (spans[i].scrollWidth > spans[i].clientWidth + 1) over = true;
  if (!over) return;
  var size = parseFloat(window.getComputedStyle && window.getComputedStyle(bar).fontSize) || 13;
  for (var step = 0; step < 9 && over; step++) {
    size -= 0.5;
    if (size < 8.5) break;
    bar.style.fontSize = size + 'px';
    over = false;
    for (i = 0; i < spans.length; i++) if (spans[i].scrollWidth > spans[i].clientWidth + 1) over = true;
  }
}
function updateRangeReadouts() {
  var r = fmtRange(S.range), text = r + ' NM ☰';
  if ($('btn-range').textContent !== text) $('btn-range').textContent = text;
  $('btn-range-cycle').textContent = r + ' NM radius';
  $('btm-range').textContent = 'RANGE ' + r + ' NM' + (S.alt ? '  |  ALT ' + ALT_LABELS[S.alt] : '');
}
function updateTrafficText() {
  var now = Date.now(), count = visibleCount(now);
  var status = 'Traffic unavailable';
  if (!feedOk && feedFails > 0 || lastUpdate && now - lastUpdate + lastSourceLagMs > 60000)
    status = 'Traffic stale · latest search unavailable';
  else if (count) status = count + (controlsOpen ? ' aircraft in map area' : ' aircraft shown');
  else if (feedOk && lastAircraftScanEmpty && !trafficCoverageNotice())
    status = 'No aircraft detected in this search';
  else if (order.length || (feedOk && !lastAircraftScanEmpty && !trafficCoverageNotice()))
    status = 'No current aircraft shown';  /* v31: unpositioned detections are not "zero aircraft" */
  else if (trafficCoverageNotice()) status = 'Aircraft coverage not confirmed';
  if ($('traffic').textContent !== status) $('traffic').textContent = status;
}
function updateConnectionText() {
  var el = $("btm-wifi");
  if (!el) return;
  var online = navigator.onLine !== false;
  el.textContent = !online ? "Offline" : !feedOk && feedFails ? (compactFooter() ? "Retrying" : "Live feed retrying...") : (API ? (compactFooter() ? "Proxy" : "Proxy " + API.replace(/^https?:\/\//, "")) : "Online");
  fitFooterText();
}

function updateChrome() {
  chromeBatchDepth++;
  try {
    updateRangeReadouts();
    $('btn-home').textContent = S.home ? 'Home' : 'Set home location';
    $('btn-mode').textContent = S.photo ? 'Map: Photo' : 'Map: Radar';
    $('btn-alert').classList.toggle('on', !!(S.alerts & 1));
    $('btn-emrg').classList.toggle('on', !!(S.alerts & 2));
    $('btn-wx').classList.toggle('on', !!S.rain);
    $('btn-rain').innerHTML = !S.rain ? 'Weather radar<br>Off' : S.rain === 1 ? 'Weather radar<br>On (45%)' : 'Weather radar<br>On (75%)';
    $('btn-controls').textContent = controlsOpen ? 'Done' : 'Controls';
    updateConnectionText();
    var homeLine = S.home ? (S.homeLabel || (S.home.lat.toFixed(4) + ', ' + S.home.lon.toFixed(4))) : 'No home location set';
    $('home-current').textContent = 'Current home: ' + homeLine;
    $('home-confirm').textContent = S.home ? ('Current home: ' + homeLine) : '';
    updateTrafficText();
    var lbs = document.querySelectorAll('.layer');
    for (var i = 0; i < lbs.length; i++) lbs[i].classList.toggle('on', !!(S.layers & (1 << i)));
    updateFollowChip();
    var detOpen = !$('detail-panel').classList.contains('hidden'), wxOpen = !$('weather-panel').classList.contains('hidden');
    var aptShown = !!$('airport-panel') && !$('airport-panel').classList.contains('hidden');
    document.body.classList.toggle('controls-open', controlsOpen);
    document.body.classList.toggle('following', !!followHex);
    document.body.classList.toggle('sheet-open', detOpen || wxOpen || aptShown);
    if (detOpen || wxOpen || aptShown) {
      var sh = (detOpen ? $('detail-panel') : aptShown ? $('airport-panel') : $('weather-panel')).offsetHeight;
      document.body.style.setProperty('--sheet-h', sh + 'px');
    }
    show($('setup'), !S.home);
    syncPanels();
    syncChoiceButtons();
  } finally {
    chromeBatchDepth--;
  }
  if (!chromeBatchDepth && typeof syncHudRepaint === 'function') syncHudRepaint();
}
function syncPanels() {
  var sel = !!(selected && aircraft[selected]);
  if (selected && !aircraft[selected]) { selected = ''; sel = false; }
  var aptOpen = !!selectedAirport && !sel && !!$('airport-panel');
  show($('detail-panel'), sel);
  show($('airport-panel'), aptOpen);
  show($('weather-panel'), controlsOpen && !sel && !aptOpen);
  show($('layers-panel'), controlsOpen && !overlayOpen());
  show($('toolbar'), controlsOpen);
  show($('btn-rain'), controlsOpen);
  detailScrollSync();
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
  var pb = document.querySelectorAll('[data-airport]');
  for (var pbi = 0; pbi < pb.length; pbi++) pb[pbi].classList.toggle('on', +pb[pbi].getAttribute('data-airport') === S.airport);
}

// Keep only a display-safe registration already present in the live feed.
function registrationLabel(v) {
  return typeof v === 'string' && v.length <= 16 && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>]/u.test(v) ? v.trim() : '';
}

/* ---------------------------------------------------------------- details (flight_aircraft_detail parity) */
/* v31: on-demand airline & callsign-route lookup for a selected commercial
   flight. Never queried for private, restricted, or withheld identities. */
var routeCache = Object.create(null), routePending = Object.create(null), routeOrder = [], routeRetryAt = Object.create(null);
/* v34 PR #11 HOLD: partial (airline-only / missing an endpoint) route answers are
   re-checked after a short TTL so full endpoints appear once an alternate recovers. */
var routeCacheAt = Object.create(null), ROUTE_PARTIAL_TTL_MS = 60000;
function routePartial(r) {
  return !!r && typeof r === 'object' && !(routeAirportLabel(r.origin) && routeAirportLabel(r.destination));
}
function routePartialExpired(cs) {
  return routePartial(routeCache[cs]) && Date.now() - (routeCacheAt[cs] || 0) >= ROUTE_PARTIAL_TTL_MS;
}
function routeLookupCallsign(a) {
  if (!a || a.detailRestricted || a.callsignStale || replayHistory.identityHeld(a.hex, Date.now())) return '';
  if (typeof a.hex !== 'string' || !/^[a-f0-9]{6}$/i.test(a.hex)) return '';
  var cs = typeof a.callsign === 'string' ? a.callsign.trim().toUpperCase() : '';
  if (!/^[A-Z]{3}[0-9][A-Z0-9]{0,4}$/.test(cs)) return '';
  /* v31 HOLD: whole-token privacy labels only, so PIA123 (Pakistan
     International Airlines) is still looked up. */
  if (/^(?:BLOCKED|MASKED|REDACTED|PRIVATE|LADD|PIA)(?:\b|[_-])/.test(cs)) return '';
  return cs;
}
function routeAirportCode(ap) {
  if (!ap || typeof ap !== 'object') return '';
  var code = typeof ap.icao_code === 'string' && ap.icao_code ? ap.icao_code : ap.iata_code;
  return typeof code === 'string' ? code.replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 4) : '';
}
/* v32: prominent Airline / Departure / Arrival block at the top of the card. */
function routeAirportLabel(ap) {
  if (!ap || typeof ap !== 'object') return '';
  function code(v) { return typeof v === 'string' ? v.replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 4) : ''; }
  var icao = code(ap.icao_code), iata = code(ap.iata_code);
  function clean(v, n) {
    return typeof v === 'string' ?
      v.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n) : '';
  }
  var city = clean(ap.municipality, 40);
  /* Airport names: region = US/CA/AU state or province (else country); name = airport name. */
  var region = clean(ap.region, 24), name = clean(ap.name, 60);
  var codes = iata && icao && iata !== icao ? iata + ' / ' + icao : (icao || iata);
  var place = city && region && city.toLowerCase() !== region.toLowerCase() ? city + ', ' + region : (city || region);
  if (name && place && name.toLowerCase() !== place.toLowerCase() && name.toLowerCase() !== city.toLowerCase()) {
    place = place + ' \u2014 ' + name;
  } else if (!place && name) {
    place = name;
  }
  if (place && codes) return place + ' (' + codes + ')';
  if (place || codes) return place || codes;
  /* v34 Codex HOLD: name-only endpoints (no ICAO/IATA/municipality) still render (handled above). */
  return '';
}
function routeBlockText(cs) {
  var r = routeCache[cs];
  if (!r) return '';
  var from = routeAirportLabel(r.origin), to = routeAirportLabel(r.destination);
  var airline = typeof r.airline === 'string' ?
    r.airline.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
  var lines = [];
  if (airline) lines.push('Airline: ' + airline);
  /* v34 Codex HOLD: an airline-only response still shows the airline instead of nothing. */
  if (from) lines.push('Departure: ' + from);
  if (to) lines.push('Arrival: ' + to);
  if (!lines.length) return '';
  if (from && to) lines.push('(callsign route)');
  return lines.join('\n');
}
function renderRouteBlock(text) {
  var el = $('detail-route');
  if (!el) return;
  if (el.textContent !== text) el.textContent = text;
  show(el, !!text);
}
function routeLine(cs) {
  var r = routeCache[cs];
  if (!r) return '';
  var from = routeAirportCode(r.origin), to = routeAirportCode(r.destination);
  if (!from || !to) return '';
  var airline = typeof r.airline === 'string' ? r.airline.replace(/[\r\n]+/g, ' ').trim().slice(0, 60) : '';
  return (airline ? airline + ' · ' : '') + from + ' → ' + to + ' (callsign route)';
}
/* Route position check: the lookup carries the aircraft's live position and track so the
   server can reject a callsign route that does not fit where the plane is or where it is
   heading. The cache is keyed by aircraft + coarse position/track, so a route accepted (or
   rejected) at one position is never reused for the same callsign somewhere else. */
var routeCacheKey = Object.create(null), routeSeq = Object.create(null);
function routePositionKey(a) {
  if (!a || !Number.isFinite(a.lat) || !Number.isFinite(a.lon)) return String(a && a.hex || '') + ':nopos';
  var tr = Number.isFinite(a.track) ? String(Math.round(((a.track % 360) + 360) % 360 / 30) % 12) : 'x';
  return String(a.hex || '') + ':' + a.lat.toFixed(1) + ':' + a.lon.toFixed(1) + ':' + tr;
}
function routeQuery(cs, a) {
  var q = '/api/route?callsign=' + encodeURIComponent(cs);
  if (a && Number.isFinite(a.lat) && Number.isFinite(a.lon) && Math.abs(a.lat) <= 90 && Math.abs(a.lon) <= 180) {
    q += '&lat=' + a.lat.toFixed(4) + '&lon=' + a.lon.toFixed(4);
    if (Number.isFinite(a.track)) q += '&track=' + (((a.track % 360) + 360) % 360).toFixed(1);
  }
  return q;
}
function routeCachedFor(cs, a) {
  return (cs in routeCache) && routeCacheKey[cs] === routePositionKey(a);
}
function requestRoute(cs, a) {
  var key = routePositionKey(a);
  var samePlace = (cs in routeCache) && routeCacheKey[cs] === key;
  if (!cs || (samePlace && !routePartialExpired(cs)) || routePending[cs] ||
      (routeRetryAt[cs] && routeRetryAt[cs].key === key && Date.now() < routeRetryAt[cs].at)) return;
  var refreshing = samePlace;
  routePending[cs] = key;
  /* One lookup per callsign at a time (as before); when it settles, renderDetail asks again
     if the selected aircraft or its position key still needs its own answer. */
  var seq = (routeSeq[cs] || 0) + 1;
  routeSeq[cs] = seq;
  fetch(API + routeQuery(cs, a), { cache: 'no-store' }).then(function (res) {
    if (res.status === 200) return res.json();
    if (res.status === 404 || res.status === 400) return null;
    throw new Error('route unavailable');
  }).then(function (data) {
    if (routeSeq[cs] !== seq) return; /* a newer lookup for this callsign superseded this answer */
    var fresh = data && data.kind === 'callsign-route' ? data : null;
    /* A refresh that failed or came back empty keeps the cached partial answer. */
    if (!(refreshing && routeCache[cs] && !fresh)) routeCache[cs] = fresh;
    routeCacheKey[cs] = key;
    routeCacheAt[cs] = Date.now();
    if (routeOrder.indexOf(cs) < 0) routeOrder.push(cs);
    if (routeOrder.length > 64) { var old = routeOrder.shift(); delete routeCache[old]; delete routeCacheKey[old]; }
  }).catch(function () {
    if (routeSeq[cs] === seq) routeRetryAt[cs] = { key: key, at: Date.now() + 60000 }; /* unavailable: omit quietly */
  }).then(function () {
    if (routePending[cs] === key) delete routePending[cs];
    if (selected && aircraft[selected]) renderDetail();
  });
}
/* AGL: approximate height above terrain = altitude minus terrain elevation at the aircraft
   position (same-origin /api/elevation, ~1 km grid cache, in-flight deduped). */
var terrainElevCache = new Map(), terrainElevPending = Object.create(null);
function fmtFeet(n) { return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
function requestTerrainElevation(hex, lat, lon, key) {
  if (terrainElevPending[key]) return;
  terrainElevPending[key] = true;
  fetch(API + '/api/elevation?lat=' + lat.toFixed(4) + '&lon=' + lon.toFixed(4), { cache: 'no-store' })
    .then(function (res) { return res.status === 200 ? res.json() : null; })
    .then(function (d) { terrainElevCache.set(key, d && d.ok === true && Number.isFinite(d.elev_ft) ? d.elev_ft : null); })
    .catch(function () { terrainElevCache.set(key, null); })
    .then(function () {
      delete terrainElevPending[key];
      if (terrainElevCache.size > 500) terrainElevCache.delete(terrainElevCache.keys().next().value);
      var cur = selected && aircraft[selected];
      if (cur && (selected === hex || (Number.isFinite(cur.lat) && Number.isFinite(cur.lon) &&
          cur.lat.toFixed(2) + ',' + cur.lon.toFixed(2) === key))) renderDetail();
    });
}
function altitudeDetail(a) {
  if (a.ground) return 'On ground';
  if (!a.altKnown) return 'Unknown';
  var text = fmtFeet(a.alt) + ' ft MSL', key = a.lat.toFixed(2) + ',' + a.lon.toFixed(2);
  if (!Number.isFinite(a.lat) || !Number.isFinite(a.lon)) return text;
  if (!terrainElevCache.has(key)) { requestTerrainElevation(a.hex, a.lat, a.lon, key); return text; }
  var elev = terrainElevCache.get(key);
  if (!Number.isFinite(elev)) return text;
  var base = a.altGeom != null ? a.altGeom : a.alt;
  return text + ' (~' + fmtFeet(Math.max(0, Math.round(base - elev))) + ' ft AGL)';
}
/* FC-80: scheduled departure/arrival, delays and updated arrival for the selected or
   followed airline flight (server /api/flight-times, SkyLink). Looked up only from the
   open detail card, never for every aircraft on the map. Times are local airport times
   and are always labelled with the airports SkyLink returned. */
var ftCache = Object.create(null), ftPending = Object.create(null), ftKey = Object.create(null),
    ftAt = Object.create(null), ftRetryAt = Object.create(null), ftOrder = [];
var FT_TTL_MS = 12 * 60000, FT_NONE_TTL_MS = 5 * 60000, FT_MEANINGFUL_MIN = 5;
function ftClock(v) {
  return typeof v === 'string' && /^\d{2}:\d{2}$/.test(v) ? v : '';
}
function ftDate(v) {
  return typeof v === 'string' && /^\d{1,2} [A-Z][a-z]{2}$/.test(v) ? v : '';
}
function ftDelay(v) {
  return typeof v === 'number' && isFinite(v) && Math.abs(v) < 1440 ? Math.round(v) : null;
}
function ftCodes(ap) {
  var out = [];
  if (!ap || typeof ap !== 'object') return out;
  ['iata_code', 'icao_code'].forEach(function (k) {
    var c = typeof ap[k] === 'string' ? ap[k].replace(/[^A-Z0-9]/gi, '').toUpperCase() : '';
    if (c) out.push(c);
    if (c.length === 4 && c.charAt(0) === 'K') out.push(c.slice(1));
  });
  return out;
}
function ftSameAirport(a, b) {
  var x = ftCodes(a), y = ftCodes(b);
  return x.some(function (c) { return y.indexOf(c) >= 0; });
}
function ftAirportTag(ap) {
  var codes = ftCodes(ap);
  return codes.length ? codes[0] : '';
}
function ftCachedFor(cs, a) {
  if (!(cs in ftCache) || ftKey[cs] !== routePositionKey(a)) return false;
  var age = Date.now() - (ftAt[cs] || 0);
  return age < (ftCache[cs] ? FT_TTL_MS : FT_NONE_TTL_MS);
}
function requestFlightTimes(cs, a) {
  var key = routePositionKey(a);
  if (!cs || ftCachedFor(cs, a) || ftPending[cs] ||
      (ftRetryAt[cs] && ftRetryAt[cs].key === key && Date.now() < ftRetryAt[cs].at)) return;
  ftPending[cs] = key;
  var q = '/api/flight-times?callsign=' + encodeURIComponent(cs);
  if (a && Number.isFinite(a.lat) && Number.isFinite(a.lon) && Math.abs(a.lat) <= 90 && Math.abs(a.lon) <= 180) {
    q += '&lat=' + a.lat.toFixed(4) + '&lon=' + a.lon.toFixed(4);
    if (Number.isFinite(a.track)) q += '&track=' + (((a.track % 360) + 360) % 360).toFixed(1);
  }
  fetch(API + q, { cache: 'no-store' }).then(function (res) {
    if (res.status === 200) return res.json();
    if (res.status === 400 || res.status === 404) return null;
    throw new Error('flight times unavailable');
  }).then(function (data) {
    var fresh = data && data.ok === true && data.kind === 'flight-times' &&
      data.departure && data.arrival ? data : null;
    ftCache[cs] = fresh;
    ftKey[cs] = key;
    ftAt[cs] = Date.now();
    if (ftOrder.indexOf(cs) < 0) ftOrder.push(cs);
    if (ftOrder.length > 64) {
      var old = ftOrder.shift();
      delete ftCache[old]; delete ftKey[old]; delete ftAt[old];
    }
  }).catch(function () {
    ftRetryAt[cs] = { key: key, at: Date.now() + 60000 };
  }).then(function () {
    if (ftPending[cs] === key) delete ftPending[cs];
    if (selected && aircraft[selected]) renderDetail();
  });
}
/* Returns the route block text, merging SkyLink times when usable. */
function applyFlightTimes(cs, a, routeBlock) {
  if (!ftCachedFor(cs, a)) return routeBlock;
  var t = ftCache[cs];
  if (!t) return routeBlock;
  var r = routeCachedFor(cs, a) ? routeCache[cs] : null;
  var prefer = t.prefer_leg === true && t.leg_check === 'position-verified';
  var matches = !!r && ftSameAirport(r.origin, t.departure) && ftSameAirport(r.destination, t.arrival);
  var routeHasEnds = !!r && !!(routeAirportLabel(r.origin) && routeAirportLabel(r.destination));
  var routeVerified = !!r && r.route_check === 'position-verified';
  /* SkyLink times appear only on a verified leg: SkyLink's own airports were
     checked against the aircraft position, or the displayed route is the same
     leg and that route was itself position-verified. An unverified SkyLink leg
     is not shown just because the card has no route, or because a matching
     route was not position-checked. */
  if (!prefer && !(matches && routeVerified)) return routeBlock;
  var dep = routeAirportLabel(t.departure), arr = routeAirportLabel(t.arrival);
  if (!dep || !arr) return routeBlock;
  var lines = [];
  if (prefer || !routeHasEnds) {
    var airline = r && typeof r.airline === 'string' ?
      r.airline.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60) : '';
    if (airline) lines.push('Airline: ' + airline);
    lines.push('Departure: ' + dep);
    lines.push('Arrival: ' + arr);
  } else {
    lines = routeBlock ? routeBlock.split('\n').filter(function (l) { return l !== '(callsign route)'; }) : [];
    if (!lines.length) return routeBlock;
  }
  var depTag = ftAirportTag(t.departure), arrTag = ftAirportTag(t.arrival);
  var sd = ftClock(t.scheduled_departure), sa = ftClock(t.scheduled_arrival);
  if (sd) lines.push('Scheduled departure: ' + sd + (depTag ? ' ' + depTag : ''));
  var depDelay = ftDelay(t.departure_delay_min), actualDep = ftClock(t.actual_departure);
  if (depDelay !== null && actualDep && Math.abs(depDelay) >= FT_MEANINGFUL_MIN) {
    lines.push((depDelay > 0 ? 'Departure ' + depDelay + ' min late: ' : 'Departure ' + (-depDelay) + ' min early: ') + actualDep);
  }
  if (sa) lines.push('Scheduled arrival: ' + sa + (arrTag ? ' ' + arrTag : ''));
  var arrDelay = ftDelay(t.arrival_delay_min), est = ftClock(t.estimated_arrival);
  if (arrDelay !== null && est && Math.abs(arrDelay) >= FT_MEANINGFUL_MIN) {
    lines.push((arrDelay > 0 ? 'Arrival delay: ' + arrDelay + ' min' : 'Arriving early: ' + (-arrDelay) + ' min'));
    var estDate = ftDate(t.estimated_arrival_date);
    lines.push('Updated arrival: ' + est + (estDate ? ' (' + estDate + ')' : '') + (arrTag ? ' ' + arrTag : ''));
  }
  if (!sd && !sa) return routeBlock;
  lines.push('Times are local airport times');
  return lines.join('\n');
}

/* FC-82: show mph beside every decoded speed in knots (knots stay first). */
var KT_TO_MPH = 1.15078;
function speedKtMph(kt) {
  return Math.round(kt) + ' kt (' + Math.round(kt * KT_TO_MPH) + ' mph)';
}
function withMph(text) {
  if (typeof text !== 'string' || !text) return text;
  return text.replace(/(\d+(?:\.\d+)?)\s*kt\b(?!\s*\()/g, function (m, n) {
    return n + ' kt (' + Math.round(parseFloat(n) * KT_TO_MPH) + ' mph)';
  });
}

/* FC-82: keep the aircraft detail pane scroll position across refreshes. While a
   followed aircraft moves, its route position key changes and the route block is
   hidden until the new lookup returns; the pane shrinks and the browser clamps
   scrollTop to 0, so the pane jumped back to the top when the route came back.
   The user's scroll offsets are remembered from scroll events (clamps caused by
   shrinking content are ignored) and restored after every render / panel sync.
   They reset only when a different aircraft is selected or the panel is newly opened. */
var detailScroll = { hex: '', open: false, lock: false, pos: { panel: 0, body: 0, sheet: 0 } };
function detailScrollEls() {
  return { panel: $('detail-panel'), body: $('detail-body'), sheet: $('sheet') };
}
function detailScrollMax(el) { return el ? Math.max(0, el.scrollHeight - el.clientHeight) : 0; }
function detailScrollRemember(ev) {
  var p = $('detail-panel');
  if (detailScroll.lock || !p || p.classList.contains('hidden') || !selected) return;
  var els = detailScrollEls(), key = null, el = ev && ev.currentTarget;
  for (var k in els) if (els[k] && els[k] === el) key = k;
  if (!key) return;
  var top = Math.max(0, el.scrollTop), remembered = detailScroll.pos[key], max = detailScrollMax(el);
  /* A shrink clamp parks the element at its new bottom, which is above the remembered
     offset and below what the content could previously hold. A user scrolling up ends
     above that bottom (or the content can still hold the remembered offset). */
  var clamped = top < remembered - 1 && max < remembered - 1 && top >= max - 1;
  if (!clamped) detailScroll.pos[key] = top;
  detailScroll.hex = selected;
}
function detailScrollRestore() {
  var p = $('detail-panel');
  if (!p || p.classList.contains('hidden') || !selected || detailScroll.hex !== selected) return;
  var els = detailScrollEls();
  detailScroll.lock = true;
  try {
    for (var k in els) {
      var el = els[k], want = detailScroll.pos[k];
      if (el && want > 0 && Math.abs(el.scrollTop - want) > 0.5) el.scrollTop = want;
    }
  } finally { detailScroll.lock = false; }
}
function detailScrollReset() {
  detailScroll.hex = selected || '';
  var els = detailScrollEls();
  detailScroll.lock = true;
  try {
    for (var k in els) { detailScroll.pos[k] = 0; if (els[k]) els[k].scrollTop = 0; }
  } finally { detailScroll.lock = false; }
}
function detailScrollSync() {
  var p = $('detail-panel');
  var open = !!p && !!selected && !!aircraft[selected] && !p.classList.contains('hidden');
  if (open && (!detailScroll.open || detailScroll.hex !== selected)) detailScrollReset();
  else if (open) detailScrollRestore();
  detailScroll.open = open;
}
(function () {
  var els = detailScrollEls();
  for (var k in els) if (els[k] && els[k].addEventListener) els[k].addEventListener('scroll', detailScrollRemember, { passive: true });
  if (window.addEventListener) {
    var later = function () { setTimeout(detailScrollRestore, 0); setTimeout(detailScrollRestore, 200); };
    window.addEventListener('resize', later);
    window.addEventListener('orientationchange', later);
  }
})();

function renderDetail() {
  var panelEl = $('detail-panel'), focusEl = document.activeElement;
  var hadFocus = !!(focusEl && panelEl && panelEl.contains(focusEl));
  renderDetailContent();
  if (hadFocus && focusEl.isConnected !== false && document.activeElement !== focusEl && panelEl.contains(focusEl) &&
      typeof focusEl.focus === 'function') {
    try { focusEl.focus({ preventScroll: true }); } catch (e) { focusEl.focus(); }
  }
}
function renderDetailContent() {
  var a = aircraft[selected];
  if (!a) return;
  var name = a.detailRestricted ? 'Identity withheld' : a.callsign || a.hex.toUpperCase();
  if ($('detail-title').textContent !== 'AIRCRAFT  /  ' + name) $('detail-title').textContent = 'AIRCRAFT  /  ' + name;
  var stale = liveAircraftStale(a, Date.now());
  var dist = haversineNm(home().lat, home().lon, a.lat, a.lon);
  var now = Date.now(), emg = currentEmergency(a, now);
  var lines = [
    (stale ? 'STALE  ' : '') + (a.positionSource || 'Aircraft feed (provider unverified)'),
    a.detailRestricted ? 'Aircraft identity withheld' : (a.callsign || 'No callsign') + '  |  ICAO ' + a.hex,
    'Position age ' + (a.seenAt === null ? 'Unknown' : Math.max(0, (Date.now() - a.seenAt) / 1000).toFixed(1) + ' s'),
    'Distance ' + dist.toFixed(1) + ' NM',
    'Altitude ' + altitudeDetail(a),
    'Ground speed ' + (a.gs >= 0 ? speedKtMph(a.gs) : 'Unknown'),
    'Track ' + (a.track !== null ? pad3(Math.round(a.track)) + ' deg' : 'Unknown'),
    a.lat.toFixed(4) + ', ' + a.lon.toFixed(4),
    'Squawk ' + (currentSquawk(a, now) || 'Unknown') + (emg ? '\nEmergency: ' + emg : '') + (a.mil ? '\nMilitary' : '')
  ];
  var txt = lines.join('\n');
  if ($('detail-body').textContent !== txt) $('detail-body').textContent = txt;
  var following = followHex === a.hex;
  var info = [];
  if (!a.detailRestricted && a.reg) info.push('Registration ' + a.reg);
  var routeCs = replay ? '' : routeLookupCallsign(a);
  var routeBlock = '';
  if (routeCs) {
    requestRoute(routeCs, a);
    if (routeCachedFor(routeCs, a)) routeBlock = routeBlockText(routeCs);
  }
  /* Re-check the privacy guards at render time before showing the route. */
  if (routeBlock && (replay || routeLookupCallsign(a) !== routeCs || a.detailRestricted)) routeBlock = '';
  if (routeCs && !replay) {
    requestFlightTimes(routeCs, a);
    routeBlock = applyFlightTimes(routeCs, a, routeBlock);
    if (routeBlock && (replay || routeLookupCallsign(a) !== routeCs || a.detailRestricted)) routeBlock = '';
  }
  renderRouteBlock(routeBlock);
  if (following) info.push('Following: path shows last ' + followTrail.length + ' positions');
  var source = $('detail-source'), footer = info.join('\n');
  if (source.textContent !== footer) source.textContent = footer;
  show(source, !!footer);
  var followLabel = following ? 'Stop following' : 'Follow';
  if ($('btn-follow').textContent !== followLabel) $('btn-follow').textContent = followLabel;
  $('btn-follow').classList.toggle('on', following);
  detailScrollRestore();
}
function pad3(n) { return (n < 10 ? '00' : n < 100 ? '0' : '') + n; }

/* ---------------------------------------------------------------- selection & follow */

/* FC-74: tap an airport marker to open the Airport Info panel (ATIS, METAR, TAF, runways,
   frequencies, supplemental). Aircraft taps keep priority. Data: same-origin /api/airport. */
var selectedAirport = '', airportInfoSeq = 0, airportInfoCache = new Map();
function airportPanelEl() { return $('airport-panel'); }
function airportMarkerVisible(s) {
  return !!s && Number.isFinite(s.lat) && Number.isFinite(s.lon) && weatherFresh(s.sourceAt, 5400000);
}
function airportAtPoint(pt, touch) {
  if (replay || !drawAirportMarkers() || !metars) return '';
  var radius = touch ? 24 : 18, best = '', bd = 1e9;
  for (var i = 0; i < metars.length; i++) {
    var s = metars[i];
    if (!airportMarkerVisible(s) || typeof s.icaoId !== 'string' || !/^[A-Z0-9]{3,4}$/.test(s.icaoId)) continue;
    var q = project(s.lat, s.lon);
    if (q.x < -30 || q.y < -30 || q.x > W + 30 || q.y > H + 30) continue;
    var d = Math.hypot(pt.x - q.x, pt.y - q.y);
    var dl = Math.hypot(pt.x - q.x, pt.y - (q.y - 19)); /* the ICAO label sits above the marker */
    var dd = Math.min(d, dl + 4);
    if (dd <= radius && dd < bd) { bd = dd; best = s.icaoId; }
  }
  return best;
}
function airportSafeText(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  if (typeof v !== 'string') return '';
  var t = v.trim();
  if (!t || t === '{}' || t === '[]' || t === 'null' || t === 'undefined' || /^[\[{]/.test(t) || t.indexOf('{"') >= 0) return '';
  return t;
}
function airportAdd(parent, tag, cls, text) {
  var el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  parent.appendChild(el);
  return el;
}
function airportSection(body, title) {
  var sec = airportAdd(body, 'section', 'airport-section');
  airportAdd(sec, 'h3', 'airport-h', title);
  return sec;
}
function airportRow(sec, label, value) {
  value = airportSafeText(value);
  if (!value) return;
  var row = airportAdd(sec, 'div', 'airport-row');
  airportAdd(row, 'span', 'airport-k', label);
  airportAdd(row, 'span', 'airport-v', value);
}
function airportPre(sec, text, cls) {
  text = airportSafeText(text);
  if (!text) return;
  airportAdd(sec, 'pre', 'airport-pre' + (cls ? ' ' + cls : ''), text);
}
function airportDistanceNm(lat, lon) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || typeof haversineNm !== 'function') return '';
  return haversineNm(view.lat, view.lon, lat, lon).toFixed(1) + ' NM from map center';
}
function renderAirportInfo(code, info) {
  var body = $('airport-body');
  if (!body) return;
  body.textContent = '';
  var name = airportSafeText(info.name) || code;
  $('airport-title').textContent = 'AIRPORT  /  ' + code;
  var head = airportSection(body, name);
  head.classList.add('airport-identity');
  var place = [airportSafeText(info.city), airportSafeText(info.region)].filter(Boolean).join(', ');
  if (!place) place = airportSafeText(info.country);
  airportRow(head, 'Location', place);
  var codes = [airportSafeText(info.icao) || code];
  var iata = airportSafeText(info.iata);
  if (iata && codes.indexOf(iata) < 0) codes.push(iata);
  airportRow(head, 'Codes', codes.join(' / '));
  if (typeof info.elevation_ft === 'number' && Number.isFinite(info.elevation_ft))
    airportRow(head, 'Elevation', Math.round(info.elevation_ft).toLocaleString('en-US') + ' ft');
  if (typeof info.lat === 'number' && typeof info.lon === 'number' && Number.isFinite(info.lat) && Number.isFinite(info.lon)) {
    var dist = airportDistanceNm(info.lat, info.lon);
    airportRow(head, 'Coordinates', info.lat.toFixed(4) + ', ' + info.lon.toFixed(4) + (dist ? ' \u00b7 ' + dist : ''));
  }

  var atis = info.atis && typeof info.atis === 'object' ? info.atis : {};
  var sec = airportSection(body, 'ATIS');
  if (atis.available && airportSafeText(atis.text)) {
    airportPre(sec, atis.text);
    airportRow(sec, 'Source', atis.source);
  } else {
    airportAdd(sec, 'p', 'airport-note', airportSafeText(atis.note) || 'No D-ATIS published for ' + code + '.');
  }

  var m = info.metar && typeof info.metar === 'object' ? info.metar : {};
  sec = airportSection(body, 'METAR');
  if (m.available) {
    var cat = airportSafeText(m.category).toUpperCase();
    if (/^(VFR|MVFR|IFR|LIFR)$/.test(cat)) airportAdd(sec, 'span', 'airport-cat cat-' + cat.toLowerCase(), cat);
    airportRow(sec, 'Wind', withMph(airportSafeText(m.wind)));
    airportRow(sec, 'Visibility', m.visibility);
    var sky = airportSafeText(m.sky);
    if (sky && typeof m.ceiling_ft === 'number') sky += ' \u00b7 ceiling ' + m.ceiling_ft.toLocaleString('en-US') + ' ft';
    airportRow(sec, 'Sky', sky);
    airportRow(sec, 'Temperature', m.temperature);
    airportRow(sec, 'Dewpoint', m.dewpoint);
    airportRow(sec, 'Altimeter', m.altimeter);
    if (typeof m.observed === 'number' && m.observed > 0) {
      var od = new Date(m.observed * 1000);
      airportRow(sec, 'Observed', ('0' + od.getUTCDate()).slice(-2) + ' ' + ('0' + od.getUTCHours()).slice(-2) + ('0' + od.getUTCMinutes()).slice(-2) + 'Z');
    }
    airportPre(sec, m.raw, 'airport-raw');
  } else {
    airportAdd(sec, 'p', 'airport-note', airportSafeText(m.note) || 'METAR unavailable for ' + code + '.');
  }

  var t = info.taf && typeof info.taf === 'object' ? info.taf : {};
  sec = airportSection(body, 'TAF');
  if (t.available) {
    if (Array.isArray(t.periods)) t.periods.forEach(function (line) {
      line = airportSafeText(line);
      if (line) airportAdd(sec, 'div', 'airport-period', withMph(line));
    });
    airportPre(sec, t.raw, 'airport-raw');
  } else {
    airportAdd(sec, 'p', 'airport-note', airportSafeText(t.note) || 'No TAF published for ' + code + '.');
  }

  sec = airportSection(body, 'RUNWAYS');
  var rwys = Array.isArray(info.runways) ? info.runways : [];
  var shown = 0;
  rwys.forEach(function (r) {
    if (!r || typeof r !== 'object') return;
    var id = airportSafeText(r.id);
    if (!id) return;
    var bits = [];
    if (typeof r.length_ft === 'number' && r.length_ft > 0)
      bits.push(r.length_ft.toLocaleString('en-US') + ' x ' + (typeof r.width_ft === 'number' && r.width_ft > 0 ? r.width_ft.toLocaleString('en-US') : '?') + ' ft');
    var surf = airportSafeText(r.surface);
    if (surf) bits.push(surf);
    if (r.lighted === true) bits.push('lighted');
    else if (r.lighted === false) bits.push('unlighted');
    if (r.closed === true) bits.push('CLOSED');
    airportRow(sec, id, bits.join(' \u00b7 ') || 'Details not published');
    shown++;
  });
  if (!shown) airportAdd(sec, 'p', 'airport-note', 'Runway details not published.');

  sec = airportSection(body, 'FREQUENCIES');
  var freqs = Array.isArray(info.frequencies) ? info.frequencies : [];
  shown = 0;
  freqs.forEach(function (f) {
    if (!f || typeof f !== 'object') return;
    var mhz = airportSafeText(f.mhz);
    if (!mhz) return;
    var note = airportSafeText(f.note);
    airportRow(sec, airportSafeText(f.type) || 'Other', mhz + ' MHz' + (note ? ' \u00b7 ' + note : ''));
    shown++;
  });
  if (!shown) airportAdd(sec, 'p', 'airport-note', 'Frequencies not published.');

  sec = airportSection(body, 'SUPPLEMENTAL');
  var supp = Array.isArray(info.supplemental) ? info.supplemental : [];
  shown = 0;
  supp.forEach(function (x) {
    if (!x || typeof x !== 'object') return;
    var label = airportSafeText(x.label), value = airportSafeText(x.value);
    if (label && value) { airportRow(sec, label, value); shown++; }
  });
  if (!shown) airportAdd(sec, 'p', 'airport-note', 'No supplemental details published.');
  var links = Array.isArray(info.links) ? info.links : [];
  var linkRow = null;
  links.forEach(function (l) {
    if (!l || typeof l !== 'object') return;
    var label = airportSafeText(l.label), url = airportSafeText(l.url);
    if (!label || !/^https:\/\/(www\.faa\.gov|www\.airnav\.com|skyvector\.com)\//.test(url)) return;
    if (!linkRow) linkRow = airportAdd(sec, 'div', 'airport-links');
    var a = airportAdd(linkRow, 'a', 'airport-link', label);
    a.href = url; a.target = '_blank'; a.rel = 'noopener noreferrer';
  });
  var src = airportSafeText(info.sources);
  if (src) airportAdd(body, 'div', 'source', 'Sources: ' + src);
}
function openAirportInfo(code) {
  if (!airportPanelEl()) return;
  code = String(code || '').toUpperCase();
  if (selected) selectAircraft('');
  selectedAirport = code;
  var seq = ++airportInfoSeq;
  $('airport-title').textContent = 'AIRPORT  /  ' + code;
  var body = $('airport-body');
  body.textContent = '';
  var cached = airportInfoCache.get(code);
  if (cached && Date.now() - cached.at < 120000) renderAirportInfo(code, cached.info);
  else airportAdd(body, 'p', 'airport-note', 'Loading airport information for ' + code + '\u2026');
  body.scrollTop = 0;
  airportPanelEl().scrollTop = 0;
  updateChrome();
  fetch('/api/airport?code=' + encodeURIComponent(code), { cache: 'no-store' }).then(function (r) {
    if (r.status === 404) return { unknown: true };
    if (!r.ok) throw new Error('status ' + r.status);
    return r.json();
  }).then(function (info) {
    if (seq !== airportInfoSeq || selectedAirport !== code) return;
    if (!info || typeof info !== 'object' || info.unknown || Array.isArray(info)) {
      body.textContent = '';
      airportAdd(body, 'p', 'airport-note', 'No airport information found for ' + code + '.');
      return;
    }
    airportInfoCache.delete(code);
    airportInfoCache.set(code, { at: Date.now(), info: info });
    if (airportInfoCache.size > 20) airportInfoCache.delete(airportInfoCache.keys().next().value);
    renderAirportInfo(code, info);
  }).catch(function () {
    if (seq !== airportInfoSeq || selectedAirport !== code) return;
    if (cached) return;
    body.textContent = '';
    airportAdd(body, 'p', 'airport-note', 'Airport information for ' + code + ' is temporarily unavailable. Try again in a moment.');
  });
}
function closeAirportInfo() {
  if (!selectedAirport) return;
  selectedAirport = '';
  ++airportInfoSeq;
  updateChrome();
}

function selectAircraft(hex) {
  selected = hex || '';
  if (selected) { selectedAirport = ''; ++airportInfoSeq; }
  /* Closing the card or tapping the map leaves follow running. */
  if (selected) renderDetail();
  updateChrome();
}
function startFollow(hex) {
  var a = aircraft[hex];
  if (!a) return;
  endMapGestureForModeChange();
  selected = hex;
  if (followHex !== hex) { followTrail = a.trail.slice(-TRAIL_POINTS); }
  panWeatherPending = false;
  /* v35 Qodex PR #17 / round 7: follow mode supersedes a pending forced gesture scan. */
  clearForcedViewportScan('startFollow');
  followHex = hex;
  freeMap = false;
  followLocked = false; acquireStart = Date.now(); acquireFrom = { lat: view.lat, lon: view.lon };
  schedule(200);
  renderDetail();
  updateChrome();
}
function stopFollow(deferPoll) {
  if (!deferPoll) endMapGestureForModeChange();
  else cancelMapHold();
  clearForcedViewportScan('stopFollow');
  var oldHex = followHex;
  followHex = '';
  if (oldHex) freeMap = true;
  followTrail = [];
  followLocked = false;
  if (oldHex && positionStale(aircraft[oldHex], Date.now())) {
    delete aircraft[oldHex]; order = Object.keys(aircraft);
  }
  if (!deferPoll) {
    if (oldHex && (((S.layers & FORECAST_LAYERS) && !weatherAreaContainsCenter(wxSourceArea)) ||
        ((S.layers & 16) && !weatherAreaContainsCenter(metarSourceArea)))) {
      invalidateGestureRequests();
      panWeatherPending = true;
    }
    schedule(200);
  }
  if (selected && aircraft[selected]) renderDetail();
  updateChrome();
}
function returnHome() {
  endMapGestureForModeChange();
  clearForcedViewportScan('returnHome');
  centerMap(home(), false);
}
function centerMap(point, temporary) {
  stopFollow(true);
  clearForcedViewportScan('centerMap');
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
  if (fromSettings) { controlsOpen = true; $('station').value = code; }
  if (code.length !== 4) {
    ++reportGeneration; station = ''; reportInvalid = true; shownReport = null;
    $('weather-report').textContent = 'Enter four ICAO letters';
    if (fromSettings) updateChrome();
    return;
  }
  station = code;
  reportInvalid = false;
  $('station').value = code;
  var fav = S.favorites.filter(function (f) { return f !== code; });
  fav.unshift(code); S.favorites = fav.slice(0, 3); persist();
  showReport();
  updateChrome();
}
var reportRecords = new Map(), shownReport = null, reportInvalid = false;
/* v32: D-ATIS text. ATIS Relay JSON (single object, arrival/departure object, or
   array) becomes clean readable text; {} / no text means no FAA Digital ATIS. */
function atisClean(t) { return String(t).replace(/^[\s\-]+/, '').trim(); }
function atisRecords(doc, out, depth) {
  depth = depth || 0;
  if (depth > 4 || !doc || typeof doc !== 'object') return;
  if (Array.isArray(doc)) { for (var i = 0; i < doc.length; i++) atisRecords(doc[i], out, depth + 1); return; }
  if (typeof doc.text === 'string' && doc.text.trim()) { out.push(doc); return; }
  var keys = Object.keys(doc), order = ['arrival', 'departure', 'combined', 'atis', 'data', 'datis'];
  for (var k = 0; k < order.length; k++) if (order[k] in doc) atisRecords(doc[order[k]], out, depth + 1);
  for (var j = 0; j < keys.length; j++) {
    if (order.indexOf(keys[j]) < 0 && doc[keys[j]] && typeof doc[keys[j]] === 'object') atisRecords(doc[keys[j]], out, depth + 1);
  }
}
function atisTextTime(text, now) {
  /* DDHHMMZ or HHMMZ in the ATIS text, resolved to the most recent matching UTC time. */
  var m = /\b(?:(\d{2})(\d{2})|(\d{2}))(\d{2})Z\b/.exec(text);
  if (!m) return 0;
  var d = new Date(now), day = m[1] ? +m[1] : d.getUTCDate(), hh = m[1] ? +m[2] : +m[3], mm = +m[4];
  if (hh > 23 || mm > 59 || day < 1 || day > 31) return 0;
  var best = 0;
  if (!m[1]) {
    /* v33 HOLD: a plain HHMMZ has no day. Resolve it on the previous, current and
       next UTC day (real day arithmetic, so month/year boundaries are handled) and
       pick the candidate closest to now that is not in the distant future. */
    var midnight = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    var bestDist = Infinity;
    for (var dayOff = -1; dayOff <= 1; dayOff++) {
      var c = midnight + dayOff * 86400000 + (hh * 60 + mm) * 60000;
      /* v34 Codex HOLD: the same 2-minute future tolerance as explicit stamps
         (weatherSourceMs). At 23:55Z a plain 0030Z must resolve to today's 00:30Z,
         not tomorrow's, or it would block the genuine 23:56Z bulletin. */
      if (c > now + 120000) continue;
      var dist = Math.abs(now - c);
      if (dist < bestDist) { bestDist = dist; best = c; }
    }
    return best;
  }
  for (var off2 = -1; off2 <= 1; off2++) {
    var t2 = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + off2, day, hh, mm);
    /* v34 PR #11 HOLD: reject impossible calendar days (e.g. Feb 30, day 31 in a
       30-day month) instead of letting Date.UTC roll them over, and apply the same
       2-minute future limit as plain HHMMZ: at Dec 20 23:55Z, 210030Z must not beat
       the genuine 202356Z bulletin a minute later. */
    if (new Date(t2).getUTCDate() !== day) continue;
    if (t2 <= now + 120000 && t2 > best) best = t2;
  }
  return best;
}
/* v34 Codex HOLD: ATIS-PART ARRIVAL|DEPARTURE <iso> lines carry the relay
   observation time of each arrival/departure part. */
var ATIS_PART_LINE = /^[ \t]*ATIS-PART[ \t]+(ARRIVAL|DEPARTURE)[ \t]+(\S+)[ \t]*$/gm;
function atisSectionKind(text) {
  var head = String(text).replace(/^\s+/, '').split('\n')[0].toUpperCase();
  if (/^ARRIVAL ATIS/.test(head)) return 'arrival';
  if (/^DEPARTURE ATIS/.test(head)) return 'departure';
  var first = String(text).trim().toUpperCase().slice(0, 80);
  var arr = /\bARR(?:IVAL)?\b/.test(first), dep = /\bDEP(?:ARTURE)?\b/.test(first);
  if (arr && !dep) return 'arrival';
  if (dep && !arr) return 'departure';
  return 'combined';
}
function atisSections(text) {
  /* Split a joined report into arrival / departure / combined sections. */
  var lines = String(text).split('\n'), sections = [], cur = [];
  function flush() { var t = cur.join('\n').trim(); if (t) sections.push(t); cur = []; }
  for (var i = 0; i < lines.length; i++) {
    if (/^\s*(?:ARRIVAL|DEPARTURE) ATIS\b/.test(lines[i]) && cur.join('').trim()) flush();
    cur.push(lines[i]);
  }
  flush();
  return sections;
}
function atisHasTextTime(text) { return /\b(?:\d{4}|\d{2})\d{2}Z\b/.test(text); }
function parseAtisReport(body, want, now) {
  var text = String(body || ''), stamp = 0, none = false, trimmed = text.trim();
  var observed = 0, partObserved = {};
  /* v33 HOLD: remove every ATIS-OBSERVED header line (multi-part reports could carry
     more than one); the newest header instant is the relay observation time. */
  trimmed = trimmed.replace(/^[ \t]*ATIS-OBSERVED\s+(\S+)\s*$\n?/gm, function (line, iso) {
    var h = weatherSourceMs(iso, true);
    if (h > observed) observed = h;
    return '';
  }).trim();
  trimmed = trimmed.replace(ATIS_PART_LINE, function (line, kind, iso) {
    var h = weatherSourceMs(iso, true);
    var k = kind.toLowerCase();
    if (h > (partObserved[k] || 0)) partObserved[k] = h;
    return '';
  }).replace(/\n{3,}/g, '\n\n').trim();
  var jsonDoc = false;
  if (/^[\{\[]/.test(trimmed) || /^"[\{\[]/.test(trimmed)) {
    try {
      var doc = JSON.parse(trimmed);
      if (typeof doc === 'string' && /^\s*[\{\[]/.test(doc)) doc = JSON.parse(doc);
      if (doc && typeof doc === 'object') {
        jsonDoc = true;
        var recs = [];
        atisRecords(doc, recs, 0);
        if (!recs.length) return { text: '', stamp: 0, none: true };
        var blocks = [], newest = 0;
        for (var i = 0; i < recs.length; i++) {
          var t = atisClean(recs[i].text), kind = String(recs[i].display_type || '').toLowerCase();
          if (recs.length > 1 || kind === 'arrival' || kind === 'departure') {
            t = (kind === 'arrival' ? 'ARRIVAL ATIS' : kind === 'departure' ? 'DEPARTURE ATIS' : 'ATIS') + '\n' + t;
          }
          blocks.push(t);
          var o = typeof recs[i].observed_at === 'string' ? weatherSourceMs(recs[i].observed_at, true) : 0;
          if (o > newest) newest = o;
          var rk = kind === 'arrival' || kind === 'departure' ? kind : atisSectionKind(t);
          if (o && (rk === 'arrival' || rk === 'departure') && o > (partObserved[rk] || 0)) partObserved[rk] = o;
        }
        trimmed = blocks.join('\n\n');
        if (!observed) observed = newest;
      } else if (typeof doc === 'string') trimmed = atisClean(doc);
    } catch (e) { /* not JSON: keep text */ }
  }
  if (!trimmed || trimmed === '{}' || trimmed === '[]') return { text: '', stamp: 0, none: true };
  /* v34 Codex HOLD: keep provenance. A time read from the bulletin itself is an
     "Issue" time; the relay ATIS-OBSERVED value is only an observation time. */
  var rawSections = atisSections(trimmed);
  var splitReport = rawSections.filter(function (sec) { return atisSectionKind(sec) !== 'combined'; }).length > 0 &&
    rawSections.length > 1;
  var sections = rawSections.map(function (sec) {
    var k = atisSectionKind(sec);
    var issue = atisHasTextTime(sec) ? atisTextTime(sec, now) : 0;
    /* v34 PR #11 HOLD: in a split arrival/departure report, a section without its own
       time or its own ATIS-PART observation never inherits the newest global
       ATIS-OBSERVED time (which may belong to the other section). It stays unverified. */
    var obs = partObserved[k] || (splitReport ? 0 : observed) || 0;
    return { kind: k, text: sec, stamp: issue || obs, provenance: issue ? 'issue' : obs ? 'observed' : '' };
  });
  var provenance;
  var issued = sections.filter(function (x) { return x.provenance === 'issue'; });
  if (issued.length) {
    stamp = Math.max.apply(null, issued.map(function (x) { return x.stamp; })); provenance = 'issue';
  } else if (sections.some(function (x) { return x.provenance === 'observed'; })) {
    var ob = sections.filter(function (x) { return x.provenance === 'observed'; });
    stamp = Math.max.apply(null, ob.map(function (x) { return x.stamp; })); provenance = 'observed';
  } else if (observed) { stamp = observed; provenance = 'observed'; }
  else { stamp = 0; provenance = ''; }
  return { text: trimmed, stamp: stamp, none: none, provenance: provenance, sections: sections, observed: observed };
}
/* v34 Codex HOLD: merge arrival and departure independently by their own times, so an
   older arrival never replaces a newer cached arrival just because departure advanced. */
function mergeAtisSections(previous, incoming) {
  if (!previous || !previous.sections || !incoming.sections) return null;
  var prevSplit = previous.sections.some(function (x) { return x.kind !== 'combined'; });
  var newSplit = incoming.sections.some(function (x) { return x.kind !== 'combined'; });
  if (!prevSplit || !newSplit) return null;
  var byKind = {}, retained = false;
  previous.sections.forEach(function (x) { byKind[x.kind] = x; });
  incoming.sections.forEach(function (x) {
    var old = byKind[x.kind];
    if (old && old.stamp && x.stamp && x.stamp < old.stamp) { retained = true; return; }
    /* v34 PR #11 HOLD: a dated cached section is kept against an undated/unverified
       replacement of the same kind. */
    if (old && old.stamp && !x.stamp) { retained = true; return; }
    byKind[x.kind] = x;
  });
  var order = ['arrival', 'departure', 'combined'], out = [];
  order.forEach(function (k) { if (byKind[k]) out.push(byKind[k]); });
  var stamp = 0, provenance = '';
  out.forEach(function (x) { if (x.stamp > stamp) { stamp = x.stamp; provenance = x.provenance; } });
  return { text: out.map(function (x) { return x.text; }).join('\n\n'), stamp: stamp, provenance: provenance,
           sections: out, retained: retained };
}
function noDatisMessage(want) {
  return want + ' does not publish FAA Digital ATIS (D-ATIS).\nUse METAR or ASOS for this airport, or look up a D-ATIS airport such as KPHX.';
}
function updateReportAge() {
  if (!shownReport) return;
  var entry = shownReport, freshness = 'Source time unverified';
  var reportSource = entry.source || REPORT_SOURCE[entry.tab];
  if (entry.noDatis) freshness = 'No Digital ATIS published';
  else if (entry.stamp) freshness = (entry.tab === 'metar' ? 'Observation ' : entry.tab === 'atis' && entry.provenance === 'observed' ? 'Observed ' : 'Issue ') + weatherUTC(entry.stamp) +
    (entry.tab === 'metar' && !weatherFresh(entry.stamp, 5400000) ? ' · stale' : '');
  if (entry.retained) freshness += ' · older response ignored';
  var out = $('weather-report');
  var label = entry.station + '  ' + entry.tab.toUpperCase() + '\n' + reportSource + '\n' + freshness +
    (entry.tab === 'atis' ? '\nNOT FOR OPERATIONAL USE' : '') + '\n\n' + entry.text;
  if (out.textContent !== label) out.textContent = label;
}
function showReport() {
  if (reportInvalid) return; // Tabs and timed refresh cannot revive an invalid submission.
  var out = $('weather-report'), generation = ++reportGeneration;
  reportRequestedAt = Date.now();
  shownReport = null;
  if (!station) { out.textContent = 'Weather unavailable'; return; }
  out.textContent = station + ' ' + wxTab.toUpperCase() + ' loading...';
  var want = station, tab = wxTab, key = want + ':' + tab;
  var current = function () {
    return generation === reportGeneration && want === station && tab === wxTab;
  };
  apiOperation('/api/weather-report?type=' + tab + '&ids=' + want, function (r) { return r.text(); }).then(function (body) {
    if (!current()) return;
    var text = body, stamp = 0, reportFrom = '', atisParsed = null;
    if (tab === 'metar' || tab === 'taf') {
      try {
        var arr = JSON.parse(body);
        if (Array.isArray(arr)) {
          var rows = arr.filter(function (x) { return x && (x.rawOb || x.rawTAF); }).map(function (x) {
            return { text: x.rawOb || x.rawTAF, stamp: weatherSourceMs(tab === 'metar' ? x.obsTime : x.issueTime) };
          }).sort(function (a, b) { return b.stamp - a.stamp; });
          stamp = rows[0] ? rows[0].stamp : 0;
          // Fallback reports (NOAA tgftp / IEM) name their real source.
          var named = arr.find(function (x) { return x && typeof x.source === 'string' && /^[A-Za-z0-9 .\/-]{1,48}$/.test(x.source); });
          reportFrom = named ? named.source : '';
          // Show only the timestamped newest reports together; never attach
          // the newest observation clock to older or unknown reports.
          text = rows.filter(function (r) { return r.stamp === stamp; }).map(function (r) { return r.text; }).join('\n\n');
        }
      } catch (e) { /* raw text retains unverified age */ }
    }
    if (tab === 'atis') {
      var atis = parseAtisReport(text, want, Date.now());
      if (atis.none) {
        shownReport = { station: want, tab: tab, stamp: 0, text: noDatisMessage(want), source: '', noDatis: true };
        updateReportAge();
        return;
      }
      text = atis.text; stamp = atis.stamp; atisParsed = atis;
    }
    if (!text || !text.trim()) {
      if (tab === 'atis') {
        shownReport = { station: want, tab: tab, stamp: 0, text: noDatisMessage(want), source: '', noDatis: true };
        updateReportAge();
        return;
      }
      out.textContent = want + ' ' + tab.toUpperCase() + ' · no report returned'; return;
    }
    var previous = reportRecords.get(key);
    var merged = tab === 'atis' && previous ? mergeAtisSections(previous, atisParsed) : null;
    if (merged) {
      shownReport = { station: want, tab: tab, stamp: merged.stamp, text: merged.text, source: reportFrom,
                      provenance: merged.provenance, sections: merged.sections };
      if (merged.retained) shownReport.retained = true;
      if (merged.stamp) {
        reportRecords.delete(key); reportRecords.set(key, shownReport);
        if (reportRecords.size > 12) reportRecords.delete(reportRecords.keys().next().value);
      }
    } else if (previous && stamp && stamp < previous.stamp) {
      shownReport = Object.assign({}, previous, { retained: true });
    } else {
      shownReport = { station: want, tab: tab, stamp: stamp, text: text.trim(), source: reportFrom };
      if (atisParsed) { shownReport.provenance = atisParsed.provenance; shownReport.sections = atisParsed.sections; }
      if (stamp) {
        reportRecords.delete(key); reportRecords.set(key, shownReport);
        if (reportRecords.size > 12) reportRecords.delete(reportRecords.keys().next().value);
      }
    }
    updateReportAge();
  }).catch(function () { if (current()) out.textContent = want + ' ' + tab.toUpperCase() + ' unavailable'; });
}
function cycleFavorite() {
  var fav = S.favorites;
  if (!fav.length) { $('weather-report').textContent = 'No saved airports yet'; return; }
  var idx = fav.indexOf(station);
  var next = idx < 0 ? fav[0] : fav[idx + 1];
  if (!next) { ++reportGeneration; reportInvalid = false; shownReport = null; station = ''; $('station').value = ''; $('weather-report').textContent = 'Weather unavailable'; return; }
  station = next; reportInvalid = false; $('station').value = next; showReport();
}

/* ---------------------------------------------------------------- home location */
var HOME_COORD_PAIR = /^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/;
var homeChoice = null;
function validHomeCoordinates(lat, lon) {
  return Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
}
function parseLatLon(s) {
  var m = HOME_COORD_PAIR.exec(s);
  if (!m) return null;
  var lat = Number(m[1]), lon = Number(m[2]);
  return validHomeCoordinates(lat, lon) ? { lat: lat, lon: lon } : null;
}
function beginHomeChoice(origin) { return homeChoice = { origin: origin }; }
function cancelHomeChoice(origin) {
  if (!homeChoice || homeChoice.origin !== origin) return;
  homeChoice = null;
  setHomeStatus('');
}
function finishHomeChoice(choice, msg) {
  if (choice !== homeChoice) return false;
  homeChoice = null;
  if (msg) setHomeStatus(msg);
  return true;
}
function setHomeStatus(msg) { $('home-status').textContent = msg; $('setup-status').textContent = msg; }
function applyHome(lat, lon, label) {
  endMapGestureForModeChange();
  radarAnchor = null;
  S.home = { lat: lat, lon: lon }; S.homeLabel = label || (lat.toFixed(4) + ', ' + lon.toFixed(4));
  persist();
  stopFollow(true);
  freeMap = false;
  view.lat = lat; view.lon = lon;
  aircraft = {}; order = []; alertState.primed = false; acceptedAircraftScan = false;
  invalidateGestureRequests();
  panWeatherPending = true;
  setHomeStatus('Home set: ' + S.homeLabel);
  notice = '';
  clearForcedViewportScan('applyHome');
  schedule(50);
  updateChrome();
}
function resolveHome(text, origin) {
  text = String(text || '').trim();
  // The latest submission owns the intent even if it fails validation.
  var choice = beginHomeChoice(origin);
  if (!text || text.length > 95) { finishHomeChoice(choice, 'Enter an address, ZIP, or lat, lon.'); return; }
  var ll = parseLatLon(text);
  if (!ll && HOME_COORD_PAIR.test(text)) { finishHomeChoice(choice, 'Coordinates are out of range.'); return; }
  if (ll) {
    finishHomeChoice(choice);
    applyHome(ll.lat, ll.lon);
    return;
  }
  setHomeStatus('Looking up "' + text + '"...');
  apiJson('/api/geocode?q=' + encodeURIComponent(text)).then(function (d) {
    if (choice !== homeChoice) return;
    if (!d || !validHomeCoordinates(d.lat, d.lon)) throw new Error('Invalid geocode response');
    if (finishHomeChoice(choice)) applyHome(d.lat, d.lon, d.label || text);
  }).catch(function (error) {
    finishHomeChoice(choice, error && error.status === 404 ?
      'Address not found. Try a street address, city/state, ZIP, or lat, lon.' :
      'Address lookup temporarily unavailable. Try again or enter lat, lon.');
  });
}
function useGps(origin) {
  var choice = beginHomeChoice(origin);
  if (!navigator.geolocation) { finishHomeChoice(choice, 'GPS is not available in this browser.'); return; }
  setHomeStatus('Getting GPS location...');
  navigator.geolocation.getCurrentPosition(function (pos) {
    if (choice !== homeChoice) return;
    var c = pos && pos.coords;
    if (!c || !validHomeCoordinates(c.latitude, c.longitude)) {
      finishHomeChoice(choice, 'GPS returned an invalid location.');
      return;
    }
    if (finishHomeChoice(choice)) applyHome(c.latitude, c.longitude, 'GPS ' + c.latitude.toFixed(4) + ', ' + c.longitude.toFixed(4));
  }, function (err) {
    finishHomeChoice(choice, 'GPS unavailable (' + (err && err.message ? err.message : 'denied') + '). Safari allows GPS only over HTTPS or localhost.');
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
  if ($('airport-options')) AIRPORT_COLORS.forEach(function (ac, i) {
    var b = document.createElement('button'); b.className = 'btn ring-swatch airport-swatch'; b.setAttribute('data-airport', i);
    b.textContent = ac.name;
    b.style.background = ac.rgb || 'linear-gradient(90deg, #22c55e 0 25%, #3b82f6 25% 50%, #ef4444 50% 75%, #d946ef 75% 100%)';
    b.addEventListener('click', function () { S.airport = i; persist(); updateChrome(); });
    $('airport-options').appendChild(b);
  });
}
function resetRangeLayers() {
  /* Zoom changes spatial weather keys, not the global radar catalog. */
  wxGridKey = ''; metarKey = '';
}
function setRange(r) {
  clearMapContacts();
  clearForcedViewportScan('setRange');
  S.range = validRange(r);
  invalidateGestureRequests();
  resetRangeLayers();
  panWeatherPending = true;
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
$('btn-wx').addEventListener('click', function () { S.rain = S.rain ? 0 : 1; if (S.rain) fetchRain(); updateChrome(); rearmWeatherPill(); });
$('btn-rain').addEventListener('click', function () { S.rain = (S.rain + 1) % 3; if (S.rain) fetchRain(); updateChrome(); rearmWeatherPill(); });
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
function openSettings(trigger, focus) {
  if (setupFocusState) return;
  closeOverlays();
  settingsOpening = { trigger: trigger, focus: focus };
  try { show($('settings'), true); } finally { settingsOpening = null; }
  syncPanels();
}
function closeSettings() { show($('settings'), false); syncPanels(); }
$('btn-settings').addEventListener('click', function () { openSettings($('btn-settings')); });
$('btn-settings2').addEventListener('click', function () { openSettings($('btn-settings2')); });
$('settings-close').addEventListener('click', closeSettings);
$('settings').addEventListener('keydown', function (e) {
  if (!settingsFocusState || e.defaultPrevented) return;
  if (e.key === 'Escape') { e.preventDefault(); closeSettings(); return; }
  if (e.key !== 'Tab' || e.altKey || e.ctrlKey || e.metaKey) return;
  var stops = Array.prototype.filter.call(
    this.querySelectorAll('a[href], button, input, select, textarea, [tabindex]'),
    function (node) { return node.tabIndex >= 0 && canFocusSettingsNode(node); }
  );
  var at = stops.indexOf(document.activeElement);
  if (!stops.length || at < 0 || (e.shiftKey ? at === 0 : at === stops.length - 1)) {
    e.preventDefault();
    (stops[e.shiftKey ? stops.length - 1 : 0] || $('settings-title')).focus();
  }
});
document.addEventListener('focusin', function (e) {
  // Keep older browsers without native inert from moving keyboard focus
  // to obscured map controls or a link that became visible asynchronously.
  if (settingsFocusState && !$('settings').contains(e.target)) $('settings-title').focus({ preventScroll: true });
});

$('btn-controls').addEventListener('click', function () {
  controlsOpen = !controlsOpen; updateChrome();
});
$('btn-range-cycle').addEventListener('click', function () {
  var next = RANGES.find(function (r) { return r > S.range + 1e-6; });
  setRange(next === undefined ? RANGES[0] : next);
});
$('btn-mode').addEventListener('click', function () { S.photo = !S.photo; persist(); updateChrome(); });
$('btn-theme').addEventListener('click', function () { S.theme ^= 1; persist(); updateChrome(); });
$('btn-wifi').addEventListener('click', function () {
  var aircraftStatus;
  if (navigator.onLine === false || !feedOk || !lastUpdate) aircraftStatus = 'unavailable';
  else if (Date.now() - lastUpdate + lastSourceLagMs > 60000) aircraftStatus = 'stale';
  else if (provider === 'adsb.lol' || provider === 'airplanes.live' || provider === 'adsb.fi') aircraftStatus = provider + ' via proxy';
  else aircraftStatus = 'responding (provider unverified)';
  /* v35 Qodex PR #13: full status (proxy hostname) even when the compact footer shortens it. */
  var dialogApi = typeof API === 'string' ? API : '';
  var dialogStatus = navigator.onLine === false ? 'Offline' : !feedOk && typeof feedFails !== 'undefined' && feedFails ? 'Live feed retrying...' : (dialogApi ? 'Proxy ' + dialogApi.replace(/^https?:\/\//, '') : 'Online');
  $('notice-text').textContent = 'Connection\n\n' + dialogStatus + '\nAircraft feed: ' + aircraftStatus +
    '\n\nOn the 7B this button opens Wi-Fi setup. On iPhone and iPad, Wi-Fi is managed in iOS Settings.';
  show($('notice'), true);
});
$('notice-close').addEventListener('click', function () { show($('notice'), false); });
$('btn-home').addEventListener('click', function () { if (S.home) returnHome(); else show($('confirm'), true); });
$('confirm-cancel').addEventListener('click', function () { show($('confirm'), false); });
$('confirm-ok').addEventListener('click', function () { show($('confirm'), false); openSettings($('btn-home'), $('home-text')); });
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
    if (S.layers & CLOUD_LAYER) observedCloud.refresh();
    if (S.layers & PRECIP_LAYER) observedPrecip.refresh();
    if (S.layers & FORECAST_LAYERS) fetchWxGrid();
    if (airportMarkersWanted()) fetchMetars();
    updateChrome();
    rearmWeatherPill();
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
$('home-form').addEventListener('submit', function (e) { e.preventDefault(); resolveHome($('home-text').value, 'settings'); $('home-text').blur(); });
$('setup-form').addEventListener('submit', function (e) { e.preventDefault(); resolveHome($('setup-text').value, 'setup'); $('setup-text').blur(); });
$('btn-gps').addEventListener('click', function () { useGps('settings'); });
$('setup-gps').addEventListener('click', function () { useGps('setup'); });
$('settings-station-form').addEventListener('submit', function (e) { e.preventDefault(); lookupStation($('settings-station').value, true); closeSettings(); });
function wakeLive() {
  if (document.visibilityState === 'hidden') return;
  releaseAbandonedTiles();
  resetTileRetries();
  if (gestureRefreshOnResume || (pollTimer == null &&
      !(viewportAircraftRequest && viewportAircraftRequest.ticket === pollGeneration)))
    schedule(Math.max(0, aircraftRetryAt - Date.now()));
  refreshVisibleWeather();
}
window.addEventListener('online', wakeLive);
/* iOS restores a suspended tab/PWA from the back-forward cache with pageshow, sometimes
   without a visibilitychange; recover there too. */
window.addEventListener('pageshow', function (e) { if (e && e.persisted) wakeLive(); });
document.addEventListener('visibilitychange', function () {
  if (document.visibilityState === 'visible') {
    wakeLive();
    gestureRefreshOnResume = false;
  } else if (document.visibilityState === 'hidden') {
    replayPointer = null;
    if (downAt) finishMapGesture();
  }
});
function healStuckMapGesture() {
  replayPointer = null;
  if (downAt) finishMapGesture();
}
window.addEventListener('blur', healStuckMapGesture);
window.addEventListener('pagehide', healStuckMapGesture);
document.addEventListener('touchcancel', function () { if (downAt) finishMapGesture(); }, { passive: true });
/* A release delivered outside the canvas (capture lost or never taken) still ends the contact. */
document.addEventListener('pointerup', function (e) {
  if (!downAt || e.target === canvas) return;
  var id = e.pointerId;
  if (pinch) {
    if (id === downAt.id) pinch.firstUp = true;
    else if (id === pinch.id) pinch.secondUp = true;
    else return;
    if (pinch.firstUp && pinch.secondUp) finishMapGesture();
  } else if (id === downAt.id) finishMapGesture();
}, true);
document.addEventListener('pointercancel', function (e) {
  if (downAt && e.target !== canvas && (e.pointerId === downAt.id || (pinch && e.pointerId === pinch.id))) finishMapGesture();
}, true);

/* Keep a finger-drag inside a panel on that panel. The map canvas uses touch-action: none. */
['sheet', 'weather-panel', 'detail-panel', 'airport-panel', 'control-stack', 'layers-panel', 'toolbar'].forEach(function (id) {
  var el = $(id);
  if (!el) return;
  el.addEventListener('touchstart', function (e) { e.stopPropagation(); }, { passive: true });
  el.addEventListener('touchmove', function (e) { e.stopPropagation(); }, { passive: true });
});

/* Taps select; a one-finger drag pans only outside Follow. Two touch
 * pointers change the map range, not Safari's page magnification. */
/* v33 HOLD: pointer clientX/clientY are layout-viewport coordinates, while marker
   hit boxes are canvas-local CSS pixels. While the page is pinch-zoomed and panned,
   #app (and the radar canvas) is moved to the visual viewport offset, so convert
   every pointer through the canvas bounding rectangle before hit-testing. */
function canvasPointer(e) {
  var rect = typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : { left: 0, top: 0, width: W, height: H };
  var sx = rect.width > 0 && W > 0 ? W / rect.width : 1, sy = rect.height > 0 && H > 0 ? H / rect.height : 1;
  var cx = typeof e.clientX === 'number' ? e.clientX : e.x, cy = typeof e.clientY === 'number' ? e.clientY : e.y;
  return { x: (cx - rect.left) * sx, y: (cy - rect.top) * sy };
}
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
  var hp = canvasPointer(contact);
  var p = unproject(hp.x, hp.y);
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
/* v35 Qodex PR #13: a gesture whose release was never delivered keeps downAt.panning
   set and blocks viewport recovery. If the canvas captured that pointer and no longer
   holds it, the contact has ended: finish the orphaned gesture. A captured pointer that
   is still held (active gesture) is left alone, as is a gesture without capture. */
function clearOrphanedMapGesture() {
  if (!downAt || !downAt.captured || typeof canvas.hasPointerCapture !== 'function') return;
  try {
    if (canvas.hasPointerCapture(downAt.id)) return;
    if (pinch && canvas.hasPointerCapture(pinch.id)) return;
  } catch (e) { return; }
  finishMapGesture();
}
function mapGestureInProgress() {
  return !!((downAt && downAt.panning) || (pinch && pinch.changed));
}
function invalidateGestureRequests() {
  // Old traffic/weather responses must not repopulate the moved or resized viewport.
  ++pollGeneration;
  clearTimeout(pollTimer);
  ++panWeatherGeneration;
  wxGridKey = ''; metarKey = '';
  wxGrid = null;
  /* Airports: keep the last METAR stations through zoom/pan; drawWx draws each one that is
     inside the current viewport, and the settled refetch replaces them with fresh data. */
  wxQueryArea = wxSourceArea = metarQueryArea = null;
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
  /* v31: iOS Safari can drop pointerup/pointercancel (system gestures, app
     switches, multi-touch transitions). A new primary pointer means every
     earlier contact has ended, so discard the orphaned gesture instead of
     ignoring the touch (which locked portrait drag/pinch until rotation). */
  if (downAt && e.isPrimary === true) finishMapGesture();
  if (downAt) {
    cancelMapHold();
    if (downAt.held || pinch || downAt.type !== 'touch' || e.pointerType !== 'touch' || e.pointerId === downAt.id) return;
    var midX = (downAt.px + e.clientX) / 2, midY = (downAt.py + e.clientY) / 2;
    /* v34 Codex HOLD: projection is canvas-local; convert the pinch midpoint through
       the canvas bounding rectangle like taps (zoomed/offset canvas). */
    var midLocal = canvasPointer({ clientX: midX, clientY: midY });
    pinch = {
      id: e.pointerId, x: e.clientX, y: e.clientY,
      span: Math.max(1, Math.hypot(e.clientX - downAt.px, e.clientY - downAt.py)),
      midX: midX, midY: midY, anchor: freeMap && !followHex ? unproject(midLocal.x, midLocal.y) : null,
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
  if (canvas.setPointerCapture) { try { canvas.setPointerCapture(e.pointerId); if (downAt && downAt.id === e.pointerId && canvas.hasPointerCapture && canvas.hasPointerCapture(e.pointerId)) downAt.captured = true; } catch (err) { /* synthetic or released pointer */ } }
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
  if (anchored) {
    var moveLocal = canvasPointer({ clientX: midX, clientY: midY });
    anchorMapPoint(pinch.anchor, moveLocal.x, moveLocal.y);
  }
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
    /* v35 Qodex PR #18: a changed Follow pinch keeps the successful-response hold. */
    forcedViewportScan = freeMap && !followHex;
    if (document.visibilityState === 'hidden') gestureRefreshOnResume = true;
    else schedule(200); /* pan/zoom settled: rescan ADS-B centred on the new view (radius covers the viewport, <= 250 NM) */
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
  var pt = canvasPointer(e);
  var best = null, bd = 1e9;
  // Marker circles win over labels; reverse paint order breaks exact ties.
  for (var i = hitBoxes.length - 1; i >= 0; i--) {
    var h = hitBoxes[i], d = Math.hypot(pt.x - h.x, pt.y - h.y);
    if (aircraft[h.hex] && d < h.r + 8 && d < bd) { bd = d; best = h.hex; }
  }
  if (!best) {
    // Only painted live labels are interactive, with the topmost label first.
    for (var j = labelHitBoxes.length - 1; j >= 0; j--) {
      var box = labelHitBoxes[j];
      if (aircraft[box.hex] && pt.x >= box.x && pt.x <= box.x + box.w &&
          pt.y >= box.y && pt.y <= box.y + box.h) { best = box.hex; break; }
    }
  }
  if (best) { notice = ''; selectedAirport = ''; ++airportInfoSeq; selectAircraft(best); return; }  /* a plane tap shows ONLY the details panel */
  /* FC-74: tapping an airport marker opens its Airport Info panel (aircraft win when on top). */
  var airportHit = airportAtPoint(pt, e.pointerType === 'touch');
  if (airportHit) { notice = ''; openAirportInfo(airportHit); return; }
  /* Keith's rule: tapping empty map closes the aircraft panel. */
  if (selected) selectAircraft('');
  if (selectedAirport) closeAirportInfo();
});
canvas.addEventListener('contextmenu', function (e) {
  if (e.pointerType === 'touch' || (downAt && downAt.type === 'touch')) e.preventDefault();
});
/* v29: page zoom stays available for accessibility; #radar uses touch-action: none. */

function updateWeatherDataStatus() {
  var status = $('weather-data-status'), msg = [];
  var showCredit = !!S.rain && !replay;
  show($('weather-radar-credit'), showCredit);
  var showPrecipCredit = !!(S.layers & PRECIP_LAYER) && !replay;
  show($('weather-precip-credit'), showPrecipCredit);
  var showCloudCredit = !!(S.layers & CLOUD_LAYER) && !replay;
  show($('weather-cloud-credit'), showCloudCredit);
  show($('cloud-color-legend'), showCloudCredit && observedCloud.hasVisibleCloud());
  if (!replay) {
    if (S.rain) {
      var radarTime = rainInfo && rainInfo.frame && weatherSourceMs(rainInfo.frame.time);
      var state = rainInfo && rainInfo.state;
      if (state === 'loading') msg.push('Radar loading');
      else if (state === 'empty') msg.push('Radar: no frames');
      else if (state === 'stale' || radarTime && !weatherFresh(radarTime, 1200000)) msg.push('Radar stale' + (radarTime ? ' · ' + weatherUTC(radarTime) : ''));
      else if (!radarTime) msg.push('Radar unavailable');
      else if (radarFallback) msg.push('Radar fallback (IEM/NOAA) · observation time unverified' + (radarCoverage < 1 ? ' · partial tiles' : ''));
      else msg.push('Radar ' + weatherUTC(radarTime) + (radarCoverage === 0 ? ' · coverage unconfirmed' : radarCoverage < 1 ? ' · partial tiles' : ''));
    }
    if (showCloudCredit) msg.push(observedCloud.status());
    if (showPrecipCredit) msg.push(observedPrecip.status());
    if (S.layers & FORECAST_LAYERS) {
      var currentGrid = weatherAreaContainsCenter(wxSourceArea) && wxGrid;
      var total = currentGrid ? wxGrid.length : 0;
      var valid = 0, complete = 0, newestValid = 0, wanted = S.layers & FORECAST_LAYERS;
      if (total) wxGrid.forEach(function (sample) {
        if (!weatherFresh(sample.sourceAt, 1800000)) return;
        var present = (Number.isFinite(sample.wind) && Number.isFinite(sample.dir) ? 1 : 0) |
          (Number.isFinite(sample.temp) ? 8 : 0);
        if (present & wanted) { valid++; newestValid = Math.max(newestValid, sample.sourceAt); }
        if ((present & wanted) === wanted) complete++;
      });
      if (wxGridFailed || !currentGrid || wxEmptyAt !== null && Date.now() - wxEmptyAt > 360000) msg.push('Forecast unavailable');
      else if (wxEmptyAt !== null) msg.push('Forecast: no samples');
      else if (!valid) msg.push(wxOlder ? 'Forecast unavailable · older samples ignored' :
        wxSourceAt && !weatherFresh(wxSourceAt, 1800000) ? 'Forecast stale' : 'Forecast unavailable');
      else if (complete === total) msg.push('Forecast valid ' + weatherUTC(newestValid));
      else msg.push('Forecast partial · ' + valid + '/' + total + ' sites' +
        (valid !== complete ? ' · incomplete layers' : ''));
    }
    if (S.layers & 16) {
      if (metarFailed || !weatherAreaContainsCenter(metarSourceArea) || metarEmptyAt !== null && Date.now() - metarEmptyAt > 360000) msg.push('METAR unavailable');
      else if (metarPartial) msg.push('METAR partial · ' +
        (weatherFresh(metarSourceAt, 5400000) ? 'observed ' + weatherUTC(metarSourceAt) : 'no current reports from available area'));
      else if (metarEmptyAt !== null) msg.push('METAR: no reports');
      else if (metarOlder && !metarSourceAt) msg.push('METAR unavailable · older reports ignored');
      else if (metarOlder && weatherFresh(metarSourceAt, 5400000)) msg.push('METAR partial · older reports ignored');
      else if (!metarSourceAt) msg.push('METAR: source time unverified');
      else if (!weatherFresh(metarSourceAt, 5400000)) msg.push('METAR stale · ' + weatherUTC(metarSourceAt));
      else msg.push('METAR observed ' + weatherUTC(metarSourceAt));
    }
  }
  var message = msg.join(' · ');
  if (status.textContent !== message) status.textContent = message;
  var pillVisible = !!message || showCredit || showPrecipCredit || showCloudCredit;
  show($('weather-data-pill'), pillVisible);
  syncWeatherPillFade(pillVisible, message);
}
/* v29: the weather/radar/METAR info pill fades away 5 s after it appears or
   after the user toggles WX, a weather layer, radar mode, or the frame changes. */
var WEATHER_PILL_MS = 5000, WEATHER_PILL_FADE_MS = 600;
var weatherPillTimer = null, weatherPillHideTimer = null, weatherPillKey = null;
function clearWeatherPillTimers() {
  if (weatherPillTimer !== null) { clearTimeout(weatherPillTimer); weatherPillTimer = null; }
  if (weatherPillHideTimer !== null) { clearTimeout(weatherPillHideTimer); weatherPillHideTimer = null; }
}
function weatherPillModeKey() {
  var cloudFrame = typeof observedCloud !== 'undefined' && observedCloud.frame ? observedCloud.frame() : 0;
  var precipFrame = typeof observedPrecip !== 'undefined' && observedPrecip.frame ? observedPrecip.frame() : 0;
  return [S.rain || 0, S.layers & (FORECAST_LAYERS | 16 | CLOUD_LAYER | PRECIP_LAYER), cloudFrame, precipFrame].join('|');
}
function revealWeatherPill() {
  var pill = $('weather-data-pill');
  clearWeatherPillTimers();
  if (!pill || !pill.classList) return;
  pill.classList.remove('weather-pill-fading');
  pill.classList.remove('weather-pill-faded');
  weatherPillTimer = setTimeout(function () {
    weatherPillTimer = null;
    pill.classList.add('weather-pill-fading');
    weatherPillHideTimer = setTimeout(function () {
      weatherPillHideTimer = null;
      pill.classList.remove('weather-pill-fading');
      pill.classList.add('weather-pill-faded');
      if (typeof syncHudRepaint === 'function') syncHudRepaint(); /* faded pill is no longer a HUD obstacle */
    }, WEATHER_PILL_FADE_MS);
  }, WEATHER_PILL_MS);
}
function syncWeatherPillFade(visible, message) {
  if (!visible || replay) {
    clearWeatherPillTimers();
    weatherPillKey = null;
    var pill = $('weather-data-pill');
    if (pill && pill.classList) { pill.classList.remove('weather-pill-fading'); pill.classList.remove('weather-pill-faded'); }
    if (typeof syncHudRepaint === 'function') syncHudRepaint();
    return;
  }
  var key = weatherPillModeKey() + '|' + message;
  if (key === weatherPillKey) return;
  weatherPillKey = key;
  revealWeatherPill();
}
/* v30: a user weather toggle re-shows the pill immediately, even when the
   off/on taps land inside one 1.7 s status interval and the content key is
   unchanged from before the fade. */
function rearmWeatherPill() {
  weatherPillKey = null;
  updateWeatherDataStatus();
}
function refreshVisibleWeather() {
  if (!weatherCanFetch()) return;
  if (S.rain) fetchRain();
  if (S.layers & CLOUD_LAYER) observedCloud.refresh();
  if (S.layers & PRECIP_LAYER) observedPrecip.refresh();
  if (S.layers & FORECAST_LAYERS) fetchWxGrid();
  if (airportMarkersWanted()) fetchMetars();
  if (station && !reportInvalid && controlsOpen && !$('weather-panel').classList.contains('hidden') &&
      Date.now() - reportRequestedAt >= 120000) showReport();
}
setInterval(function () { updateWeatherDataStatus(); updateReportAge(); }, 1700);

/* layer refresh timers */
setInterval(refreshVisibleWeather, 60000);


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
  function resetPrivacy(now) {
    // Fail closed when the relay reports more restricted IDs than it could list.
    prune(now);
    frames.length = 0; size = 0; seen.clear(); restricted.clear();
    privacyHold = Math.max(privacyHold, now + span);
  }
  function identityHeld(id, now) {
    return now < privacyHold || (restricted.has(id) && restricted.get(id) >= now - span);
  }
  return { record: record, exclude: exclude, resetPrivacy: resetPrivacy, identityHeld: identityHeld, range: range, at: at, trail: trail };
}
/* replay-history end */

var replayHistory = createReplayHistory();
var replay = null, replayHits = [], replayPointer = null;
function recordLiveReplay(payload, received, privacyOnly, trustedLate) {
  var excluded = new Set();
  if (payload.privacyReset === true) {
    replayHistory.resetPrivacy(received);
    for (var k in aircraft) {
      aircraft[k].detailRestricted = true;
      aircraft[k].callsign = aircraft[k].reg = '';
    }
    if (typeof alertState !== 'undefined') {
      alertState.hex = ''; alertState.text = ''; alertState.until = 0;
      alertState.seen.clear();
    }
    /* The banner can still name an emergency identity that the relay left out of
       the bounded restricted list, so a global reset drops it unconditionally. */
    if (typeof banner !== 'undefined') banner = null;
    $('banner').textContent = '';
    $('banner').classList.remove('emergency');
    show($('banner'), false);
    document.body.classList.remove('has-banner');
    if (replay) { replayHits = []; replay.pick = replay.pickTrail = null; refreshReplay(); }
    if (typeof selected !== 'undefined' && selected) {
      if (aircraft[selected]) renderDetail();
      else {
        /* A card left over from an aircraft that is no longer tracked must not keep its identity text. */
        selected = '';
        $('detail-title').textContent = ''; $('detail-body').textContent = ''; $('detail-source').textContent = '';
        if ($('detail-route')) { $('detail-route').textContent = ''; show($('detail-route'), false); }
      }
    }
    if (typeof followHex !== 'undefined' && followHex && !replay) updateFollowChip();
  }
  for (var j = 0; j < payload.ac.length; j++) {
    var raw = payload.ac[j];
    if (trustedLate && (!raw || (raw.dbFlags !== undefined &&
        (!Number.isInteger(raw.dbFlags) || raw.dbFlags < 0 || raw.dbFlags > 255)))) continue;
    if (raw && typeof raw.hex === 'string' && /^~?[0-9a-f]{6}$/i.test(raw.hex) && aircraftPrivacyRestricted(raw)) {
      excluded.add(raw.hex.toLowerCase());
    }
  }
  if (excluded.size) {
    replayHistory.exclude(excluded, received);
    excluded.forEach(function (id) {
      var live = aircraft[id];
      if (!live) return;
      live.detailRestricted = true;
      live.callsign = live.reg = '';
    });
    if (typeof alertState !== 'undefined' && excluded.has(alertState.hex)) {
      alertState.hex = ''; alertState.text = ''; alertState.until = 0;
    }
    if (typeof banner !== 'undefined' && banner && excluded.has(banner.hex)) {
      banner = null;
      $('banner').textContent = '';
      show($('banner'), false);
    }
    if (typeof selected !== 'undefined' && excluded.has(selected) && !replay && aircraft[selected]) renderDetail();
    if (replay) {
      replayHits = [];
      if (replay.pick && excluded.has(replay.pick.hex)) replay.pick = replay.pickTrail = null;
      refreshReplay();
    }
  }
  if (privacyOnly || typeof payload.now !== 'number' || !Number.isFinite(payload.now)) return;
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
    if (Math.abs(live.seenAt - observed) > 0.01) continue;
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
function refreshReplayPicker() {
  var picker = $('replay-aircraft');
  if (!picker) return;
  var rows = replay.shown ? replay.shown.points : [];
  if (picker.frameRows !== rows && (rows.length || picker.frameRows && picker.frameRows.length)) {
    picker.textContent = '';
    var blank = document.createElement('option');
    blank.value = ''; blank.textContent = rows.length ? 'Choose a recorded aircraft' : 'No recorded aircraft in this frame';
    picker.appendChild(blank);
    rows.forEach(function (row) {
      var option = document.createElement('option');
      option.value = row.hex; option.textContent = row.label + ' (' + row.hex.toUpperCase() + ')';
      picker.appendChild(option);
    });
  }
  picker.frameRows = rows;
  picker.value = replay.pick ? replay.pick.hex : '';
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
  refreshReplayPicker();
}
function enterReplay() {
  if (replay || mapGestureInProgress()) return;
  endMapGestureForModeChange();
  clearForcedViewportScan('enterReplay');
  hitBoxes = []; labelHitBoxes = [];
  replay = { when: null, pick: null, shown: null, lat: view.lat, lon: view.lon, radarAnchor: radarAnchor || home() };
  document.body.classList.toggle('replaying', true);
  show($('replay-panel'), true);
  $('btn-replay').setAttribute('aria-expanded', 'true');
  refreshReplay();
  $('replay-live').focus();
}
function leaveReplay() {
  if (!replay) return;
  clearForcedViewportScan('leaveReplay');
  if (replay) { replay.shown = replay.pick = null; refreshReplayPicker(); }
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
if ($('replay-aircraft')) $('replay-aircraft').addEventListener('change', function () {
  var id = this.value;
  if (!replay) return;
  var frame = replayHistory.at(replay.when, Date.now());
  replay.pick = frame ? frame.points.find(function (row) { return row.hex === id; }) || null : null;
  refreshReplay();
});
$('replay-panel').addEventListener('keydown', function (e) {
  if (e.key === 'Escape') { e.preventDefault(); leaveReplay(); }
});
// Capture only while Replay is visibly active; normal map tap/hold/drag/pinch
// listeners are untouched. Replay never changes the live camera or query.
['pointerdown','pointerup','pointermove','pointercancel','lostpointercapture'].forEach(function (type) {
  document.addEventListener(type, function (e) {
    if (!replay) return;
    if (e.target !== canvas) {
      // An outside release/cancel ends the map press but belongs to the
      // actual target; don't swallow controls' events or pick a marker.
      if (replayPointer && replayPointer.id === e.pointerId &&
          (type === 'pointerup' || type === 'pointercancel' || type === 'lostpointercapture')) replayPointer = null;
      return;
    }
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
    var best = null, distance = 25, rp = canvasPointer(e);
    for (var i = 0; i < replayHits.length; i++) {
      var hit = replayHits[i], d = Math.hypot(rp.x - hit.x, rp.y - hit.y);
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
var params = new URLSearchParams(location.search);
if (params.get('home') && !S.home) { var ph = parseLatLon(params.get('home')); if (ph) { S.home = ph; S.homeLabel = ph.lat.toFixed(4) + ', ' + ph.lon.toFixed(4); } }
if (params.get('photo') === '1') S.photo = true;
view.lat = home().lat; view.lon = home().lon;
updateChrome();
panWeatherPending = true;
poll();
if (S.rain) fetchRain();
if (S.layers & CLOUD_LAYER) observedCloud.refresh();
if (S.layers & PRECIP_LAYER) observedPrecip.refresh();
requestAnimationFrame(frame);
setInterval(updateChrome, 2000);

/* v32: iPhone page zoom (pinch / double-tap, which stays available for accessibility)
   shrinks the visible visual viewport while the layout viewport keeps its width, so
   fixed chrome on the right (SETTINGS, weather panel buttons/tabs, RANGE) was clipped.
   While zoomed, fit #app to the visible visual viewport and mark narrow visible widths
   so the compact portrait rules apply. Unzoomed layout is unchanged. */
(function fitZoomedViewport() {
  var vv = window.visualViewport, app = $('app');
  if (!vv || !app || !document.body || !document.body.classList) return;
  var pending = false;
  function apply() {
    pending = false;
    var zoomed = vv.scale > 1.01 && vv.width > 0 && vv.width < window.innerWidth - 1;
    var st = app.style;
    if (!zoomed) {
      if (st.width) { st.left = st.top = st.right = st.bottom = st.width = st.height = ''; }
      /* v34: if the layout viewport is shorter than the visible viewport (iOS landscape
         after rotation / toolbar changes), extend #app to the visible bottom edge. */
      var visibleBottom = vv.height > 0 && vv.scale <= 1.01 ? vv.height + vv.offsetTop : 0;
      var layoutH = Math.max(window.innerHeight || 0, document.documentElement ? document.documentElement.clientHeight || 0 : 0);
      /* v34 PR #11 HOLD: decide from the unadjusted layout height only. app.clientHeight
         already includes a previous override, so using it cleared the override on the
         next event and the gap returned. */
      if (visibleBottom > layoutH + 1) {
        st.bottom = 'auto'; st.height = Math.round(visibleBottom) + 'px';
      } else if (st.height && !st.width) {
        /* v35 Qodex PR #13: never extend #app to screen.height; only the measured
           visual viewport bottom above is an extension target. */
        st.height = ''; st.bottom = '';
      }
    } else {
      st.right = 'auto'; st.bottom = 'auto';
      st.left = vv.offsetLeft + 'px'; st.top = vv.offsetTop + 'px';
      st.width = vv.width + 'px'; st.height = vv.height + 'px';
    }
    document.body.classList.toggle('vv-zoomed', zoomed);
    document.body.classList.toggle('vv-narrow', zoomed && vv.width <= 430);
    if (typeof layout === 'function') layout();
  }
  function scheduleFit() { if (!pending) { pending = true; requestAnimationFrame(apply); } }
  vv.addEventListener('resize', scheduleFit);
  vv.addEventListener('scroll', scheduleFit);
  window.addEventListener('resize', scheduleFit);
  window.addEventListener('orientationchange', scheduleFit);
  apply();
})();

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations().then(function (regs) {
    var appScope = new URL('./', location.href).href;
    var ownWorker = new URL('sw.js', appScope).href;
    regs.forEach(function (reg) {
      var workers = [reg.active, reg.waiting, reg.installing].filter(Boolean);
      if (reg.scope === appScope && workers.length && workers.every(function (w) {
        return w.scriptURL.split('?')[0] === ownWorker;
      })) reg.unregister();
    });
  }).catch(function () {});
}
if (window.caches && caches.keys) {
  caches.keys().then(function (keys) {
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].indexOf('flight-web-') === 0) caches.delete(keys[i]);
    }
  }).catch(function () {});
}
window.FlightWeb = { state: function () { return { S: S, selected: selected, followHex: followHex, view: view, count: order.length }; },
  /* v34 audit hooks: placed callsign pill rects and the visible map frame (canvas CSS px). */
  labels: function () { return placedLabelRects.map(function (r) { return { hex: r.hex, text: r.text, x: r.x, y: r.y, w: r.w, h: r.h }; }); },
  mapFrame: function () { return mapFrameBounds(); } };
/* FC-74: Airport Info panel close button. */
if ($('airport-close')) $('airport-close').addEventListener('click', function () { closeAirportInfo(); });

})();
