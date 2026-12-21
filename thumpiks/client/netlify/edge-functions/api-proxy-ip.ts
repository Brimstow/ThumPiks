import type { Config, Context } from "@netlify/edge-functions";

/**
 * API Proxy Client-IP Edge Function
 *
 * Forwards the true client IP (`context.ip`) to Railway along with a shared
 * `X-Proxy-Secret` header so Railway rate limiters don't collapse every user
 * behind Netlify's egress IP into a single bucket.
 *
 * Safe by default: always strips caller-supplied `X-Client-IP`, `X-Proxy-Secret`,
 * and `X-Real-IP` headers on every request, even before `API_PROXY_SECRET` is configured.
 * Mutates `request.headers` directly and returns `undefined` (Netlify's official pattern)
 * so `_redirects` `200` proxy rewrites forward headers without keeping the isolate open,
 * disabling conditional requests, or cloning streaming request bodies.
 */

export default async (request: Request, context: Context) => {
  const proxySecret = Netlify.env.get("API_PROXY_SECRET");

  request.headers.delete("X-Client-IP");
  request.headers.delete("X-Proxy-Secret");
  request.headers.delete("X-Real-IP");

  if (proxySecret && context.ip) {
    request.headers.set("X-Client-IP", context.ip);
    request.headers.set("X-Proxy-Secret", proxySecret);
  }
};

export const config: Config = {
  path: ["/api/*"],
};
