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
python3 -m pip install -r requirements.txt
python3 server.py          # serves the app + proxy on 0.0.0.0:8080
```
1. On the iPhone / iPad (same Wi-Fi) open Safari to `http://<msi-ip>:8080`.
2. Tap **Share → Add to Home Screen** to launch it full-screen like an app.

Find the MSI IP with `hostname -I` (WSL) or `ipconfig` (Windows). If Windows Firewall blocks port 8080,
allow inbound TCP 8080 for Python. Note: iOS only allows GPS on HTTPS or localhost, so over plain
home-Wi-Fi HTTP use address / ZIP / coordinates instead of **Use current GPS**.

## Observed cloud cover

**Cloud** draws actual NOAA GOES-19 CONUS physical cloud-mask pixels, day and night. Clear sky
is transparent; low-quality or out-of-coverage pixels are also transparent, but distinguished
in coverage status. Blue shades come from matching GOES Band 13 infrared brightness temperature
at any time of day, and appear only inside observed clouds. The legend labels darker blue as
colder and lighter blue as warmer; faint blue means no usable matching temperature. Color does
not indicate cloud thickness.
The display uses the satellite scan timestamp, not a forecast. It hides
expired frames rather than substituting the old forecast circles. Satellite estimates do not
establish operational flight conditions.

## Observed precipitation

**Precip** renders the NOAA MRMS surface precipitation rate estimate over the contiguous U.S.,
using the observation time in the source file. A fresh rendered frame distinguishes dry areas
from unknown radar coverage; old or missing data is never presented as clear. Rate colors from
light blue to red indicate increasing intensity (0–0.5, 0.5–2, 2–5, 5–15, 15–35, and ≥35 mm/h;
exactly zero is transparent). Local conditions can differ from the grid and small cells can be
missed when zoomed out. This display is not for operational aviation weather decisions.

**Weather radar** (RainViewer) and **Cloud** remain separate layers. The Python server
provides the NOAA layer; legacy static-only hosting does not include that endpoint.

## Anywhere access

Use the Python server (`Procfile`, Python 3.12) for the audited same-origin runtime. The older
Cloudflare Worker + GitHub Pages recipe below is optional legacy configuration. It is not equivalent:
it does not provide verified aircraft-source attribution or the Python readiness and resource controls.

### Legacy static hosting setup
1. Create a free Cloudflare Worker and paste in `worker.js` (same `/api/*` and `/tiles/*` endpoints).
2. Host `web/` on GitHub Pages (Settings → Pages → deploy from `main`, folder `/web` via a workflow or `gh-pages` branch).
3. Edit `web/config.js`: `window.FLIGHT_WEB_CONFIG = { apiBase: "https://<your-worker>.workers.dev" };`
4. Allow the GitHub Pages origin on the Worker: in the Worker settings add the variable
   `ALLOWED_ORIGINS` = `https://airspace-personal.apps.grok.bot,https://<your-account>.github.io`
   (exact scheme + host, no path). Without it the Worker answers only the published
   Airspace Personal origin, and the browser blocks the GitHub Pages app from reading
   the Worker responses. This legacy recipe is optional; the Python server is the audited runtime.

## Data sources (free, no key)
adsb.lol aircraft · RainViewer rain radar · FAA VFR Sectional (ArcGIS, same tiles as the 7B) ·
EOX Sentinel-2 cloudless + NASA GIBS VIIRS night lights · Open-Meteo · aviationweather.gov ·
Iowa Environmental Mesonet (ASOS/AWOS) · ATIS Relay · Nominatim + Open-Meteo geocoding.

## Tests
```bash
python3 -m unittest discover -s tests -v
```

### Aircraft details

The live aircraft card shows the received callsign, ADS-B source, age, distance, altitude,
ground speed, track, coordinates, squawk, and registration when eligible. Identifying details
are withheld for restricted tracks (including PIA and LADD), and the Follow control remains
available. Opening a card does not ask another service for aircraft data.

Run the offline privacy and card regression with `node tests/aircraft-card-live-only-regression.cjs`.
