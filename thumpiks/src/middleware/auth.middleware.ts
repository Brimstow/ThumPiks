import { Request, Response, NextFunction } from 'express';
import { logger } from '../utils/logger';
import { EnhancedJWTService } from '../services/jwt.enhanced.service';
import {
  AuthRequest,
  SecureUser,
  UserRole,
  Permission,
  FeatureKey,
} from '../types/auth';
import { getPrisma } from '../utils/prisma-factory';
import { getCurrentSubscription } from '../modules/subscription/subscription.service';
import { getPlanById } from '../modules/subscription/subscription.config';
import { isUserSessionActive } from '../modules/auth/user-session.service';
import {
  getTrustedClientIp,
  invalidApiKeyRateLimit,
  type LayeredRateLimitedRequest,
} from './security.middleware';
import {
  isSyntacticallyValidApiKey,
  looksLikeApiKey,
} from '../modules/api-keys/api-keys.crypto';
import type { ApiKeyScope } from '../modules/api-keys/api-keys.scopes';
import { getApiKeyService } from '../modules/api-keys/api-keys.service';

const prisma = getPrisma();

const DEFAULT_USER_PERMISSIONS: Permission[] = [
  'thumbnails:read',
  'thumbnails:write',
  'projects:read',
  'projects:write',
];

function buildSecureUser(
  user: { id: string; email: string; name: string | null },
  sessionId: string
): SecureUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name || undefined,
    role: 'user' as UserRole,
    permissions: [...DEFAULT_USER_PERMISSIONS],
    sessionId,
    lastActivity: new Date(),
  } as SecureUser;
}

function sendAuth401(
  req: Request,
  res: Response,
  body: { error: string; code: string }
): Response {
  if (typeof res.set === 'function') {
    res.set('Cache-Control', 'private, no-store');
    res.set('Vary', 'Cookie');
  }
  const refreshTokenCookie = (
    req as Request & { cookies?: Record<string, string> }
  ).cookies?.refreshToken;
  const canRefresh =
    typeof refreshTokenCookie === 'string' &&
    refreshTokenCookie.trim().length > 0;
  return res
    .status(401)
    .json(canRefresh ? { ...body, canRefresh: true } : body);
}

function setNoStoreVaryHeaders(res: Response): void {
  if (typeof res.set === 'function') {
    res.set('Cache-Control', 'private, no-store');
    res.set('Vary', 'Authorization, Cookie');
  }
}

function extractBearerToken(req: Request): string | undefined {
  const authHeader = req.headers['authorization'];
  if (typeof authHeader !== 'string') {
    return undefined;
  }
  const match = /^bearer\s+(.+)$/i.exec(authHeader.trim());
  return match?.[1]?.trim();
}

function hasApiKeyInQuery(req: Request): boolean {
  const query = req.query;
  if (!query || typeof query !== 'object') {
    return false;
  }
  for (const val of Object.values(query)) {
    if (typeof val === 'string' && looksLikeApiKey(val.trim())) {
      return true;
    }
    if (
      Array.isArray(val) &&
      val.some(item => typeof item === 'string' && looksLikeApiKey(item.trim()))
    ) {
      return true;
    }
  }
  return false;
}

function sendApiKey401(
  res: Response,
  body: { error: string; code: string }
): Response {
  setNoStoreVaryHeaders(res);
  return res.status(401).json(body);
}

