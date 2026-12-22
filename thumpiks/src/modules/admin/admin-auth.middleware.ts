import { Request, Response, NextFunction } from 'express';
import { RateLimiterRedis, RateLimiterMemory } from 'rate-limiter-flexible';
import {
  adminAuthService,
  AdminUser,
  ADMIN_PERMISSIONS,
} from './admin-auth.service';
import {
  getTrustedClientIp,
  getRateLimitRedis,
} from '../../middleware/security.middleware';
import { logger } from '../../utils/logger';

// Extend Express Request interface to include admin user
declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      adminUser?: AdminUser;
    }
  }
}

/**
 * Middleware to authenticate admin users
 */
export const authenticateAdmin = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    // Read HttpOnly cookie first, fall back to Bearer header for CLI/API tooling
    let token = (req as Request & { cookies?: Record<string, string> }).cookies
      ?.admin_token;

    if (!token) {
      const authHeader = req.headers.authorization;
      if (authHeader?.startsWith('Bearer ')) {
        token = authHeader.substring(7);
      }
    }

    if (!token) {
      res.status(401).json({
        error: 'Admin authentication required',
        code: 'ADMIN_AUTH_REQUIRED',
      });
      return;
    }

    const adminUser = await adminAuthService.verifyAdminToken(token);

    if (!adminUser) {
      res.status(401).json({
        error: 'Invalid or expired admin token',
        code: 'ADMIN_TOKEN_INVALID',
      });
      return;
    }

    // Add admin user to request object
    req.adminUser = adminUser;

    // Log admin API access
    await adminAuthService.logAdminAction(
      adminUser.id,
      'ADMIN_API_ACCESS',
      'api',
      null,
      {
        endpoint: req.originalUrl,
        method: req.method,
        ipAddress: getTrustedClientIp(req),
        userAgent: req.get('User-Agent'),
      }
    );

    next();
  } catch (error) {
    logger.error(
      'Admin authentication error',
      error instanceof Error ? error : undefined
    );
    res.status(500).json({
      error: 'Authentication error',
      code: 'ADMIN_AUTH_ERROR',
    });
  }
};

/**
 * Middleware to check if admin has specific permission
 */
export const requirePermission = (permission: string) => {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.adminUser) {
      res.status(401).json({
        error: 'Admin authentication required',
        code: 'ADMIN_AUTH_REQUIRED',
      });
      return;
    }

    if (!adminAuthService.hasPermission(req.adminUser, permission)) {
      // Log permission denial
      adminAuthService.logAdminAction(
        req.adminUser.id,
        'ADMIN_PERMISSION_DENIED',
        'permission',
        null,
        {
          requiredPermission: permission,
          userPermissions: req.adminUser.permissions,
          endpoint: req.originalUrl,
          method: req.method,
        },
        'warning'
      );

      res.status(403).json({
        error: 'Insufficient permissions',
        code: 'ADMIN_PERMISSION_DENIED',
        required: permission,
      });
      return;
    }

    next();
  };
};

/**
 * Middleware to check if admin has any of the specified roles
 */
export const requireRole = (roles: string[]) => {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.adminUser) {
      res.status(401).json({
        error: 'Admin authentication required',
        code: 'ADMIN_AUTH_REQUIRED',
      });
      return;
    }

    const hasRole = req.adminUser.roles.some(role => roles.includes(role));

    if (!hasRole) {
      // Log role check failure
      adminAuthService.logAdminAction(
        req.adminUser.id,
        'ADMIN_ROLE_DENIED',
        'role',
        null,
        {
          requiredRoles: roles,
          userRoles: req.adminUser.roles,
          endpoint: req.originalUrl,
          method: req.method,
        },
        'warning'
      );

      res.status(403).json({
        error: 'Insufficient role privileges',
        code: 'ADMIN_ROLE_DENIED',
        required: roles,
      });
      return;
    }

    next();
  };
};

/**
 * Middleware for super admin only operations
 */
export const requireSuperAdmin = requireRole(['super_admin']);

/**
 * Middleware for admin or super admin operations
 */
export const requireAdmin = requireRole(['admin', 'super_admin']);

/**
 * Common permission middleware shortcuts
 */
export const requireUserManagement = requirePermission(
  ADMIN_PERMISSIONS.USERS_VIEW
);
export const requireUserModification = requirePermission(
  ADMIN_PERMISSIONS.USERS_UPDATE
);
export const requireContentModeration = requirePermission(
  ADMIN_PERMISSIONS.CONTENT_MODERATE
);
export const requireSystemAccess = requirePermission(
  ADMIN_PERMISSIONS.SYSTEM_CONFIG
);
export const requireAnalytics = requirePermission(
  ADMIN_PERMISSIONS.ANALYTICS_VIEW
);

/**
 * Rate limiting for admin endpoints
 */
export const adminRateLimit = (
  maxRequests: number = 100,
  windowMs: number = 15 * 60 * 1000
) => {
  const durationSeconds = Math.max(1, Math.ceil(windowMs / 1000));
  const memoryFallback = new RateLimiterMemory({
    points: maxRequests,
    duration: durationSeconds,
    keyPrefix: 'rl:admin:action:',
  });
  const redis = getRateLimitRedis();
  const limiter = redis
    ? new RateLimiterRedis({
        storeClient: redis,
        points: maxRequests,
        duration: durationSeconds,
        keyPrefix: 'rl:admin:action:',
        insuranceLimiter: memoryFallback,
      })
    : memoryFallback;

  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.adminUser) {
      next();
      return;
    }

    // Strip query strings so callers cannot bypass via ?x=1 cache-busting
    const rawPath =
      `${req.baseUrl || ''}${req.path || ''}` ||
      (req.originalUrl || '').split('?')[0] ||
      '/';
    const routePath = rawPath.split('?')[0] || '/';
    const key = `admin:${req.adminUser.id}:${routePath}`;

    limiter
      .consume(key)
      .then(() => {
        next();
      })
      .catch(rlRes => {
        if (rlRes instanceof Error) {
          logger.error(
            'Admin rate limiter error, blocking request (fail-closed)',
            rlRes,
            { endpoint: routePath }
          );
          res.status(503).json({
            error: 'Service temporarily unavailable',
            code: 'ADMIN_RATE_LIMIT_ERROR',
          });
          return;
        }

        const retryAfter = Math.ceil(rlRes.msBeforeNext / 1000);
        adminAuthService.logAdminAction(
          req.adminUser!.id,
          'ADMIN_RATE_LIMIT_EXCEEDED',
          'security',
          null,
          {
            endpoint: routePath,
            maxRequests,
            windowMs,
            ipAddress: getTrustedClientIp(req),
          },
          'warning'
        );

        res.status(429).json({
          error: 'Rate limit exceeded',
          code: 'ADMIN_RATE_LIMIT_EXCEEDED',
          retryAfter,
        });
      });
  };
};
