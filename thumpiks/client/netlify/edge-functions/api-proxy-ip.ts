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
 * Only sets authenticated `X-Client-IP` and `X-Proxy-Secret` headers when both
 * `API_PROXY_SECRET` and `context.ip` are available.
 */

export default async (request: Request, context: Context) => {
  const proxySecret = Netlify.env.get("API_PROXY_SECRET");

  const headers = new Headers(request.headers);
  headers.delete("X-Client-IP");
  headers.delete("X-Proxy-Secret");
  headers.delete("X-Real-IP");

  if (proxySecret && context.ip) {
    headers.set("X-Client-IP", context.ip);
    headers.set("X-Proxy-Secret", proxySecret);
  }

  return context.next(new Request(request, { headers }));
};

export const config: Config = {
  path: ["/api/*"],
};