// Enhanced authentication middleware with better security (STRICTLY session-only)
export const authenticateToken = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<Response | void> => {
  try {
    const bearerToken = extractBearerToken(req);

    // Fail-closed: personal API keys are NEVER allowed on session-only endpoints,
    // even if a valid browser cookie is also attached.
    if (looksLikeApiKey(bearerToken)) {
      const layeredReq = req as LayeredRateLimitedRequest;
      const rl = layeredReq.__layeredRateLimit;
      if (
        !layeredReq.__apiKeyPreChecked &&
        rl &&
        !(await rl.enforceAnonymousIp())
      ) {
        return;
      }
      setNoStoreVaryHeaders(res);
      return res.status(403).json({
        error: 'API keys are not permitted on this endpoint',
        code: 'API_KEY_NOT_ALLOWED',
      });
    }

    // Try to get token from cookie first (secure HttpOnly), then fallback to Authorization header
    let token = (req as Request & { cookies?: Record<string, string> }).cookies
      ?.token;

    // Fallback to Authorization header for backwards compatibility
    if (!token) {
      token = bearerToken;
    }

    if (!token) {
      logger.warn('Authentication attempt without token', {
        ip: getTrustedClientIp(req),
        userAgent: req.get('User-Agent'),
        url: req.url,
      });
      return sendAuth401(req, res, {
        error: 'Access token required',
        code: 'TOKEN_MISSING',
      });
    }

    // Verify token using enhanced JWT service
    const decoded = EnhancedJWTService.verifyAccessToken(token);

    if (!decoded) {
      logger.warn('Invalid token provided', {
        ip: getTrustedClientIp(req),
        userAgent: req.get('User-Agent'),
        url: req.url,
      });
      return sendAuth401(req, res, {
        error: 'Invalid or expired token',
        code: 'TOKEN_INVALID',
      });
    }

    // Verify user still exists and is active
    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: {
        id: true,
        email: true,
        name: true,
        isVerified: true,
        isActive: true,
      },
    });

    if (!user) {
      logger.warn('Token valid but user not found', {
        userId: decoded.userId,
        ip: getTrustedClientIp(req),
      });
      const rl = (req as LayeredRateLimitedRequest).__layeredRateLimit;
      if (rl && !(await rl.enforceAnonymousIp())) {
        return;
      }
      return res.status(401).json({
        error: 'User not found',
        code: 'USER_NOT_FOUND',
      });
    }

    if (user.isActive === false) {
      logger.warn('Token valid but user account is deactivated', {
        userId: user.id,
        ip: getTrustedClientIp(req),
      });
      const rl = (req as LayeredRateLimitedRequest).__layeredRateLimit;
      if (rl && !(await rl.enforceAnonymousIp())) {
        return;
      }
      return res.status(401).json({
        error: 'Account is deactivated',
        code: 'ACCOUNT_DEACTIVATED',
      });
    }

    // Reject missing, untracked, or revoked sessions (fail-closed)
    if (
      !decoded.sessionId ||
      !(await isUserSessionActive(prisma, decoded.sessionId))
    ) {
      logger.warn('Rejected inactive or untracked session token', {
        userId: user.id,
        sessionId: decoded.sessionId,
        ip: getTrustedClientIp(req),
      });
      const rl = (req as LayeredRateLimitedRequest).__layeredRateLimit;
      if (rl && !(await rl.enforceAnonymousIp())) {
        return;
      }
      return res.status(401).json({
        error: 'Session has been revoked',
        code: 'SESSION_REVOKED',
      });
    }

    // Check if user is verified (optional security measure)
    if (process.env.REQUIRE_EMAIL_VERIFICATION === 'true' && !user.isVerified) {
      return res.status(403).json({
        error: 'Email verification required',
        code: 'EMAIL_NOT_VERIFIED',
      });
    }

    // Attach user to request with session info
    const authReq = req as AuthRequest;
    authReq.user = buildSecureUser(user, decoded.sessionId);
    authReq.authKind = 'session';

    // Stage 2 layered API rate limiting: bill verified active users only
    // after session validation so revoked tokens cannot exhaust their quota.
    const rl = (req as LayeredRateLimitedRequest).__layeredRateLimit;
    if (rl && !(await rl.enforceVerifiedUser(user.id))) {
      return;
    }

    // Log successful authentication for security monitoring
    logger.info('User authenticated successfully', {
      userId: user.id,
      sessionId: decoded.sessionId,
      ip: getTrustedClientIp(req),
      url: req.url,
    });

    next();
  } catch (error: unknown) {
    logger.error(
      'Authentication middleware error',
      error instanceof Error ? error : new Error(String(error)),
      {
        ip: getTrustedClientIp(req),
        userAgent: req.get('User-Agent'),
        url: req.url,
      }
    );

    return res.status(403).json({
      error: 'Authentication failed',
      code: 'AUTH_ERROR',
    });
  }
};

/**
 * Optional authentication middleware.
 * If a valid token is present, attaches user to request.
 * If no token or invalid token, silently continues (req.user = undefined).
 * Useful for endpoints that work for both logged-in and anonymous users
 * but offer enhanced behaviour (e.g. higher rate limits) when authenticated.
 */
