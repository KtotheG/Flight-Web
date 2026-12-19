// Same-origin Cloudflare entry. Static assets are routed by Wrangler.
import proxy from "../worker.js";

function dynamic(path) {
  return path === "/healthz" || path.startsWith("/api/") || path.startsWith("/tiles/");
}

function allowedOrigin(request, url) {
  const origin = request.headers.get("Origin");
  const site = request.headers.get("Sec-Fetch-Site");
  return (origin === null || origin === url.origin) &&
    (site === null || site === "same-origin" || site === "none");
}

function edgeRequest(request) {
  const headers = new Headers(request.headers);
  // The direct workers.dev edge supplies CF metadata and the connecting IP.
  // Do not use forwarded client assertions for a rate-limit identity.
  for (const h of ["CF-Connecting-IP", "X-Forwarded-For", "X-Real-IP", "True-Client-IP"]) headers.delete(h);
  const cf = request.headers.get("CF-Connecting-IP");
  if (request.cf && /^[A-Z]{3}$/.test(request.cf.colo || "") &&
      cf && /^[0-9a-f:.]{1,64}$/i.test(cf)) headers.set("CF-Connecting-IP", cf);
  return new Request(request, { headers });
}

function sameOriginResponse(response, path, head) {
  const headers = new Headers(response.headers);
  for (const name of [...headers.keys()]) {
    if (name.startsWith("access-control-") || name === "set-cookie" || name === "set-cookie2") headers.delete(name);
  }
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  if (!path.startsWith("/tiles/") || !response.ok) headers.set("Cache-Control", "no-store");
  if (head) headers.delete("Content-Length");
  return new Response(head ? null : response.body, { status: response.status, headers });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/" && (request.method === "GET" || request.method === "HEAD")) {
      url.pathname = "/index.html";
      return env.ASSETS.fetch(new Request(url, { method: request.method, headers: request.headers }));
    }
    if (!dynamic(path)) return env.ASSETS.fetch(request);
    const head = request.method === "HEAD";
    if (!allowedOrigin(request, url)) {
      return sameOriginResponse(Response.json({ error: "same-origin requests only" }, { status: 403 }), path, head);
    }
    if (request.method !== "GET" && !head) {
      return sameOriginResponse(Response.json({ error: "method not allowed" }, { status: 405, headers: { Allow: "GET, HEAD" } }), path, head);
    }
    return sameOriginResponse(await proxy.fetch(edgeRequest(request), { cityPostalOnly: true, adsbCanonicalOnly: true }), path, head);
  },
};
