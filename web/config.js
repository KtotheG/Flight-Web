/* Optional: point the app at a Cloudflare Worker proxy when hosted statically (GitHub Pages).
   Leave apiBase empty when served by server.py (same-origin proxy). */
window.FLIGHT_WEB_CONFIG = window.FLIGHT_WEB_CONFIG || { apiBase: "", cityPostalOnly: true };