export const optionalAuth = async (
  req: Request,
  _res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    let token = (req as Request & { cookies?: Record<string, string> }).cookies
      ?.token;
    if (!token) {
      const authHeader = req.headers['authorization'];
      token = authHeader?.split(' ')[1];
    }
    if (!token) {
      next();
      return;
    }

    const decoded = EnhancedJWTService.verifyAccessToken(token);
    if (!decoded) {
      next();
      return;
    }

    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: {
        id: true,
        email: true,
        name: true,
        isVerified: true,
        isActive: true,
      },
    });

    const rl = (req as LayeredRateLimitedRequest).__layeredRateLimit;
    if (user && user.isActive !== false) {
      if (
        !decoded.sessionId ||
        !(await isUserSessionActive(prisma, decoded.sessionId))
      ) {
        if (rl && !(await rl.enforceAnonymousIp())) {
          return;
        }
        next();
        return;
      }

      (req as AuthRequest).user = buildSecureUser(user, decoded.sessionId);
      if (rl && !(await rl.enforceVerifiedUser(user.id))) {
        return;
      }
    } else if (rl && !(await rl.enforceAnonymousIp())) {
      return;
    }
  } catch {
    // Silently continue without auth
  }
  next();
};

// Refresh token middleware
export const authenticateRefreshToken = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
): Promise<Response | void> => {
  try {
    // Try to get refresh token from cookie first, then fallback to request body
    let refreshToken = (req as Request & { cookies?: Record<string, string> })
      .cookies?.refreshToken;

    // Fallback to request body for backwards compatibility
    if (!refreshToken) {
      refreshToken = req.body.refreshToken;
    }

    if (!refreshToken) {
      return res.status(401).json({
        error: 'Refresh token required',
        code: 'REFRESH_TOKEN_MISSING',
      });
    }

    const decoded = EnhancedJWTService.verifyRefreshToken(refreshToken);

    if (!decoded) {
      return res.status(401).json({
        error: 'Invalid refresh token',
        code: 'REFRESH_TOKEN_INVALID',
      });
    }

    // Verify user exists and is active
    const user = await prisma.user.findUnique({
      where: { id: decoded.userId },
      select: {
        id: true,
        email: true,
        name: true,
        isActive: true,
      },
    });

    if (!user) {
      return res.status(401).json({
        error: 'User not found',
        code: 'USER_NOT_FOUND',
      });
    }

    if (user.isActive === false) {
      return res.status(401).json({
        error: 'Account is deactivated',
        code: 'ACCOUNT_DEACTIVATED',
      });
    }

    if (
      !decoded.sessionId ||
      !(await isUserSessionActive(prisma, decoded.sessionId))
    ) {
      return res.status(401).json({
        error: 'Session has been revoked',
        code: 'SESSION_REVOKED',
      });
    }

    req.user = buildSecureUser(user, decoded.sessionId);

    next();
  } catch (error: unknown) {
    logger.error(
      'Refresh token middleware error',
      error instanceof Error ? error : new Error(String(error))
    );
    return res.status(403).json({
      error: 'Token refresh failed',
      code: 'REFRESH_ERROR',
    });
  }
};

// Subscription feature gating middleware
// Checks if the user's subscription plan includes the requested feature.
// Uses subscription.config.ts as the single source of truth for plan features.
export const requireFeature = (feature: FeatureKey) => {
  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<Response | void> => {
    const authReq = req as AuthRequest;

    if (!authReq.user) {
      return res.status(401).json({
        error: 'Authentication required',
        code: 'AUTH_REQUIRED',
      });
    }

    try {
      const subscription = await getCurrentSubscription(authReq.user.id);

      if (!subscription) {
        return res.status(403).json({
          error: 'Active subscription required',
          code: 'SUBSCRIPTION_REQUIRED',
        });
      }

      if (subscription.status !== 'active') {
        return res.status(403).json({
          error: 'Active subscription required',
          code: 'SUBSCRIPTION_INACTIVE',
          status: subscription.status,
        });
      }

      const plan = getPlanById(subscription.planType);

      if (!plan) {
        logger.warn('User has unknown plan type', {
          userId: authReq.user.id,
          planType: subscription.planType,
        });
        return res.status(403).json({
          error: 'Invalid subscription plan',
          code: 'INVALID_PLAN',
        });
      }

      const featureValue = plan.features[feature];

      // Feature is disabled (false or 0)
      if (!featureValue) {
        return res.status(403).json({
          error: 'This feature requires a higher subscription plan',
          code: 'FEATURE_NOT_AVAILABLE',
          feature,
          currentPlan: subscription.planType,
        });
      }

      // Attach subscription info for downstream use (e.g., limit checks in controllers)
      authReq.subscription = {
        id: subscription.id,
        planType: subscription.planType,
        creditsBalance: subscription.creditsBalance,
        status: subscription.status,
      };
      authReq.planFeatures = plan.features;

      next();
    } catch (error: unknown) {
      logger.error(
        'Feature gate middleware error',
        error instanceof Error ? error : new Error(String(error)),
        {
          userId: authReq.user?.id,
          feature,
        }
      );
      return res.status(500).json({
        error: 'Unable to verify subscription',
        code: 'SUBSCRIPTION_CHECK_ERROR',
      });
    }
  };
};

