/**
 * Safe post-login redirect helpers (OWASP CWE-601 guard).
 * Rejects protocol-relative URLs (`//evil.com`), backslashes, external origins,
 * and auth-page redirect loops (`/login`, `/register`).
 */

const AUTH_LOOP_PATHS = new Set(['/login', '/register']);

export const POST_AUTH_REDIRECT_STORAGE_KEY = 'thumpiks_post_auth_redirect';
export const POST_AUTH_REDIRECT_TTL_MS = 10 * 60 * 1000; // 10 minutes

export interface PostAuthDestination {
  to: string;
  state?: unknown;
  fromRedirect: boolean;
}

interface StoredPostAuthRedirect {
  to: string;
  state?: unknown;
  savedAt: number;
}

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
 * Extract only the `{ from }` redirect wrapper when toggling between
 * `/login` and `/register` so unrelated page state never leaks.
 */
export function extractForwardableFromState(
  state: unknown
): { from: unknown } | undefined {
  if (!state || typeof state !== 'object') {
    return undefined;
  }
  const from = (state as { from?: unknown }).from;
  if (!from) {
    return undefined;
  }
  return { from };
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

function sanitizeForwardedState(rawState: unknown): unknown {
  if (rawState === undefined) {
    return undefined;
  }
  // Prevent recursively nesting a previous `{ from: ... }` redirect wrapper
  if (
    rawState !== null &&
    typeof rawState === 'object' &&
    'from' in (rawState as Record<string, unknown>)
  ) {
    return undefined;
  }
  return rawState;
}

/**
 * Resolve both the validated destination path AND any original route `state`
 * (e.g. custom preset dimensions passed into `PresetEditorPage`).
 * Never forwards `from.state` when falling back to `fallback`.
 */
export function resolvePostAuthDestination(
  locationState: unknown,
  fallback = '/dashboard'
): PostAuthDestination {
  const rawPath = extractRedirectFromState(locationState);
  const safeTo = getSafeRedirectPath(rawPath, '');
  if (!safeTo) {
    return { to: fallback, state: undefined, fromRedirect: false };
  }

  const from =
    locationState && typeof locationState === 'object'
      ? (locationState as { from?: unknown }).from
      : undefined;
  const rawFromState =
    from && typeof from === 'object' && 'state' in (from as object)
      ? (from as { state?: unknown }).state
      : undefined;

  return {
    to: safeTo,
    state: sanitizeForwardedState(rawFromState),
    fromRedirect: true,
  };
}

/**
 * Persist a validated post-OAuth destination in tab-scoped `sessionStorage`
 * with a short TTL. Wrapped in `try/catch` for restricted storage contexts.
 */
export function savePostAuthRedirect(dest: PostAuthDestination): void {
  if (!dest.fromRedirect) {
    clearPostAuthRedirect();
    return;
  }
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) {
      return;
    }
    const payload: StoredPostAuthRedirect = {
      to: dest.to,
      savedAt: Date.now(),
      ...(dest.state !== undefined ? { state: dest.state } : {}),
    };
    window.sessionStorage.setItem(
      POST_AUTH_REDIRECT_STORAGE_KEY,
      JSON.stringify(payload)
    );
  } catch {
    // Gracefully degrade to /dashboard if storage is unavailable or state isn't serializable
  }
}

/**
 * Clear any stored post-OAuth redirect (used on login/register/logout).
 */
export function clearPostAuthRedirect(): void {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) {
      return;
    }
    window.sessionStorage.removeItem(POST_AUTH_REDIRECT_STORAGE_KEY);
  } catch {
    // Ignore storage access errors
  }
}

/**
 * One-shot read and delete of a stored post-OAuth redirect.
 * Re-validates the path with `getSafeRedirectPath` and enforces the TTL.
 */
export function consumePostAuthRedirect(
  now = Date.now()
): PostAuthDestination | null {
  try {
    if (typeof window === 'undefined' || !window.sessionStorage) {
      return null;
    }
    const raw = window.sessionStorage.getItem(POST_AUTH_REDIRECT_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    window.sessionStorage.removeItem(POST_AUTH_REDIRECT_STORAGE_KEY);

    const parsed = JSON.parse(raw) as Partial<StoredPostAuthRedirect>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.savedAt !== 'number'
    ) {
      return null;
    }
    const ageMs = now - parsed.savedAt;
    if (ageMs < 0 || ageMs > POST_AUTH_REDIRECT_TTL_MS) {
      return null;
    }

    const safeTo = getSafeRedirectPath(parsed.to, '');
    if (!safeTo) {
      return null;
    }

    return {
      to: safeTo,
      state: sanitizeForwardedState(parsed.state),
      fromRedirect: true,
    };
  } catch {
    return null;
  }
}
