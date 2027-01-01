import config from '../config/environment';

// JJ: Per-tool frontend timeouts (slightly longer than backend to allow backend's own timeout to fire first)
// Backend timeouts: enhance=30s, remove-bg=25s, generate=45s, inpaint=60s, face-swap=45s, upscale=60s, expand=45s
const AI_TOOL_TIMEOUT_MS: Record<string, number> = {
  enhance:    40_000,
  'remove-bg': 35_000,
  generate:   55_000,
  'generate-variants': 180_000,
  inpaint:    70_000,
  'face-swap': 55_000,
  upscale:    70_000,
  expand:     55_000,
  segment:    120_000,
  decompose:  120_000,
  'magic-grab': 120_000,
  'grab-text': 120_000,
  default:    55_000,
};

/** JJ: Get frontend timeout for an AI tool endpoint */
export function getAIToolTimeout(toolType: string): number {
  return AI_TOOL_TIMEOUT_MS[toolType] ?? AI_TOOL_TIMEOUT_MS.default;
}

/** JJ: Create an AbortController that auto-aborts after the given AI tool timeout */
export function createAIToolAbortController(toolType: string): {
  controller: AbortController;
  timeoutId: ReturnType<typeof setTimeout>;
  didTimeout: () => boolean;
} {
  const controller = new AbortController();
  const timeoutMs = getAIToolTimeout(toolType);
  let timedOut = false;
  const timeoutId = setTimeout(() => {
    timedOut = true;
    const reason =
      typeof DOMException === 'function'
        ? new DOMException(
            `AI tool ${toolType} timed out after ${timeoutMs}ms`,
            'TimeoutError'
          )
        : Object.assign(
            new Error(`AI tool ${toolType} timed out after ${timeoutMs}ms`),
            { name: 'TimeoutError' }
          );
    controller.abort(reason);
  }, timeoutMs);
  return { controller, timeoutId, didTimeout: () => timedOut };
}

/**
 * Authenticated fetch wrapper that uses HttpOnly cookies for auth.
 * This replaces the old pattern of reading tokens from localStorage.
 */
// Track if a token refresh is already in progress to prevent multiple simultaneous refreshes
let refreshPromise: Promise<boolean> | null = null;

// Track token expiration time for proactive refresh
let accessTokenExpiresAt: number = 0;
const PROACTIVE_REFRESH_BUFFER_MS = 60 * 1000; // Refresh 1 minute before expiration

/**
 * Get the access token expiration time from cookie (if available)
 * Note: We can't read HttpOnly cookies from JS, so we track when we last got a token
 */
function getTokenExpirationTime(): number {
  return accessTokenExpiresAt;
}

/**
 * Set the access token expiration time (called after successful login/refresh)
 */
export function setTokenExpiration(expiresInSeconds: number): void {
  accessTokenExpiresAt = Date.now() + (expiresInSeconds * 1000);
}

/**
 * Check if token needs proactive refresh
 */
function needsProactiveRefresh(): boolean {
  if (accessTokenExpiresAt === 0) return false;
  return Date.now() > accessTokenExpiresAt - PROACTIVE_REFRESH_BUFFER_MS;
}

const NO_REFRESH_AUTH_PATHS = [
  '/auth/login',
  '/auth/register',
  '/auth/refresh-token',
  '/auth/logout',
  '/auth/reset-password',
  '/auth/request-password-reset',
];

function shouldSkipAuthRefresh(endpoint: string): boolean {
  return NO_REFRESH_AUTH_PATHS.some(path => endpoint.includes(path));
}

/**
 * UI-only optimization hint cookie set by the backend alongside HttpOnly auth cookies.
 * Never trusted for authentication or authorization — only prevents unauthenticated
 * visitors from firing unnecessary `/api/auth/refresh-token` calls on 401.
 */
export function hasSessionHint(): boolean {
  if (typeof document === 'undefined') return false;
  return /(?:^|;\s*)has_session=1(?:;|$)/.test(document.cookie);
}

/**
 * Clear the non-HttpOnly `has_session` UI hint cookie client-side.
 */
export function clearSessionHint(): void {
  if (typeof document === 'undefined') return;
  document.cookie = 'has_session=; Max-Age=0; path=/';
}

async function responseIndicatesRefreshable(
  response: Response
): Promise<boolean> {
  try {
    const data = await response.clone().json();
    return Boolean(data && typeof data === 'object' && data.canRefresh === true);
  } catch {
    return false;
  }
}

/**
 * Refresh the access token using the refresh token stored in HttpOnly cookies
 * Returns true if refresh was successful, false otherwise
 */
