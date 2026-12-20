# Flight-Web — Airspace Personal for iPhone & iPad Air 2

A crisp, full-screen Safari web app (PWA) of the **Airspace Personal** radar from the Waveshare 7B
Flight project, adapted for iPhone and iPad Air 2 (iPadOS 15.8) in **landscape and portrait**.
It is a standalone repo: nothing here changes [KtotheG/Flight](https://github.com/KtotheG/Flight).

Vanilla ES2020 + HTML5 Canvas, no frameworks, no build step, no API keys.

## Same features and controls as the 7B
- Top bar: **FIND**, **ALERT** (new-aircraft notices), **EMRG** (emergency banners), **WX** (rain radar),
  range button (opens the legend), **SETTINGS**.
- Legend: ADS-B category symbols, **RANGE** 1 / 2.5 / 5 / 10 / 25 / 30 / 40 / 50 / 100 NM, **ALTITUDE FILTER**
  ALL / < 5k / < 10k / 10k-30k / > 30k ft.
- **Controls** button reveals the toolbar (range cycle, Map: Radar/Photo, Theme Cool/Warm, Wi-Fi status,
  Set home location, Settings), the **LAYERS** card (Wind, Cloud, Precip, Temp, Airports, Sectional) and
  the **Weather radar** Off / On (45%) / On (75%) button.
- Airport weather panel: traffic count, Phone info, Saved airports (last 3), ICAO lookup, METAR / TAF / ATIS / ASOS / AWOS.
- Tap an aircraft for its details (same fields as the 7B); Close or tapping empty map closes it.
- **FIND** a callsign / flight number / ICAO hex to follow it: smooth glide, camera centers on the aircraft,
  cyan trail of the last 128 positions, "FOLLOWING" chip. All layers pan together.
- Photo map: Sentinel-2 day imagery with the day/night composite and VIIRS city-light glow.
- Settings: ring colors White / Cyan / Green / Amber + custom Hue/Sat/Bri, plus the paired-phone options
  (range, display, radar background, airport ICAO, home location).
- Home location by street address, city/state, ZIP, or `lat, lon`, or **Use current GPS**; saved in `localStorage`.
- Live aircraft and weather depend on their respective feeds. When a feed fails, the app reports its status and retries.

Landscape uses the 7B-style right-side panel; portrait uses a compact top HUD and a bottom sheet.

## Run on the MSI / home Wi-Fi
```bash
python3 server.py          # serves the app + proxy on 0.0.0.0:8080
```
1. On the iPhone / iPad (same Wi-Fi) open Safari to `http://<msi-ip>:8080`.
2. Tap **Share → Add to Home Screen** to launch it full-screen like an app.

Find the MSI IP with `hostname -I` (WSL) or `ipconfig` (Windows). If Windows Firewall blocks port 8080,
allow inbound TCP 8080 for Python. Note: iOS only allows GPS on HTTPS or localhost, so over plain
home-Wi-Fi HTTP use address / ZIP / coordinates instead of **Use current GPS**.

## Anywhere access

Use the Python server (`Procfile`, Python 3.12) for the audited same-origin runtime. The older
Cloudflare Worker + GitHub Pages recipe below is optional legacy configuration. It is not equivalent:
it does not provide verified aircraft-source attribution or the Python readiness and resource controls.

### Legacy static hosting setup
1. Create a free Cloudflare Worker and paste in `worker.js` (same `/api/*` and `/tiles/*` endpoints).
2. Host `web/` on GitHub Pages (Settings → Pages → deploy from `main`, folder `/web` via a workflow or `gh-pages` branch).
3. Edit `web/config.js`: `window.FLIGHT_WEB_CONFIG = { apiBase: "https://<your-worker>.workers.dev" };`

## Data sources (free, no key)
adsb.lol aircraft · RainViewer rain radar · FAA VFR Sectional (ArcGIS, same tiles as the 7B) ·
EOX Sentinel-2 cloudless + NASA GIBS VIIRS night lights · Open-Meteo · aviationweather.gov ·
Iowa Environmental Mesonet (ASOS/AWOS) · ATIS Relay · Nominatim + Open-Meteo geocoding.

## Tests
```bash
python3 -m unittest discover -s tests -v
```

### Aircraft details

The live aircraft inspector shows the readsb long type name when supplied. A deliberately small fallback maps only unambiguous active exact type identifiers from the [Virtual Radar Server model/type table](https://github.com/vradarserver/standing-data/tree/main/model-type/schema-01). Airline names use a small exact ICAO-code subset of its [airline table](https://github.com/vradarserver/standing-data/tree/main/airlines/schema-01). Both tables use [CC0](https://github.com/vradarserver/standing-data/blob/main/LICENSE) and retain [upstream credits](https://www.virtualradarserver.co.uk/Credits.aspx). The aircraft type code remains visible when the make/model is unavailable. The code does not use registered-owner data.

Tapping an eligible fresh live commercial aircraft can fetch one [VRS standing-data entry](https://github.com/adsblol/vrs-standing-data) by broadcast callsign. Only that callsign is sent to the public standing-data host; the request omits cookies, referrer, account information, registration, aircraft ICAO hex, and coordinates. The browser still connects to that host in the ordinary way. The two distinct endpoints must match both airport rows and the callsign must match exactly. A match is a **likely route, not confirmation of the current leg**. Ambiguous, old, missing, unavailable, non-ICAO, private, military, redacted, PIA and LADD entries are not inferred. A missing unambiguous reference leaves the row unavailable. No metadata lookup is attached to traffic polling or replay.

Run the offline regression with `node tests/aircraft-details-regression.cjs` (v12 baseline fails the new tap behavior).
