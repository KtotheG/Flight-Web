# Flight-Web, same-origin Cloudflare Workers Free deployment

Source pin: KtotheG/Flight-Web `b7e47669683a4d574531545caa083238a5322816`, Git tree `2ef9eaee2cc2b0430da5af9b3068be096cb90582`. This is a separate deployment candidate; none of these files have been published and the Grok URL is unchanged.

## What's different

- `wrangler.jsonc` binds `web/` as `ASSETS`; production touch/map logic, styles, manifest, SW and icons are unchanged; the Cloudflare-only Home labels and location-mode setting are updated. Existing paths remain valid, including `/index.html` (recommended link), `/manifest.json`, `/sw.js`, API and tile paths. The tiny `/` alias, API/tiles and health invoke the Worker. `/index.html` and the other matched files are served directly as static assets.
- `cloudflare/entry.js` uses the existing real-provider proxy; it does not change providers into fixtures. It strips wildcard CORS/upstream cookies, rejects browser cross-origin proxy use, and keys the existing per-isolate limits from Cloudflare edge IP metadata, never unverified forwarded addresses. This is not private authentication or a globally enforced rate limit.
- `worker.js` maintains only adsb.lol’s documented canonical point/radius API from the Cloudflare entry; the unauthenticated Airplanes.live fallback is not used on this host and uses a namespaced GET cache key for each ATIS station, never the actual upstream POST as a cache key. Each provider request and body read has a five-second deadline and a 4 MiB decoded-body cap. Cache API failure won't prevent valid provider responses.
- This public entry never calls Nominatim. City name (optionally qualified with state/country) and US ZIP use Open-Meteo non-commercial geocoding; street-address lookup is unavailable. GPS and manual latitude/longitude still work. This avoids requiring an application-wide Nominatim usage gate.
- `web/_headers` preserves revalidation of the PWA shell/assets. The Cloudflare client honors ADS-B quota 429 Retry-After across pan/zoom, Home and visibility without blocking independent weather updates, and displays source/license attribution. A single fixture or a successful first live frame is not a sustained capacity guarantee. No replacement Grok deployment, custom domain, account/credential setup, paid subscription, add-on binding, or remote preview was created.

## Free-only handoff

Requires an already-authorized Cloudflare account verified to be on Workers Free and an existing free workers.dev subdomain. Do not add billing, enroll in a paid service, or overwrite an existing Worker. The proposed name `airspace-personal-flight-web` must be checked as unused in the target account. Use the existing authorized Cloudflare tooling/session, not credentials copied into this repository. Static assets are free and unlimited; Worker executions share the Free account's 100,000 requests/day cap (midnight UTC reset); this is not unlimited live use. At five-second traffic cadence a continuously open app attempts ~17,280 ADS-B polls/day. The public keyless adsb.lol tier is documented at 500/day/IP, independent of Cloudflare’s account quota. This revision respects upstream quota delays and shows stale/limited data rather than inventing aircraft. It is not intended as a 24-hour five-second data entitlement; sessions, suitable authorized quota, or a lower agreed refresh cadence are separate decisions. Stay on Free and expect dynamic data to stop if the account quota is exhausted. Live third-party provider availability/terms still apply; this is a personal display, not operational aviation weather.

The only publish step, for the separately authorized publisher once the independent reviewer clears the final source and the above checks pass, is `npx wrangler@4.176.0 deploy` from this folder. Use the URL reported by Cloudflare and send its `/index.html` path. Verify the deployed static app checksum, `/healthz`, app requests returning real ADS-B and weather, and the live iPhone drag/pinch/repeat pan, Follow/Stop, and saved Home before reporting acceptance. Keep the existing Grok link unchanged. A first visit to the new origin sets its own Home; it cannot read settings saved on the Grok origin.

## Local-only validation

```sh
node --test tests/cloudflare-worker.test.mjs
node tests/follow-regression.cjs
python3 -m unittest discover -s tests
WRANGLER_SEND_METRICS=false npx wrangler@4.176.0 deploy --dry-run --outdir /tmp/flight-wrangler-dry-run
```

Tests substitute in-process provider responses only; the deployment contains no fake-data branch or test endpoint. CLI dry-run doesn't upload. Do not use `wrangler dev --remote` or deploy during review. Run the offline mocked Worker tests, full Follow/Free Map/touch and quota regressions, and 12 Python tests before publishing. Wrangler 4.176.0 dry-run accepted the static ASSETS binding. Full local Wrangler HTTP runtime could not start because this environment disallows its interface-address probe; no deployment, live provider probe, or Safari acceptance is claimed.

Official docs: [Cloudflare asset bindings](https://developers.cloudflare.com/workers/static-assets/binding/), [Workers Free limits](https://developers.cloudflare.com/workers/platform/limits/), [static asset billing](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/), [workers.dev routing](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/), [edge IP header behavior](https://developers.cloudflare.com/fundamentals/reference/http-headers/), [Open-Meteo geocoding](https://open-meteo.com/en/docs/geocoding-api), [adsb.lol API and quotas](https://www.adsb.lol/docs/open-data/api), [adsb.lol OpenAPI](https://api.adsb.lol/api/openapi.json), [ODbL 1.0](https://opendatacommons.org/licenses/odbl/1-0/).
