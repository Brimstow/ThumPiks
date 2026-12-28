import crypto from 'crypto';
import helmet from 'helmet';
import { Request, Response, NextFunction } from 'express';
import Redis from 'ioredis';
import { RateLimiterRedis, RateLimiterMemory } from 'rate-limiter-flexible';
import { logger } from '../utils/logger';
import { getFailFastRedisOptions } from '../config/redis.config';
import {
  PROD_RATE_LIMIT_DEFAULTS,
  RateLimitSettings,
  parseCorsOrigins,
  resolveSecurityFeatureFlags,
} from '../config/security.config';
import { isDevelopmentEnv } from '../utils/env';

export { parseCorsOrigins };
import { AuthRequest } from '../types/auth';
import { EnhancedJWTService } from '../services/jwt.enhanced.service';
import {
  extractApiKeyPrefix,
  hashApiKey,
  isSyntacticallyValidApiKey,
  looksLikeApiKey,
} from '../modules/api-keys/api-keys.crypto';
import { LRUCache } from 'lru-cache';
import { getApiKeyService } from '../modules/api-keys/api-keys.service';
import type { VerifiedApiKeyResult } from '../modules/api-keys/types';
import { redactApiKeys } from '../utils/logger';

const HSTS_MAX_AGE_SECONDS = 31_536_000; // 1 year
const RATE_LIMIT_REDIS_TIMEOUT_MS = 3000;
const RATE_LIMIT_REDIS_QUIT_TIMEOUT_MS = 2000;
const MAX_SANITIZE_DEPTH = 32;
const MAX_LOG_INSPECT_BYTES = 16_384;

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const WEBHOOK_EXEMPT_PREFIXES: readonly string[] = [
  '/api/polar',
  '/api/auth/webhooks',
  '/api/billing/webhook',
  '/api/subscription/webhook',
];

export const AUTH_DEDICATED_LIMITER_EXEMPT_PREFIXES: readonly string[] = [
  '/api/auth/login',
  '/api/auth/register',
  '/api/auth/logout',
  '/api/auth/verify-email',
  '/api/auth/resend-verification',
  '/api/auth/request-password-reset',
  '/api/auth/reset-password',
  '/api/auth/refresh-token',
  '/api/auth/suggest-usernames',
  '/api/auth/check-username',
  '/api/auth/google',
  '/api/auth/github',
];

export const GENERAL_RATE_LIMIT_EXEMPT_PREFIXES: readonly string[] = [
  ...WEBHOOK_EXEMPT_PREFIXES,
  '/api/stripe/webhook',
  ...AUTH_DEDICATED_LIMITER_EXEMPT_PREFIXES,
  '/api/health',
];

export const GENERAL_RATE_LIMIT_EXEMPT_EXACT_PATHS: readonly string[] = [
  '/api/telemetry/client-events',
  '/api/telemetry/summary',
];

const MAX_LAYERED_RATE_LIMIT_PER_MIN = 100_000;

export interface LayeredApiRateLimitConfig {
  windowSeconds: number;
  readPerMin: number;
  writePerMin: number;
  anonPerMin: number;
  ipCeilingPerMin: number;
}

export const DEFAULT_LAYERED_API_RATE_LIMITS: Readonly<LayeredApiRateLimitConfig> =
  Object.freeze({
    windowSeconds: 60,
    readPerMin: 300,
    writePerMin: 60,
    anonPerMin: 120,
    ipCeilingPerMin: 1000,
  });

function normalizePathForExemptCheck(fullPath: string): string {
  const pathOnly = (fullPath.split('?')[0] ?? '').toLowerCase();
  return pathOnly.replace(/\/+$/, '') || '/';
}

function isPathMatchingPrefix(fullPath: string, prefix: string): boolean {
  const normalizedPath = normalizePathForExemptCheck(fullPath);
  const normalizedPrefix = prefix.toLowerCase().replace(/\/+$/, '') || '/';
  return (
    normalizedPath === normalizedPrefix ||
    normalizedPath.startsWith(`${normalizedPrefix}/`)
  );
}

function isPathExemptFromGeneralRateLimit(fullPath: string): boolean {
  const normalizedPath = normalizePathForExemptCheck(fullPath);
  if (GENERAL_RATE_LIMIT_EXEMPT_EXACT_PATHS.includes(normalizedPath)) {
    return true;
  }
  return GENERAL_RATE_LIMIT_EXEMPT_PREFIXES.some(prefix =>
    isPathMatchingPrefix(normalizedPath, prefix)
  );
}

function parsePositiveIntOverride(
  raw: string | undefined,
  fallback: number,
  envVarName: string
): number {
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return fallback;

  const parsed = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (
    Number.isSafeInteger(parsed) &&
    parsed >= 1 &&
    parsed <= MAX_LAYERED_RATE_LIMIT_PER_MIN
  ) {
    return parsed;
  }

  logger.warn('Invalid layered rate limit override; falling back to default', {
    category: 'rate-limit',
    envVar: envVarName,
    rule: `integer in [1, ${MAX_LAYERED_RATE_LIMIT_PER_MIN}]`,
    fallback,
  });
  return fallback;
}

export function resolveLayeredApiRateLimitConfig(
  env: NodeJS.ProcessEnv = process.env
): LayeredApiRateLimitConfig {
  return {
    windowSeconds: DEFAULT_LAYERED_API_RATE_LIMITS.windowSeconds,
    readPerMin: parsePositiveIntOverride(
      env.API_RATE_LIMIT_READ_PER_MIN,
      DEFAULT_LAYERED_API_RATE_LIMITS.readPerMin,
      'API_RATE_LIMIT_READ_PER_MIN'
    ),
    writePerMin: parsePositiveIntOverride(
      env.API_RATE_LIMIT_WRITE_PER_MIN,
      DEFAULT_LAYERED_API_RATE_LIMITS.writePerMin,
      'API_RATE_LIMIT_WRITE_PER_MIN'
    ),
    anonPerMin: parsePositiveIntOverride(
      env.API_RATE_LIMIT_ANON_PER_MIN,
      DEFAULT_LAYERED_API_RATE_LIMITS.anonPerMin,
      'API_RATE_LIMIT_ANON_PER_MIN'
    ),
    ipCeilingPerMin: parsePositiveIntOverride(
      env.API_RATE_LIMIT_IP_CEILING_PER_MIN,
      DEFAULT_LAYERED_API_RATE_LIMITS.ipCeilingPerMin,
      'API_RATE_LIMIT_IP_CEILING_PER_MIN'
    ),
  };
}