// Export alias for consistency with route imports
export const authenticate = authenticateToken;

function createApiKeyOrSessionMiddleware(requiredScope?: ApiKeyScope) {
  return async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<Response | void> => {
    if (hasApiKeyInQuery(req)) {
      return sendApiKey401(res, {
        error: 'API keys are not accepted in query parameters',
        code: 'API_KEY_INVALID',
      });
    }

    const bearerToken = extractBearerToken(req);
    if (!looksLikeApiKey(bearerToken)) {
      return authenticateToken(req, res, next);
    }

    const rawKey = bearerToken!;
    setNoStoreVaryHeaders(res);
    const layeredReq = req as LayeredRateLimitedRequest;
    const rl = layeredReq.__layeredRateLimit;

    if (!isSyntacticallyValidApiKey(rawKey)) {
      if (!layeredReq.__apiKeyPreChecked) {
        const allowed = await invalidApiKeyRateLimit(req, res);
        if (!allowed) return;
        if (rl && !(await rl.enforceAnonymousIp())) {
          return;
        }
      }
      return sendApiKey401(res, {
        error: 'Invalid or expired API key',
        code: 'API_KEY_INVALID',
      });
    }

    try {
      // Reuse Stage 1 verification result when present to avoid a duplicate DB lookup
      const verified = layeredReq.__apiKeyPreChecked
        ? (layeredReq.__verifiedApiKey ?? null)
        : await getApiKeyService().verifyApiKey(rawKey);
      if (!verified) {
        if (!layeredReq.__apiKeyPreChecked) {
          const allowed = await invalidApiKeyRateLimit(req, res);
          if (!allowed) return;
          if (rl && !(await rl.enforceAnonymousIp())) {
            return;
          }
        }
        return sendApiKey401(res, {
          error: 'Invalid or expired API key',
          code: 'API_KEY_INVALID',
        });
      }

      if (
        process.env.REQUIRE_EMAIL_VERIFICATION === 'true' &&
        !verified.user.isVerified
      ) {
        if (rl && !(await rl.enforceVerifiedUser(verified.user.id))) {
          return;
        }
        return res.status(403).json({
          error: 'Email verification required',
          code: 'EMAIL_NOT_VERIFIED',
        });
      }

      if (requiredScope && !verified.scopes.includes(requiredScope)) {
        if (rl && !(await rl.enforceVerifiedUser(verified.user.id))) {
          return;
        }
        return res.status(403).json({
          error: 'API key lacks required scope',
          code: 'INSUFFICIENT_SCOPE',
          requiredScope,
        });
      }

      const authReq = req as AuthRequest;
      authReq.user = buildSecureUser(verified.user, `apikey:${verified.id}`);
      authReq.authKind = 'api_key';
      authReq.apiKey = {
        id: verified.id,
        name: verified.name,
        keyPrefix: verified.keyPrefix,
        scopes: verified.scopes,
        expiresAt: verified.expiresAt,
      };

      if (rl && !(await rl.enforceVerifiedUser(verified.user.id))) {
        return;
      }

      next();
    } catch (error: unknown) {
      logger.error(
        'API key authentication middleware error',
        error instanceof Error ? error : new Error(String(error)),
        { ip: getTrustedClientIp(req), url: req.url }
      );
      return res.status(500).json({
        error: 'Authentication failed',
        code: 'AUTH_ERROR',
      });
    }
  };
}

/**
 * Opt-in middleware for Track D routes supporting both human JWT sessions
 * and scoped personal API keys (`Authorization: Bearer tpk_...`).
 */
export const authenticateWithScope = (scope: ApiKeyScope) =>
  createApiKeyOrSessionMiddleware(scope);

/**
 * Opt-in middleware accepting either a valid JWT session or any valid,
 * non-revoked, non-expired personal API key (e.g. `GET /api/account/api-keys/whoami`).
 */
export const authenticateAnyScopeOrSession = () =>
  createApiKeyOrSessionMiddleware(undefined);

/**
 * Extracts and type-narrows req.user, sending a 401 response if absent.
 * Returns the user or null (null means response already sent).
 *
 * Usage in controllers:
 *   const user = requireUser(req, res);
 *   if (!user) return;
 *   // user is now SecureUser (not undefined)
 */
export function requireUser(
  req: AuthRequest,
  res: Response
): SecureUser | null {
  if (req.user) return req.user;
  res.status(401).json({ error: 'Unauthorized' });
  return null;
}