async function refreshAccessToken(): Promise<boolean> {
  try {
    const response = await fetch(`${config.apiBaseUrl}/api/auth/refresh-token`, {
      method: 'POST',
      credentials: 'include', // Send refresh token cookie automatically
      headers: {
        'Content-Type': 'application/json',
      },
    });

    if (response.ok) {
      // New tokens are set in HttpOnly cookies automatically by the server
      // Update expiration time (15 minutes from now)
      setTokenExpiration(900);
      return true;
    }

    // Only clear the UI session hint on definitive session rejection;
    // preserve it across transient 429/5xx responses so valid sessions recover.
    if (response.status === 400 || response.status === 401) {
      clearSessionHint();
    }
    return false;
  } catch (error) {
    console.error('Token refresh failed:', error);
    return false;
  }
}

/**
 * Enhanced fetch wrapper with automatic token refresh on 401 errors
 * 
 * When a request fails with 401 (expired token):
 * 1. Attempts to refresh the access token using the refresh token
 * 2. Retries the original request with the new token
 * 3. Redirects to login if refresh fails (refresh token also expired)
 * 
 * Also performs proactive refresh before token expires during active usage
 */
export async function authFetch(
  endpoint: string,
  options: RequestInit = {}
): Promise<Response> {
  const url = endpoint.startsWith('http') 
    ? endpoint 
    : `${config.apiBaseUrl}${endpoint}`;

  const headers = new Headers(options.headers);
  
  // Set JSON content type by default if not already set and body is present
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  // Proactive token refresh: refresh before expiration during active usage
  // Skip if already refreshing or if this is an auth endpoint
  if (!refreshPromise && !shouldSkipAuthRefresh(endpoint) && needsProactiveRefresh()) {
    refreshPromise = refreshAccessToken();
    try {
      await refreshPromise;
    } finally {
      refreshPromise = null;
    }
  }

  // Make the initial request
  let response = await fetch(url, {
    ...options,
    headers,
    credentials: 'include', // Send HttpOnly cookies for auth
    cache: options.cache || 'default', // Allow cache control (e.g., 'no-store' to prevent 304)
  });

  // Handle 401 Unauthorized - Token might be expired
  if (response.status === 401) {
    // Never trigger refresh for auth endpoints (wrong password, login, register, etc.).
    if (shouldSkipAuthRefresh(endpoint)) {
      return response;
    }

    // Refresh when the UI hint indicates an active session OR when the backend
    // explicitly marks the 401 as refreshable (e.g. pre-deploy users without `has_session=1`).
    const canAttemptRefresh =
      hasSessionHint() || (await responseIndicatesRefreshable(response));
    if (!canAttemptRefresh) {
      return response;
    }

    // Deduplicate concurrent 401s: reuse and await the single in-flight refresh promise
    let pendingRefresh = refreshPromise;
    if (!pendingRefresh) {
      const started = refreshAccessToken();
      refreshPromise = started;
      pendingRefresh = started;
      started.finally(() => {
        if (refreshPromise === started) {
          refreshPromise = null;
        }
      });
    }

    const refreshSuccess = await pendingRefresh;

    if (refreshSuccess) {
      // Retry the original request with the refreshed HttpOnly cookie
      response = await fetch(url, {
        ...options,
        headers,
        credentials: 'include',
        cache: options.cache || 'default',
      });
    }
    // If refresh failed, return the original 401 response.
    // The caller (AuthContext, ProtectedRoute) decides what to do.
  }

  return response;
}

/**
 * Convenience method for GET requests
 */
export async function authGet(endpoint: string, extraOptions?: RequestInit): Promise<Response> {
  return authFetch(endpoint, { ...extraOptions, method: 'GET' });
}

/**
 * Convenience method for POST requests with JSON body
 * JJ: Now accepts optional RequestInit overrides (signal, etc.) for AI tool timeouts
 */
export async function authPost(endpoint: string, body: unknown, extraOptions?: RequestInit): Promise<Response> {
  return authFetch(endpoint, {
    method: 'POST',
    body: JSON.stringify(body),
    ...extraOptions,
  });
}

/**
 * Convenience method for PUT requests with JSON body
 */
export async function authPut(endpoint: string, body: unknown): Promise<Response> {
  return authFetch(endpoint, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
}

/**
 * Convenience method for DELETE requests
 */
export async function authDelete(endpoint: string): Promise<Response> {
  return authFetch(endpoint, { method: 'DELETE' });
}

/**
 * Convenience method for PATCH requests with JSON body
 */
export async function authPatch(endpoint: string, body: unknown): Promise<Response> {
  return authFetch(endpoint, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

/**
 * Public fetch wrapper for unauthenticated endpoints (e.g., password reset)
 * Similar to authPost but without token refresh logic
 */
export async function publicPost(endpoint: string, body: unknown): Promise<Response> {
  const url = endpoint.startsWith('http')
    ? endpoint
    : `${config.apiBaseUrl}${endpoint}`;

  return fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}