function hasValidAccessTokenSignature(req: Request): boolean {
  const authHeader = req.headers['authorization'];
  const bearerToken =
    typeof authHeader === 'string' && /^bearer\s+/i.test(authHeader)
      ? authHeader.replace(/^bearer\s+/i, '').trim()
      : undefined;

  // Fail-closed: never defer Bearer tpk_... past Stage 1 anonCheck because
  // offline CRC32 checksums are unauthenticated and forgeable on public/404 routes.
  if (looksLikeApiKey(bearerToken)) {
    return false;
  }

  let token = (req as Request & { cookies?: Record<string, string> }).cookies
    ?.token;
  if (!token) {
    token = bearerToken;
  }
  if (!token) return false;

  try {
    const decoded = EnhancedJWTService.verifyAccessToken(token);
    return Boolean(decoded?.userId);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Static Helmet Middleware (JSON REST API behind Netlify Edge CSP)
// ---------------------------------------------------------------------------
// Instantiated ONCE at module load — never per request.
// Netlify's csp-nonce.ts edge function owns the browser HTML CSP for the SPA;
// API responses get a minimal lockdown CSP per OWASP REST Security Cheat Sheet.
// ---------------------------------------------------------------------------

export const securityHeaders = helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'none'"],
      frameAncestors: ["'none'"],
    },
  },
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
  hsts: {
    maxAge: HSTS_MAX_AGE_SECONDS,
    includeSubDomains: true,
    preload: false,
  },
});

// ---------------------------------------------------------------------------
// Redis Client for Rate Limiting (rate-limiter-flexible + insuranceLimiter)
// ---------------------------------------------------------------------------

let sharedRedisClient: Redis | null = null;

function getRateLimitRedis(): Redis | null {
  if (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID)
    return null;
  if (sharedRedisClient) return sharedRedisClient;

  try {
    sharedRedisClient = new Redis(
      getFailFastRedisOptions({
        maxRetriesPerRequest: 1,
        connectTimeout: RATE_LIMIT_REDIS_TIMEOUT_MS,
      })
    );

    sharedRedisClient.on('error', () => {
      // Redis error — rate-limiter-flexible auto-falls back to insuranceLimiter
    });

    return sharedRedisClient;
  } catch {
    return null;
  }
}

export { getRateLimitRedis };
export async function closeRateLimitRedis(): Promise<void> {
  if (!sharedRedisClient) {
    return;
  }

  const client = sharedRedisClient;
  sharedRedisClient = null;

  if (client.status === 'wait' || client.status === 'end') {
    client.disconnect();
    return;
  }

  try {
    await Promise.race([
      client.quit(),
      new Promise<never>((_resolve, reject) => {
        setTimeout(
          () => reject(new Error('Rate limit Redis quit timeout')),
          RATE_LIMIT_REDIS_QUIT_TIMEOUT_MS
        ).unref();
      }),
    ]);
  } catch {
    client.disconnect();
  }
}

// ---------------------------------------------------------------------------
// Rate Limiter Factory
// ---------------------------------------------------------------------------

interface LimiterConfig {
  points: number;
  duration: number; // seconds
  keyPrefix: string;
  message: string;
  keyGenerator: (req: Request) => string;
  skipSuccessfulRequests?: boolean;
  logLabel: string;
  failOpen?: boolean; // true = allow on error (default), false = block on error (auth/credit)
}

function createLimiterInstance(config: LimiterConfig) {
  const memoryFallback = new RateLimiterMemory({
    points: config.points,
    duration: config.duration,
    keyPrefix: config.keyPrefix,
  });

  const redis = getRateLimitRedis();
  return redis
    ? new RateLimiterRedis({
        storeClient: redis,
        points: config.points,
        duration: config.duration,
        keyPrefix: config.keyPrefix,
        ...(config.skipSuccessfulRequests
          ? {}
          : { inMemoryBlockOnConsumed: config.points + 1 }),
        insuranceLimiter: memoryFallback,
      })
    : memoryFallback;
}

function createLimiterChecker(
  config: LimiterConfig,
  sharedLimiter?: RateLimiterRedis | RateLimiterMemory
): (req: Request, res: Response) => Promise<boolean> {
  const limiter = sharedLimiter ?? createLimiterInstance(config);

  return async (req: Request, res: Response): Promise<boolean> => {
    const key = config.keyGenerator(req);
    try {
      const rlRes = await limiter.consume(key);
      res.set('X-RateLimit-Limit', String(config.points));
      res.set('X-RateLimit-Remaining', String(rlRes.remainingPoints));
      res.set('RateLimit-Limit', String(config.points));
      res.set('RateLimit-Remaining', String(rlRes.remainingPoints));
      res.set('RateLimit-Reset', String(Math.ceil(rlRes.msBeforeNext / 1000)));

      if (config.skipSuccessfulRequests) {
        res.on('finish', () => {
          if (res.statusCode < 400) {
            limiter.reward(key, 1).catch(() => {});
          }
        });
      }

      return true;
    } catch (rlRes: unknown) {
      if (rlRes instanceof Error) {
        if (config.failOpen !== false) {
          // Fail open — allow request through (default for general limiters)
          logger.warn(
            'Rate limiter unexpected error, allowing request through',
            {
              category: 'rate-limit',
              limiter: config.logLabel,
              error: rlRes.message,
            }
          );
          return true;
        }
        // Fail closed — block request (auth/credit limiters)
        logger.error(
          'Rate limiter unexpected error, blocking request (fail-closed)',
          rlRes,
          {
            category: 'rate-limit',
            limiter: config.logLabel,
          }
        );
        res.status(503).json({
          error: 'Service temporarily unavailable. Please try again shortly.',
        });
        return false;
      }

      const rateLimitRejection = rlRes as { msBeforeNext: number };
      const retryAfter = Math.ceil(rateLimitRejection.msBeforeNext / 1000);
      res.set('Retry-After', String(retryAfter));
      res.set('X-RateLimit-Limit', String(config.points));
      res.set('X-RateLimit-Remaining', '0');

      logger.warn(`${config.logLabel} rate limit exceeded`, {
        category: 'rate-limit',
        ip: ipKey(req),
        userAgent: req.get('User-Agent'),
        url: sanitizeUrlForLog(req.url),
        method: req.method,
        limiter: config.keyPrefix,
        ...((req as AuthRequest).user?.id && {
          userId: (req as AuthRequest).user!.id,
        }),
      });

      res.status(429).json({
        error: config.message,
        retryAfter: `${retryAfter} seconds`,
      });
      return false;
    }
  };
}

