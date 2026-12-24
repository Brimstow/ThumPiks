import { Response } from 'express';
import { isProductionLike } from '../../utils/env';

export const SESSION_HINT_COOKIE_NAME = 'has_session';
export const ACCESS_TOKEN_MAX_AGE_MS = 15 * 60 * 1000; // 15 minutes
export const REFRESH_TOKEN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export interface AuthTokenCookies {
  accessToken: string;
  refreshToken?: string | null;
}

function getBaseCookieOptions() {
  const isProduction = isProductionLike();
  return {
    secure: isProduction,
    sameSite: isProduction ? ('lax' as const) : ('strict' as const),
  };
}

/**
 * Set HttpOnly access/refresh token cookies plus a non-HttpOnly UI-only
 * `has_session=1` hint cookie so unauthenticated SPA visitors skip boot-time
 * `/api/auth/refresh-token` probes.
 *
 * Security note: `has_session` is strictly a client-side optimization hint and
 * MUST NEVER be trusted for authentication or authorization.
 */
export function setAuthCookies(res: Response, tokens: AuthTokenCookies): void {
  const baseOptions = getBaseCookieOptions();
  const httpOnlyOptions = {
    ...baseOptions,
    httpOnly: true,
  };

  res.cookie('token', tokens.accessToken, {
    ...httpOnlyOptions,
    maxAge: ACCESS_TOKEN_MAX_AGE_MS,
  });

  if (tokens.refreshToken) {
    res.cookie('refreshToken', tokens.refreshToken, {
      ...httpOnlyOptions,
      maxAge: REFRESH_TOKEN_MAX_AGE_MS,
    });
  }

  res.cookie(SESSION_HINT_COOKIE_NAME, '1', {
    ...baseOptions,
    httpOnly: false,
    path: '/',
    maxAge: REFRESH_TOKEN_MAX_AGE_MS,
  });
}

/**
 * Clear HttpOnly access/refresh token cookies and the non-HttpOnly
 * `has_session` UI hint cookie using matching options.
 */
export function clearAuthCookies(res: Response): void {
  const baseOptions = getBaseCookieOptions();
  const httpOnlyOptions = {
    ...baseOptions,
    httpOnly: true,
  };

  res.clearCookie('token', httpOnlyOptions);
  res.clearCookie('refreshToken', httpOnlyOptions);
  res.clearCookie(SESSION_HINT_COOKIE_NAME, {
    ...baseOptions,
    httpOnly: false,
    path: '/',
  });
}
