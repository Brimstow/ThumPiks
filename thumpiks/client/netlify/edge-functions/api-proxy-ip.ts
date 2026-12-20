import type { Config, Context } from "@netlify/edge-functions";

/**
 * API Proxy Client-IP Edge Function
 *
 * Forwards the true client IP (`context.ip`) to Railway along with a shared
 * `X-Proxy-Secret` header so Railway rate limiters don't collapse every user
 * behind Netlify's egress IP into a single bucket.
 *
 * Safe by default: if `API_PROXY_SECRET` is not configured in Netlify yet,
 * requests pass through untouched without leaking any header.
 */

export default async (request: Request, context: Context) => {
  const proxySecret = Netlify.env.get("API_PROXY_SECRET");

  if (!proxySecret) {
    return context.next();
  }

  const headers = new Headers(request.headers);
  if (!context.ip) {
    headers.delete("X-Client-IP");
    headers.delete("X-Proxy-Secret");
    return context.next(new Request(request, { headers }));
  }

  headers.set("X-Client-IP", context.ip);
  headers.set("X-Proxy-Secret", proxySecret);

  return context.next(new Request(request, { headers }));
};

export const config: Config = {
  path: ["/api/*"],
};