export function createLimiter(
  config: LimiterConfig
): (req: Request, res: Response, next: NextFunction) => void {
  const check = createLimiterChecker(config);
  return (req: Request, res: Response, next: NextFunction) => {
    void check(req, res).then(allowed => {
      if (allowed) {
        next();
      }
    });
  };
}

function getHeaderValue(
  value: string | string[] | undefined
): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0];
  }
  return undefined;
}

function timingSafeSecretEquals(provided: string, expected: string): boolean {
  const providedBuf = Buffer.from(provided, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

/**
 * Pure client IP resolver handling Netlify Edge -> Railway double-proxy safely.
 * Trusts `X-Client-IP` ONLY when `X-Proxy-Secret` matches `proxySecret` in constant time.
 * Otherwise falls back strictly to `req.ip` (established by Express's configured `trust proxy`),
 * never trusting caller-supplied `X-Real-IP`.
 */
export function resolveTrustedClientIp(
  req: Pick<Request, 'headers' | 'ip'>,
  proxySecret?: string
): string {
  const providedSecret = getHeaderValue(req.headers['x-proxy-secret']);
  if (
    proxySecret &&
    providedSecret &&
    timingSafeSecretEquals(providedSecret, proxySecret)
  ) {
    const clientIp = getHeaderValue(req.headers['x-client-ip']);
    const firstIp = clientIp?.split(',')[0]?.trim();
    if (firstIp) {
      return firstIp;
    }
  }

  return req.ip || 'unknown';
}

export function getTrustedClientIp(
  req: Pick<Request, 'headers' | 'ip'>
): string {
  return resolveTrustedClientIp(req, process.env.API_PROXY_SECRET);
}

const ipKey = (req: Request): string => getTrustedClientIp(req);
const userKey = (req: Request): string =>
  (req as AuthRequest).user?.id || ipKey(req);

// ---------------------------------------------------------------------------
// Rate Limiters — IP-based (Layer 1)
// ---------------------------------------------------------------------------

const MS_PER_SECOND = 1000;

function toPositivePoints(value: number, fallback: number): number {
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

function toPositiveDurationSeconds(
  windowMs: number,
  fallbackWindowMs: number
): number {
  const safeMs =
    Number.isFinite(windowMs) && windowMs > 0 ? windowMs : fallbackWindowMs;
  return Math.ceil(safeMs / MS_PER_SECOND);
}

/**
 * Construct the general IP rate limiter from a resolved security configuration.
 */
export function createGeneralRateLimit(
  config: Pick<RateLimitSettings, 'maxRequests' | 'windowMs'>
): (req: Request, res: Response, next: NextFunction) => void {
  return createLimiter({
    points: toPositivePoints(
      config.maxRequests,
      PROD_RATE_LIMIT_DEFAULTS.maxRequests
    ),
    duration: toPositiveDurationSeconds(
      config.windowMs,
      PROD_RATE_LIMIT_DEFAULTS.windowMs
    ),
    keyPrefix: 'rl:general:',
    message: 'Too many requests from this IP, please try again later.',
    keyGenerator: ipKey,
    logLabel: 'General',
  });
}

export interface LayeredRateLimitHooks {
  enforceVerifiedUser: (userId: string) => Promise<boolean>;
  enforceAnonymousIp: () => Promise<boolean>;
}

export type LayeredRateLimitedRequest = Request & {
  __layeredRateLimit?: LayeredRateLimitHooks;
  __rlUserId?: string;
  __apiKeyPreChecked?: boolean;
  __verifiedApiKey?: VerifiedApiKeyResult | null;
};

function extractBearerTokenForRateLimit(req: Request): string | undefined {
  const authHeader = req.headers['authorization'];
  if (typeof authHeader !== 'string') {
    return undefined;
  }
  const match = /^bearer\s+(.+)$/i.exec(authHeader.trim());
  return match?.[1]?.trim();
}

/**
 * Construct a two-stage layered general API rate limiter tailored for interactive SPAs:
 * - Stage 1 (pre-auth): Exempts OPTIONS preflights, health checks, signed webhooks,
 *   and the explicit allowlist of `/api/auth/*` routes that own dedicated `rl:auth:*`
 *   limiters. Applies a coarse per-IP ceiling (`rl:api:ip-ceiling:`) and immediately
 *   enforces `rl:api:anon:` when no signature-valid access token is present.
 * - Stage 2 (post-auth): When a signature-valid access token is present, defers
 *   per-user keying (`u:${userId}` in `rl:api:read:` / `rl:api:write:`) until
 *   `authenticateToken` / `optionalAuth` confirms the user and session are active.
 *   Revoked or inactive sessions are billed to `rl:api:anon:` by IP instead.
 */
export function createLayeredApiRateLimit(
  config: LayeredApiRateLimitConfig = DEFAULT_LAYERED_API_RATE_LIMITS
): (req: Request, res: Response, next: NextFunction) => void {
  const duration = toPositiveDurationSeconds(
    config.windowSeconds * MS_PER_SECOND,
    DEFAULT_LAYERED_API_RATE_LIMITS.windowSeconds * MS_PER_SECOND
  );
  const userOrIpKey = (req: Request): string => {
    const uid = (req as LayeredRateLimitedRequest).__rlUserId;
    return uid ? `u:${uid}` : ipKey(req);
  };

  const ipCeilingCheck = createLimiterChecker({
    points: toPositivePoints(
      config.ipCeilingPerMin,
      DEFAULT_LAYERED_API_RATE_LIMITS.ipCeilingPerMin
    ),
    duration,
    keyPrefix: 'rl:api:ip-ceiling:',
    message: 'Too many requests from this IP, please try again later.',
    keyGenerator: ipKey,
    logLabel: 'API IP ceiling',
    failOpen: true,
  });

  const authReadCheck = createLimiterChecker({
    points: toPositivePoints(
      config.readPerMin,
      DEFAULT_LAYERED_API_RATE_LIMITS.readPerMin
    ),
    duration,
    keyPrefix: 'rl:api:read:',
    message: 'Too many requests, please slow down and try again shortly.',
    keyGenerator: userOrIpKey,
    logLabel: 'API read',
    failOpen: true,
  });

  const authWriteCheck = createLimiterChecker({
    points: toPositivePoints(
      config.writePerMin,
      DEFAULT_LAYERED_API_RATE_LIMITS.writePerMin
    ),
    duration,
    keyPrefix: 'rl:api:write:',
    message: 'Too many write requests, please slow down and try again shortly.',
    keyGenerator: userOrIpKey,
    logLabel: 'API write',
    failOpen: true,
  });

  const anonCheck = createLimiterChecker({
    points: toPositivePoints(
      config.anonPerMin,
      DEFAULT_LAYERED_API_RATE_LIMITS.anonPerMin
    ),
    duration,
    keyPrefix: 'rl:api:anon:',
    message: 'Too many requests from this IP, please try again later.',
    keyGenerator: ipKey,
    logLabel: 'API anonymous',
    failOpen: true,
  });

  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method === 'OPTIONS') {
      next();
      return;
    }

    const fullPath = req.originalUrl || req.url || '';
    if (isPathExemptFromGeneralRateLimit(fullPath)) {
      next();
      return;
    }

    void ipCeilingCheck(req, res).then(async ipAllowed => {
      if (!ipAllowed) {
        return;
      }

      const layeredReq = req as LayeredRateLimitedRequest;
      const bearerToken = extractBearerTokenForRateLimit(req);

      // NAT-safe API key handling:
      // 1) Invalid syntax/CRC32 -> immediate anonCheck (0 DB calls).
      // 2) Valid syntax/CRC32 -> two-tier breaker (composite ip+prefix always
      //    checked; IP-only spray cap bypassed for recently-verified hashes so
      //    random-key floods behind a corporate NAT never block coworkers),
      //    always verify against Postgres (0ms revocation), memoize on req.
      // 3) Valid active key -> remember hash hint, reset prefix failures, and
      //    bill Stage 2 per-user quota (u:${userId}) immediately.
      // 4) Invalid/revoked/expired key -> clear hash hint, consume composite
      //    prefix failure limiter + (once per distinct prefix) IP spray limiter,
      //    then anonCheck.
      if (looksLikeApiKey(bearerToken)) {
        if (!isSyntacticallyValidApiKey(bearerToken!)) {
          if (await anonCheck(req, res)) {
            next();
          }
          return;
        }

        const keyPrefix = extractApiKeyPrefix(bearerToken!);
        const ip = ipKey(req);
        const tokenHash = hashApiKey(bearerToken!, process.env.API_KEY_PEPPER);

        if (
          await isInvalidApiKeyBlocked(req, res, {
            ip,
            prefix: keyPrefix,
            tokenHash,
          })
        ) {
          return;
        }

        let verified: VerifiedApiKeyResult | null = null;
        try {
          verified = await getApiKeyService().verifyApiKey(bearerToken!);
        } catch (err) {
          logger.warn('Stage 1 API key lookup failed; billing anonymous IP', {
            category: 'rate-limit',
            error: err instanceof Error ? err.message : String(err),
          });
          if (await anonCheck(req, res)) {
            next();
          }
          return;
        }

        layeredReq.__apiKeyPreChecked = true;
        layeredReq.__verifiedApiKey = verified;

        if (verified) {
          knownGoodApiKeyHashes.set(tokenHash, true);
          void clearInvalidApiKeyPrefixFailures(ip, keyPrefix);
          layeredReq.__rlUserId = verified.user.id;
          const isRead = req.method === 'GET' || req.method === 'HEAD';
          const allowed = isRead
            ? await authReadCheck(req, res)
            : await authWriteCheck(req, res);
          if (allowed) {
            next();
          }
          return;
        }

        knownGoodApiKeyHashes.delete(tokenHash);
        const failAllowed = await consumeInvalidApiKeyFailure(
          req,
          res,
          ip,
          keyPrefix
        );
        if (!failAllowed) {
          return;
        }
        if (await anonCheck(req, res)) {
          next();
        }
        return;
      }

      if (!hasValidAccessTokenSignature(req)) {
        if (await anonCheck(req, res)) {
          next();
        }
        return;
      }

      let stage2Done = false;
      layeredReq.__layeredRateLimit = {
        enforceVerifiedUser: async (userId: string): Promise<boolean> => {
          if (stage2Done) {
            return true;
          }
          stage2Done = true;
          layeredReq.__rlUserId = userId;
          const isRead = req.method === 'GET' || req.method === 'HEAD';
          return isRead ? authReadCheck(req, res) : authWriteCheck(req, res);
        },
        enforceAnonymousIp: async (): Promise<boolean> => {
          if (stage2Done) {
            return true;
          }
          stage2Done = true;
          return anonCheck(req, res);
        },
      };

      next();
    });
  };
}

/**
 * Construct an authentication IP rate limiter from a resolved security configuration.
 * Optional `options` allows isolating separate auth endpoints without altering defaults.
 */
export function createAuthRateLimit(
  config: Pick<RateLimitSettings, 'authMaxAttempts' | 'authWindowMs'>,
  options?: { keyPrefix?: string; logLabel?: string }
): (req: Request, res: Response, next: NextFunction) => void {
  return createLimiter({
    points: toPositivePoints(
      config.authMaxAttempts,
      PROD_RATE_LIMIT_DEFAULTS.authMaxAttempts
    ),
    duration: toPositiveDurationSeconds(
      config.authWindowMs,
      PROD_RATE_LIMIT_DEFAULTS.authWindowMs
    ),
    keyPrefix: options?.keyPrefix ?? 'rl:auth:',
    message: 'Too many authentication attempts, please try again later.',
    keyGenerator: ipKey,
    skipSuccessfulRequests: true,
    logLabel: options?.logLabel ?? 'Authentication',
    failOpen: false,
  });
}

export interface AuthRouteRateLimiters {
  login: (req: Request, res: Response, next: NextFunction) => void;
  register: (req: Request, res: Response, next: NextFunction) => void;
  verifyEmail: (req: Request, res: Response, next: NextFunction) => void;
  recovery: (req: Request, res: Response, next: NextFunction) => void;
  refresh: (req: Request, res: Response, next: NextFunction) => void;
  logout: (req: Request, res: Response, next: NextFunction) => void;
  oauth: (req: Request, res: Response, next: NextFunction) => void;
  usernameCheck: (req: Request, res: Response, next: NextFunction) => void;
}

/**
 * Create isolated per-route auth rate limiters so background session checks
 * (`/refresh-token`), logout, OAuth, username checks, and webhooks can never
 * burn the strict brute-force budget on `/login`.
 */
export function createAuthRouteRateLimiters(
  config: Pick<RateLimitSettings, 'authMaxAttempts' | 'authWindowMs'>
): AuthRouteRateLimiters {
  const basePoints = toPositivePoints(
    config.authMaxAttempts,
    PROD_RATE_LIMIT_DEFAULTS.authMaxAttempts
  );
  const baseDurationSeconds = toPositiveDurationSeconds(
    config.authWindowMs,
    PROD_RATE_LIMIT_DEFAULTS.authWindowMs
  );

  return {
    login: createAuthRateLimit(config, {
      keyPrefix: 'rl:auth:login:',
      logLabel: 'Auth login',
    }),
    register: createAuthRateLimit(config, {
      keyPrefix: 'rl:auth:register:',
      logLabel: 'Auth register',
    }),
    verifyEmail: createLimiter({
      points: Math.max(15, basePoints * 3),
      duration: baseDurationSeconds,
      keyPrefix: 'rl:auth:verify-email:',
      message: 'Too many email verification attempts, please try again later.',
      keyGenerator: ipKey,
      skipSuccessfulRequests: false,
      logLabel: 'Auth email verification',
      failOpen: false,
    }),
    recovery: createAuthRateLimit(config, {
      keyPrefix: 'rl:auth:recovery:',
      logLabel: 'Auth recovery',
    }),
    refresh: createLimiter({
      points: Math.max(60, basePoints * 12),
      duration: baseDurationSeconds,
      keyPrefix: 'rl:auth:refresh:',
      message: 'Too many token refresh attempts, please try again later.',
      keyGenerator: ipKey,
      skipSuccessfulRequests: false,
      logLabel: 'Auth refresh',
      failOpen: false,
    }),
    logout: createLimiter({
      points: Math.max(60, basePoints * 12),
      duration: baseDurationSeconds,
      keyPrefix: 'rl:auth:logout:',
      message: 'Too many logout requests, please try again later.',
      keyGenerator: ipKey,
      logLabel: 'Auth logout',
      failOpen: true,
    }),
    oauth: createLimiter({
      points: Math.max(30, basePoints * 6),
      duration: baseDurationSeconds,
      keyPrefix: 'rl:auth:oauth:',
      message: 'Too many OAuth attempts, please try again later.',
      keyGenerator: ipKey,
      logLabel: 'Auth OAuth',
      failOpen: true,
    }),
    usernameCheck: createLimiter({
      points: Math.max(30, basePoints * 6),
      duration: 60,
      keyPrefix: 'rl:auth:username:',
      message: 'Too many username lookup requests, please try again later.',
      keyGenerator: ipKey,
      logLabel: 'Auth username check',
      failOpen: true,
    }),
  };
}

// Standalone defaults keep strict production limits (including under NODE_ENV=test)
// without leaking import-time BYPASS_RATE_LIMIT or stray env overrides.
// server.ts constructs its mounted limiters from resolveRateLimitConfig().
export const generalRateLimit = createGeneralRateLimit(
  PROD_RATE_LIMIT_DEFAULTS
);

export const authRateLimit = createAuthRateLimit(PROD_RATE_LIMIT_DEFAULTS);

export const uploadRateLimit = createLimiter({
  points: 20,
  duration: 900,
  keyPrefix: 'rl:upload:',
  message: 'Too many file uploads, please try again later.',
  keyGenerator: ipKey,
  logLabel: 'Upload',
});

// ---------------------------------------------------------------------------
// Rate Limiters — Per-User (Layer 2: per-account abuse prevention)
// Applied AFTER authenticateToken in route files so req.user is available.
// ---------------------------------------------------------------------------

/**
 * @deprecated Superseded by global Stage 2 layered per-user limits
 * (`300/min` read, `60/min` write). Retained for backwards compatibility only.
 * General API: 200 req / 15 min per user
 */
export const userApiRateLimit = createLimiter({
  points: 200,
  duration: 900,
  keyPrefix: 'rl:user:api:',
  message: 'Too many requests, please try again later.',
  keyGenerator: userKey,
  logLabel: 'Per-user API',
});

/** AI generation: 30 req / 15 min per user (expensive operations) */
export const userAiRateLimit = createLimiter({
  points: 30,
  duration: 900,
  keyPrefix: 'rl:user:ai:',
  message: 'Too many AI generation requests, please try again later.',
  keyGenerator: userKey,
  logLabel: 'Per-user AI',
});

/** Conversational & light AI endpoints: 60 req / 15 min per user */
export const userAiChatRateLimit = createLimiter({
  points: 60,
  duration: 900,
  keyPrefix: 'rl:user:ai-chat:',
  message: 'Too many AI chat requests, please try again later.',
  keyGenerator: userKey,
  logLabel: 'Per-user AI chat',
});

/** File uploads: 50 req / 15 min per user */
export const userUploadRateLimit = createLimiter({
  points: 50,
  duration: 900,
  keyPrefix: 'rl:user:upload:',
  message: 'Too many file uploads, please try again later.',
  keyGenerator: userKey,
  logLabel: 'Per-user upload',
});

/**
 * Credit generation limiter — stricter than general AI to prevent credit abuse.
 * Covers all credit-deducting generation endpoints (generate, ai/generate, etc.)
 * Limit: 10 generations per minute per user.
 * Rationale: each call deducts at least 1 credit and invokes an expensive AI API.
 */
export const creditGenerationRateLimit = createLimiter({
  points: 10,
  duration: 60, // 1 minute window
  keyPrefix: 'rl:user:credit:gen:',
  message:
    'You are generating thumbnails too quickly. Please wait a moment before trying again.',
  keyGenerator: userKey,
  logLabel: 'Per-user credit generation',
  failOpen: false,
});

const INVALID_API_KEY_LIMITER_CONFIG: LimiterConfig = {
  points: 15,
  duration: 900, // 15 minutes
  keyPrefix: 'rl:auth:apikey-fail:',
  message: 'Too many invalid API key attempts, please try again later.',
  keyGenerator: ipKey,
  logLabel: 'Invalid API key',
  failOpen: false,
};

const INVALID_API_KEY_PREFIX_LIMITER_CONFIG: LimiterConfig = {
  points: 15,
  duration: 900, // 15 minutes
  keyPrefix: 'rl:auth:apikey-prefix-fail:',
  message: 'Too many invalid API key attempts, please try again later.',
  keyGenerator: ipKey,
  logLabel: 'Invalid API key prefix',
  failOpen: false,
};

function createPairedLimiter(config: LimiterConfig): {
  primary: RateLimiterRedis | RateLimiterMemory;
  memory: RateLimiterMemory;
} {
  const memory = new RateLimiterMemory({
    points: config.points,
    duration: config.duration,
    keyPrefix: config.keyPrefix,
  });
  const redis = getRateLimitRedis();
  const primary = redis
    ? new RateLimiterRedis({
        storeClient: redis,
        points: config.points,
        duration: config.duration,
        keyPrefix: config.keyPrefix,
        inMemoryBlockOnConsumed: config.points + 1,
        insuranceLimiter: memory,
      })
    : memory;
  return { primary, memory };
}

const invalidApiKeySprayPair = createPairedLimiter(
  INVALID_API_KEY_LIMITER_CONFIG
);
const invalidApiKeyPrefixPair = createPairedLimiter(
  INVALID_API_KEY_PREFIX_LIMITER_CONFIG
);

// L1 hint set ONLY for bypassing the IP-only spray breaker (never skips DB verification).
const knownGoodApiKeyHashes = new LRUCache<string, true>({
  max: 10_000,
  ttl: 10 * 60 * 1000,
});

// Tracks distinct failed (ip, prefix) pairs so one broken client hammering a
// single bad/revoked key consumes at most 1 point on the shared-NAT IP spray cap.
const seenFailedPrefixOnIp = new LRUCache<string, true>({
  max: 20_000,
  ttl: 15 * 60 * 1000,
});

function setInvalidApiKey429(
  res: Response,
  points: number,
  msBeforeNext: number
): void {
  const retryAfter = Math.max(1, Math.ceil(msBeforeNext / 1000));
  res.set('Retry-After', String(retryAfter));
  res.set('X-RateLimit-Limit', String(points));
  res.set('X-RateLimit-Remaining', '0');
  res.status(429).json({
    error: INVALID_API_KEY_LIMITER_CONFIG.message,
    retryAfter: `${retryAfter} seconds`,
  });
}

async function getWithMemoryFallback(
  pair: {
    primary: RateLimiterRedis | RateLimiterMemory;
    memory: RateLimiterMemory;
  },
  key: string,
  label: string
) {
  try {
    return await pair.primary.get(key);
  } catch (err) {
    logger.warn(
      `${label} Redis read failed; falling back to in-memory limiter`,
      {
        category: 'rate-limit',
        error: err instanceof Error ? err.message : String(err),
      }
    );
    return pair.memory.get(key);
  }
}

async function consumeWithMemoryFallback(
  pair: {
    primary: RateLimiterRedis | RateLimiterMemory;
    memory: RateLimiterMemory;
  },
  key: string,
  label: string
): Promise<{ blocked: boolean; msBeforeNext: number }> {
  try {
    await pair.primary.consume(key);
    return { blocked: false, msBeforeNext: 0 };
  } catch (rej: unknown) {
    if (rej instanceof Error) {
      logger.warn(
        `${label} Redis consume failed; falling back to in-memory limiter`,
        {
          category: 'rate-limit',
          error: rej.message,
        }
      );
      try {
        await pair.memory.consume(key);
        return { blocked: false, msBeforeNext: 0 };
      } catch (memRej: unknown) {
        if (memRej instanceof Error) {
          return { blocked: false, msBeforeNext: 0 };
        }
        const rl = memRej as { msBeforeNext?: number };
        return { blocked: true, msBeforeNext: rl.msBeforeNext ?? 1000 };
      }
    }
    const rl = rej as { msBeforeNext?: number };
    return { blocked: true, msBeforeNext: rl.msBeforeNext ?? 1000 };
  }
}

async function clearInvalidApiKeyPrefixFailures(
  ip: string,
  prefix: string
): Promise<void> {
  const compositeKey = `${ip}:${prefix}`;
  seenFailedPrefixOnIp.delete(compositeKey);
  await Promise.allSettled([
    invalidApiKeyPrefixPair.primary.delete(compositeKey),
    invalidApiKeyPrefixPair.memory.delete(compositeKey),
  ]);
}

async function isInvalidApiKeyBlocked(
  _req: Request,
  res: Response,
  ctx: { ip: string; prefix: string; tokenHash: string }
): Promise<boolean> {
  const compositeKey = `${ctx.ip}:${ctx.prefix}`;
  const prefixRes = await getWithMemoryFallback(
    invalidApiKeyPrefixPair,
    compositeKey,
    'Invalid API key prefix'
  );
  if (prefixRes && prefixRes.remainingPoints <= 0) {
    setInvalidApiKey429(
      res,
      INVALID_API_KEY_PREFIX_LIMITER_CONFIG.points,
      prefixRes.msBeforeNext
    );
    return true;
  }

  // Recently verified valid keys bypass the shared-NAT IP spray breaker while
  // still undergoing full Postgres verification on every request.
  if (knownGoodApiKeyHashes.has(ctx.tokenHash)) {
    return false;
  }

  const ipRes = await getWithMemoryFallback(
    invalidApiKeySprayPair,
    ctx.ip,
    'Invalid API key IP spray'
  );
  if (ipRes && ipRes.remainingPoints <= 0) {
    setInvalidApiKey429(
      res,
      INVALID_API_KEY_LIMITER_CONFIG.points,
      ipRes.msBeforeNext
    );
    return true;
  }

  return false;
}

async function consumeInvalidApiKeyFailure(
  _req: Request,
  res: Response,
  ip: string,
  prefix: string
): Promise<boolean> {
  const compositeKey = `${ip}:${prefix}`;
  const prefixOutcome = await consumeWithMemoryFallback(
    invalidApiKeyPrefixPair,
    compositeKey,
    'Invalid API key prefix'
  );
  if (prefixOutcome.blocked) {
    setInvalidApiKey429(
      res,
      INVALID_API_KEY_PREFIX_LIMITER_CONFIG.points,
      prefixOutcome.msBeforeNext
    );
    return false;
  }

  if (!seenFailedPrefixOnIp.has(compositeKey)) {
    seenFailedPrefixOnIp.set(compositeKey, true);
    const ipOutcome = await consumeWithMemoryFallback(
      invalidApiKeySprayPair,
      ip,
      'Invalid API key IP spray'
    );
    if (ipOutcome.blocked) {
      setInvalidApiKey429(
        res,
        INVALID_API_KEY_LIMITER_CONFIG.points,
        ipOutcome.msBeforeNext
      );
      return false;
    }
  }

  return true;
}

/**
 * Non-consuming pre-auth check against the invalid-API-key IP breaker.
 * Returns true (and writes 429) if the caller IP is currently blocked.
 */
export async function isInvalidApiKeyIpBlocked(
  req: Request,
  res: Response
): Promise<boolean> {
  const ip = ipKey(req);
  const rlRes = await getWithMemoryFallback(
    invalidApiKeySprayPair,
    ip,
    'Invalid API key IP spray'
  );
  if (rlRes && rlRes.remainingPoints <= 0) {
    setInvalidApiKey429(
      res,
      INVALID_API_KEY_LIMITER_CONFIG.points,
      rlRes.msBeforeNext
    );
    return true;
  }
  return false;
}

/**
 * Test helper: clear L1 invalid-key tracking caches between isolated test cases.
 */
export function resetApiKeyBreakerCachesForTest(): void {
  knownGoodApiKeyHashes.clear();
  seenFailedPrefixOnIp.clear();
}

/**
 * Fail-closed per-IP limiter consumed ONLY on invalid/revoked/expired `tpk_`
 * API key attempts to prevent random Bearer floods from hammering Postgres.
 */
export const invalidApiKeyRateLimit = createLimiterChecker(
  INVALID_API_KEY_LIMITER_CONFIG,
  invalidApiKeySprayPair.primary
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  if (Array.isArray(value) || value instanceof Date || Buffer.isBuffer(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Check whether a value contains null bytes or prototype-pollution keys.
 */
function needsStructuralSanitization(value: unknown, depth = 0): boolean {
  if (depth > MAX_SANITIZE_DEPTH || value === null || value === undefined) {
    return false;
  }
  if (typeof value === 'string') {
    return value.includes('\0');
  }
  if (Array.isArray(value)) {
    return value.some(item => needsStructuralSanitization(item, depth + 1));
  }
  if (!isPlainObject(value)) {
    return false;
  }
  return Object.getOwnPropertyNames(value).some(
    key =>
      DANGEROUS_KEYS.has(key) ||
      needsStructuralSanitization(value[key], depth + 1)
  );
}

/**
 * OWASP ASVS 5.0 non-corrupting structural input guard (Functional Core).
 * Strips null bytes and prototype-pollution keys (__proto__, constructor, prototype)
 * WITHOUT HTML-entity-encoding or trimming passwords, URLs, prompts, or JSON.
 */
export function stripDangerousInput(value: unknown, depth = 0): unknown {
  if (depth > MAX_SANITIZE_DEPTH || value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return value.includes('\0') ? value.replace(/\0/g, '') : value;
  }
  if (Array.isArray(value)) {
    return value.map(item => stripDangerousInput(item, depth + 1));
  }
  if (!isPlainObject(value)) {
    return value;
  }

  const clean: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) {
      continue;
    }
    clean[key] = stripDangerousInput(value[key], depth + 1);
  }
  return clean;
}

function isWebhookExemptPath(req: Request): boolean {
  const rawUrl = req.originalUrl || req.url || '';
  const pathname = rawUrl.split('?')[0] || '';
  return WEBHOOK_EXEMPT_PREFIXES.some(
    prefix => pathname === prefix || pathname.startsWith(`${prefix}/`)
  );
}

// Structural input guard middleware (runs AFTER express.json / express.urlencoded)
export const sanitizeInput = (
  req: Request,
  _res: Response,
  next: NextFunction
) => {
  if (isWebhookExemptPath(req)) {
    next();
    return;
  }

  if (
    req.body &&
    typeof req.body === 'object' &&
    needsStructuralSanitization(req.body)
  ) {
    req.body = stripDangerousInput(req.body) as typeof req.body;
  }

  // Express 5: req.query is a read-only getter — only override when dangerous content is present
  if (req.query && needsStructuralSanitization(req.query)) {
    const sanitizedQuery = stripDangerousInput(req.query);
    Object.defineProperty(req, 'query', {
      value: sanitizedQuery,
      writable: true,
      configurable: true,
      enumerable: true,
    });
  }

  next();
};

const INVALID_HOST_CHARS = /[\s/\\@?#,]/;

function canonicalizeHost(
  raw: string,
  options: { allowOriginUrl?: boolean; allowNonDefaultPort?: boolean } = {}
): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }

  const hasScheme = trimmed.includes('://');
  if (hasScheme && !options.allowOriginUrl) {
    return null;
  }
  if (!hasScheme && INVALID_HOST_CHARS.test(trimmed)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(hasScheme ? trimmed : `http://${trimmed}`);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) {
    return null;
  }
  if (!hasScheme && (parsed.pathname !== '/' || parsed.search || parsed.hash)) {
    return null;
  }

  // WHATWG URL preserves `[...]` brackets around IPv6 hostnames.
  const hostname = parsed.hostname.toLowerCase();
  if (!hostname) {
    return null;
  }

  if (!parsed.port || parsed.port === '80' || parsed.port === '443') {
    return hostname;
  }

  if (!options.allowNonDefaultPort) {
    return null;
  }

  return `${hostname}:${parsed.port}`;
}

function getHostnameOnly(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || INVALID_HOST_CHARS.test(trimmed)) {
    return '';
  }
  try {
    return new URL(`http://${trimmed}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function getAllowedRedirectHosts(): Set<string> {
  const hosts = new Set<string>();
  const addFromUrlOrHost = (value?: string) => {
    if (!value) return;
    const canonical = canonicalizeHost(value, {
      allowOriginUrl: true,
      allowNonDefaultPort: false,
    });
    if (canonical) {
      hosts.add(canonical);
    }
  };

  addFromUrlOrHost(process.env.API_PUBLIC_ORIGIN);
  addFromUrlOrHost(process.env.CLIENT_URL);
  addFromUrlOrHost(process.env.RAILWAY_PUBLIC_DOMAIN);

  for (const host of (process.env.ALLOWED_HOSTS || '').split(',')) {
    addFromUrlOrHost(host);
  }
  for (const origin of parseCorsOrigins(process.env.CORS_ORIGIN)) {
    addFromUrlOrHost(origin);
  }
  if (isDevelopmentEnv()) {
    hosts.add('localhost');
    hosts.add('127.0.0.1');
  }

  return hosts;
}

const HEALTHCHECK_PATHS = new Set(['/health', '/healthz']);

// HTTPS redirect middleware (for production)
export const httpsRedirect = (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  if (!resolveSecurityFeatureFlags().enableHttpsRedirect) {
    return next();
  }

  const rawUrl = typeof req.url === 'string' ? req.url : '';
  const pathname = req.path || rawUrl.split('?')[0] || '';
  const rawHost = req.header('host') || '';
  const exemptHostname = getHostnameOnly(rawHost);

  if (
    HEALTHCHECK_PATHS.has(pathname) ||
    exemptHostname === 'healthcheck.railway.app' ||
    exemptHostname.endsWith('.railway.internal')
  ) {
    return next();
  }

  const forwardedProto = (req.header('x-forwarded-proto') || '')
    .split(',')[0]
    ?.trim()
    .toLowerCase();
  if (req.secure || forwardedProto === 'https') {
    return next();
  }

  const canonicalHost = canonicalizeHost(rawHost, {
    allowOriginUrl: false,
    allowNonDefaultPort: false,
  });
  const allowedHosts = getAllowedRedirectHosts();
  if (!canonicalHost || !allowedHosts.has(canonicalHost)) {
    return res.status(400).json({ error: 'Invalid Host header' });
  }

  const hasControlChars = /[\x00-\x1f\x7f]/.test(rawUrl); // eslint-disable-line no-control-regex
  if (
    !rawUrl.startsWith('/') ||
    rawUrl.startsWith('//') ||
    rawUrl.startsWith('/\\') ||
    rawUrl.includes('\\') ||
    hasControlChars
  ) {
    return res.status(400).json({ error: 'Invalid redirect path' });
  }

  const targetOrigin = `https://${canonicalHost}`;
  let targetUrl: URL;
  try {
    targetUrl = new URL(rawUrl, targetOrigin);
  } catch {
    return res.status(400).json({ error: 'Invalid redirect path' });
  }

  if (targetUrl.origin !== targetOrigin) {
    return res.status(400).json({ error: 'Invalid redirect target' });
  }

  return res.redirect(targetUrl.toString());
};

const SENSITIVE_FIELD_KEYS = new Set([
  'password',
  'currentpassword',
  'newpassword',
  'token',
  'refreshtoken',
  'refresh_token',
  'accesstoken',
  'access_token',
  'resettoken',
  'verificationtoken',
  'secret',
  'clientsecret',
  'client_secret',
  'apikey',
  'api_key',
  'authorization',
  'jwt',
  'code',
]);

function sanitizeUrlForLog(rawUrl: string | undefined): string {
  if (!rawUrl) {
    return '';
  }
  const pathname = rawUrl.split('?')[0] || '';
  return pathname.replace(/(\/verify-email\/)[^/]+/i, '$1[REDACTED]');
}

function redactSensitiveValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_SANITIZE_DEPTH || value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return redactApiKeys(value);
  }
  if (Array.isArray(value)) {
    return value.map(item => redactSensitiveValue(item, depth + 1));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (SENSITIVE_FIELD_KEYS.has(key.toLowerCase())) {
      copy[key] = '[REDACTED]';
    } else {
      copy[key] = redactSensitiveValue(value[key], depth + 1);
    }
  }
  return copy;
}

