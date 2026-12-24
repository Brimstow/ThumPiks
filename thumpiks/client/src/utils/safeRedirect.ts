/**
 * Safe post-login redirect helpers (OWASP CWE-601 guard).
 * Rejects protocol-relative URLs (`//evil.com`), backslashes, external origins,
 * and auth-page redirect loops (`/login`, `/register`).
 */

const AUTH_LOOP_PATHS = new Set(['/login', '/register']);

/**
 * Extract a raw redirect path string from React Router `location.state`.
 * Accepts either `{ from: '/path?a=1#h' }` or `{ from: { pathname, search, hash } }`.
 */
export function extractRedirectFromState(state: unknown): string | undefined {
  if (!state || typeof state !== 'object') {
    return undefined;
  }

  const from = (state as { from?: unknown }).from;
  if (typeof from === 'string') {
    return from;
  }

  if (from && typeof from === 'object') {
    const loc = from as {
      pathname?: unknown;
      search?: unknown;
      hash?: unknown;
    };
    if (typeof loc.pathname === 'string') {
      const search = typeof loc.search === 'string' ? loc.search : '';
      const hash = typeof loc.hash === 'string' ? loc.hash : '';
      return `${loc.pathname}${search}${hash}`;
    }
  }

  return undefined;
}

/**
 * Validate a candidate return-to path against the current origin.
 * Falls back to `fallback` (default `'/dashboard'`) for any unsafe or invalid input.
 */
export function getSafeRedirectPath(
  raw: unknown,
  fallback = '/dashboard'
): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    return fallback;
  }

  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) {
    return fallback;
  }

  const origin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'http://localhost';

  try {
    const parsed = new URL(raw, origin);
    if (parsed.origin !== origin) {
      return fallback;
    }
    if (AUTH_LOOP_PATHS.has(parsed.pathname)) {
      return fallback;
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}
