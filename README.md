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
- **Demo simulation** (Settings → Preview, or `?demo=1`) shows simulated traffic; it also turns on
  automatically if the live aircraft feed cannot be reached.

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

## Anywhere access (optional, $0)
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