function redactSensitiveFields(
  obj: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!obj) {
    return undefined;
  }
  return redactSensitiveValue(obj) as Record<string, unknown>;
}

// Security logging middleware (runs AFTER express.json / express.urlencoded)
export const securityLogger = (
  req: Request,
  _res: Response,
  next: NextFunction
) => {
  // Log security-relevant events
  const userAgent = req.get('User-Agent') || 'Unknown';
  const ip = ipKey(req);

  // Log suspicious patterns
  const suspiciousPatterns = [
    /\.\./g, // Directory traversal
    /<script/gi, // XSS attempts
    /union.*select/gi, // SQL injection
    /eval\s*\(/gi, // Code injection
    /document\.cookie/gi, // Cookie theft attempts
  ];

  // Cap inspected payload bytes (handles chunked/malformed Content-Length too)
  const rawBodyLength = (req as { rawBody?: Buffer }).rawBody?.length;
  const parsedLength = parseInt(req.headers['content-length'] || '0', 10);
  const effectiveLength =
    typeof rawBodyLength === 'number'
      ? rawBodyLength
      : Number.isFinite(parsedLength)
        ? parsedLength
        : Number.POSITIVE_INFINITY;
  const bodyToInspect =
    effectiveLength > MAX_LOG_INSPECT_BYTES ? undefined : req.body;
  const serialized = JSON.stringify({
    body: bodyToInspect,
    query: req.query,
    params: req.params,
  });
  const requestString =
    serialized.length > MAX_LOG_INSPECT_BYTES
      ? serialized.slice(0, MAX_LOG_INSPECT_BYTES)
      : serialized;

  const isSuspicious = suspiciousPatterns.some(pattern =>
    pattern.test(requestString)
  );

  if (isSuspicious) {
    const safeHeaders = {
      'content-type': req.headers['content-type'],
      'user-agent': req.headers['user-agent'],
      origin: req.headers.origin,
      referer: req.headers.referer,
    };

    logger.warn('Suspicious request detected', {
      ip,
      userAgent,
      url: sanitizeUrlForLog(req.url),
      method: req.method,
      body: redactSensitiveFields(
        bodyToInspect && typeof bodyToInspect === 'object'
          ? (bodyToInspect as Record<string, unknown>)
          : undefined
      ),
      query: redactSensitiveFields(
        req.query && typeof req.query === 'object'
          ? (req.query as Record<string, unknown>)
          : undefined
      ),
      headers: safeHeaders,
    });
  }

  // Log authentication attempts
  if (
    req.url.includes('/auth/') ||
    req.url.includes('/login') ||
    req.url.includes('/register')
  ) {
    logger.info('Authentication attempt', {
      ip,
      userAgent,
      url: sanitizeUrlForLog(req.url),
      method: req.method,
    });
  }

  next();
};

// Request size limiting middleware
export const requestSizeLimit = (
  req: Request,
  res: Response,
  next: NextFunction
) => {
  const maxSize = parseInt(process.env.MAX_FILE_SIZE || '10485760'); // 10MB default

  if (req.headers['content-length']) {
    const contentLength = parseInt(req.headers['content-length']);
    if (contentLength > maxSize) {
      logger.warn('Request size exceeded', {
        ip: ipKey(req),
        contentLength,
        maxSize,
        url: sanitizeUrlForLog(req.url),
      });
      return res.status(413).json({
        error: 'Request entity too large',
        maxSize: `${maxSize} bytes`,
      });
    }
  }

  return next();
};

// API versioning and deprecation headers
export const apiVersioning = (
  _req: Request,
  res: Response,
  next: NextFunction
) => {
  res.set('X-API-Version', '1.0.0');
  next();
};
