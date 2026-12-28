/**
 * Unit/middleware tests for layered general API rate limiting
 * (`createLayeredApiRateLimit`, `resolveLayeredApiRateLimitConfig`,
 * `GENERAL_RATE_LIMIT_EXEMPT_PREFIXES`).
 */

// ---------------------------------------------------------------------------
// Mocks – must be declared before imports (Jest hoisting)
// ---------------------------------------------------------------------------

const mockUserFindUnique = jest.fn();
const mockIsUserSessionActive = jest.fn();

jest.mock('../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../../services/jwt.enhanced.service', () => ({
  EnhancedJWTService: {
    verifyAccessToken: jest.fn(),
  },
}));

jest.mock('../../utils/prisma-factory', () => ({
  getPrisma: () => ({
    user: {
      findUnique: (...args: unknown[]) => mockUserFindUnique(...args),
    },
  }),
}));

jest.mock('../../modules/auth/user-session.service', () => ({
  isUserSessionActive: (...args: unknown[]) => mockIsUserSessionActive(...args),
}));

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import {
  AUTH_DEDICATED_LIMITER_EXEMPT_PREFIXES,
  DEFAULT_LAYERED_API_RATE_LIMITS,
  GENERAL_RATE_LIMIT_EXEMPT_PREFIXES,
  GENERAL_RATE_LIMIT_EXEMPT_EXACT_PATHS,
  LayeredApiRateLimitConfig,
  createLayeredApiRateLimit,
  resolveLayeredApiRateLimitConfig,
} from '../security.middleware';
import { authenticateToken, optionalAuth } from '../auth.middleware';
import { AuthRequest } from '../../types/auth';
import { EnhancedJWTService } from '../../services/jwt.enhanced.service';
import { logger } from '../../utils/logger';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const mockVerifyAccessToken =
  EnhancedJWTService.verifyAccessToken as jest.MockedFunction<
    typeof EnhancedJWTService.verifyAccessToken
  >;
const mockLoggerWarn = logger.warn as jest.MockedFunction<typeof logger.warn>;

const TOKEN_SESSION_MAP: Readonly<
  Record<string, { userId: string; sessionId: string }>
> = {
  'tok-u1': { userId: 'user-1', sessionId: 'sess-1' },
  'tok-u1-sess2': { userId: 'user-1', sessionId: 'sess-2' },
  'tok-u1-revoked': { userId: 'user-1', sessionId: 'sess-revoked' },
  'tok-u2': { userId: 'user-2', sessionId: 'sess-u2' },
  'tok-a': { userId: 'user-a', sessionId: 'sess-a' },
  'tok-b': { userId: 'user-b', sessionId: 'sess-b' },
  'tok-c': { userId: 'user-c', sessionId: 'sess-c' },
  'tok-d': { userId: 'user-d', sessionId: 'sess-d' },
};

const REVOKED_SESSION_IDS = new Set(['sess-revoked']);

function makeConfig(
  overrides: Partial<LayeredApiRateLimitConfig> = {}
): LayeredApiRateLimitConfig {
  return {
    ...DEFAULT_LAYERED_API_RATE_LIMITS,
    ...overrides,
  };
}

function createTestApp(config: LayeredApiRateLimitConfig) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(cookieParser());
  app.use('/api/', createLayeredApiRateLimit(config));
  app.get('/api/thumbnails', authenticateToken, (_req, res) => {
    res.status(200).json({ ok: true });
  });
  app.post('/api/thumbnails', authenticateToken, (_req, res) => {
    res.status(200).json({ ok: true });
  });
  app.put('/api/auth/display-preference', authenticateToken, (_req, res) => {
    res.status(200).json({ ok: true });
  });
  app.get('/api/optional', optionalAuth, (req, res) => {
    res.status(200).json({
      ok: true,
      userId: (req as AuthRequest).user?.id ?? null,
    });
  });
  app.use('/api', (_req, res) => {
    res.status(200).json({ ok: true });
  });
  return app;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Layered API Rate Limiting', () => {
  beforeEach(() => {
    mockLoggerWarn.mockClear();
    mockVerifyAccessToken.mockReset();
    mockVerifyAccessToken.mockImplementation(token => {
      const entry = TOKEN_SESSION_MAP[token];
      if (!entry) {
        return null;
      }
      return {
        userId: entry.userId,
        email: `${entry.userId}@example.com`,
        sessionId: entry.sessionId,
      };
    });

    mockUserFindUnique.mockReset();
    mockUserFindUnique.mockImplementation(
      async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        email: `${where.id}@example.com`,
        name: `User ${where.id}`,
        isVerified: true,
        isActive: true,
      })
    );

    mockIsUserSessionActive.mockReset();
    mockIsUserSessionActive.mockImplementation(
      async (_prisma: unknown, sessionId?: string | null) => {
        if (!sessionId) {
          return false;
        }
        return !REVOKED_SESSION_IDS.has(sessionId);
      }
    );
  });

  describe('Exemptions', () => {
    it('exports the expected explicit exempt path prefixes and excludes blanket /api/auth', () => {
      const expectedAuthAllowlist = [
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

      expect(AUTH_DEDICATED_LIMITER_EXEMPT_PREFIXES).toEqual(
        expect.arrayContaining(expectedAuthAllowlist)
      );
      expect(GENERAL_RATE_LIMIT_EXEMPT_PREFIXES).toEqual(
        expect.arrayContaining([
          '/api/polar',
          '/api/auth/webhooks',
          '/api/billing/webhook',
          '/api/subscription/webhook',
          '/api/stripe/webhook',
          ...expectedAuthAllowlist,
          '/api/health',
        ])
      );
      expect(GENERAL_RATE_LIMIT_EXEMPT_PREFIXES).not.toContain(
        '/api/telemetry'
      );
      expect(GENERAL_RATE_LIMIT_EXEMPT_EXACT_PATHS).toEqual([
        '/api/telemetry/client-events',
        '/api/telemetry/summary',
      ]);
      expect(GENERAL_RATE_LIMIT_EXEMPT_PREFIXES).not.toContain('/api/auth');
      expect(GENERAL_RATE_LIMIT_EXEMPT_PREFIXES).not.toContain(
        '/api/auth/display-preference'
      );
    });

    it('never rate-limits OPTIONS preflight requests even with limit 1', async () => {
      const app = createTestApp(
        makeConfig({ anonPerMin: 1, ipCeilingPerMin: 1 })
      );
      const ip = '203.0.113.10';

      for (let i = 0; i < 5; i += 1) {
        const res = await request(app)
          .options('/api/thumbnails')
          .set('X-Forwarded-For', ip);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ ok: true });
      }
    });

    it.each([
      ['POST', '/api/polar/webhook', '203.0.113.11'],
      ['POST', '/api/auth/webhooks/resend', '203.0.113.12'],
      ['POST', '/api/billing/webhook', '203.0.113.13'],
      ['POST', '/api/subscription/webhook', '203.0.113.14'],
      ['POST', '/api/stripe/webhook', '203.0.113.15'],
      ['POST', '/api/auth/login', '203.0.113.16'],
      ['POST', '/api/auth/register', '203.0.113.17'],
      ['POST', '/api/auth/logout', '203.0.113.18'],
      ['GET', '/api/auth/verify-email/sample-token', '203.0.113.19'],
      ['POST', '/api/auth/resend-verification', '203.0.113.20'],
      ['POST', '/api/auth/request-password-reset', '203.0.113.21'],
      ['POST', '/api/auth/reset-password', '203.0.113.22'],
      ['POST', '/api/auth/refresh-token', '203.0.113.23'],
      ['POST', '/api/auth/suggest-usernames', '203.0.113.24'],
      ['GET', '/api/auth/check-username/sample', '203.0.113.25'],
      ['GET', '/api/auth/google', '203.0.113.26'],
      ['GET', '/api/auth/github', '203.0.113.27'],
      ['GET', '/api/health', '203.0.113.28'],
    ] as const)(
      'bypasses rate limiting for exempt route %s %s',
      async (method, path, ip) => {
        const app = createTestApp(
          makeConfig({ anonPerMin: 1, ipCeilingPerMin: 1 })
        );

        for (let i = 0; i < 5; i += 1) {
          const req =
            method === 'GET' ? request(app).get(path) : request(app).post(path);
          const res = await req.set('X-Forwarded-For', ip);
          expect(res.status).toBe(200);
          expect(res.status).not.toBe(429);
        }
      }
    );

    it.each([
      ['/api/polar-other', '203.0.113.30'],
      ['/api/author', '203.0.113.31'],
    ] as const)(
      'does NOT exempt lookalike path %s and returns 429 after anonPerMin',
      async (path, ip) => {
        const app = createTestApp(
          makeConfig({ anonPerMin: 2, ipCeilingPerMin: 10 })
        );

        const r1 = await request(app).get(path).set('X-Forwarded-For', ip);
        const r2 = await request(app).get(path).set('X-Forwarded-For', ip);
        const r3 = await request(app).get(path).set('X-Forwarded-For', ip);

        expect(r1.status).toBe(200);
        expect(r2.status).toBe(200);
        expect(r3.status).toBe(429);
        expect(r3.headers['retry-after']).toBeDefined();
      }
    );

    it('does NOT exempt authenticated PUT /api/auth/display-preference and enforces writePerMin', async () => {
      const app = createTestApp(
        makeConfig({
          readPerMin: 10,
          writePerMin: 2,
          anonPerMin: 10,
          ipCeilingPerMin: 20,
        })
      );
      const ip = '203.0.113.32';

      const r1 = await request(app)
        .put('/api/auth/display-preference')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1');
      const r2 = await request(app)
        .put('/api/auth/display-preference')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1');
      const r3 = await request(app)
        .put('/api/auth/display-preference')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1');

      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(429);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        'API write rate limit exceeded',
        expect.objectContaining({ limiter: 'rl:api:write:' })
      );
    });
  });

  describe('Per-user isolation (shared NAT)', () => {
    it('isolates verified users behind the exact same IP', async () => {
      const app = createTestApp(
        makeConfig({ readPerMin: 2, ipCeilingPerMin: 10 })
      );
      const sharedIp = '198.51.100.10';

      const u1r1 = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', sharedIp)
        .set('Cookie', 'token=tok-u1');
      const u1r2 = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', sharedIp)
        .set('Cookie', 'token=tok-u1');
      const u1r3 = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', sharedIp)
        .set('Cookie', 'token=tok-u1');

      expect(u1r1.status).toBe(200);
      expect(u1r2.status).toBe(200);
      expect(u1r3.status).toBe(429);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        'API read rate limit exceeded',
        expect.objectContaining({ limiter: 'rl:api:read:' })
      );

      const u2r1 = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', sharedIp)
        .set('Cookie', 'token=tok-u2');
      const u2r2 = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', sharedIp)
        .set('Cookie', 'token=tok-u2');

      expect(u2r1.status).toBe(200);
      expect(u2r2.status).toBe(200);
    });
  });

  describe('Read vs Write bucket separation', () => {
    it('separates GET read and POST write budgets for the same user', async () => {
      const app = createTestApp(
        makeConfig({ readPerMin: 5, writePerMin: 2, ipCeilingPerMin: 10 })
      );
      const ip = '198.51.100.20';

      const w1 = await request(app)
        .post('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1');
      const w2 = await request(app)
        .post('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1');
      const w3 = await request(app)
        .post('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1');

      expect(w1.status).toBe(200);
      expect(w2.status).toBe(200);
      expect(w3.status).toBe(429);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        'API write rate limit exceeded',
        expect.objectContaining({ limiter: 'rl:api:write:' })
      );

      const r1 = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1');
      expect(r1.status).toBe(200);
    });
  });

  describe('Bearer header support & forged token fallback', () => {
    it('uses the verified user bucket for Authorization: Bearer tokens', async () => {
      const app = createTestApp(
        makeConfig({ readPerMin: 2, anonPerMin: 10, ipCeilingPerMin: 10 })
      );
      const ip = '198.51.100.30';

      const r1 = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Authorization', 'Bearer tok-u1');
      const r2 = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1');
      const r3 = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Authorization', 'Bearer tok-u1');

      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(429);
      expect(mockVerifyAccessToken).toHaveBeenCalledWith('tok-u1');
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        'API read rate limit exceeded',
        expect.objectContaining({ limiter: 'rl:api:read:' })
      );

      // Different user on the same IP is unaffected
      const u2Res = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Authorization', 'Bearer tok-u2');
      expect(u2Res.status).toBe(200);
    });

    it('falls back to rl:api:anon: IP bucket when verifyAccessToken returns null for a forged token', async () => {
      const app = createTestApp(
        makeConfig({ readPerMin: 10, anonPerMin: 2, ipCeilingPerMin: 10 })
      );
      const ip = '198.51.100.31';
      const forgedPayload = Buffer.from(
        JSON.stringify({ userId: 'attacker-spoof' })
      ).toString('base64url');
      const forgedToken = `eyJhbGciOiJIUzI1NiJ9.${forgedPayload}.invalidsig`;

      // Consume 1 anonymous request, then 1 with forged token — they must share rl:api:anon:
      const anonReq = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip);
      const forgedReq = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', `token=${forgedToken}`);
      const blockedReq = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=forged');

      expect(anonReq.status).toBe(401);
      expect(anonReq.body).toEqual(
        expect.objectContaining({ code: 'TOKEN_MISSING' })
      );
      expect(forgedReq.status).toBe(401);
      expect(forgedReq.body).toEqual(
        expect.objectContaining({ code: 'TOKEN_INVALID' })
      );
      expect(blockedReq.status).toBe(429);
      expect(mockVerifyAccessToken).toHaveBeenCalledWith(forgedToken);
      expect(mockVerifyAccessToken).toHaveBeenCalledWith('forged');
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        'API anonymous rate limit exceeded',
        expect.objectContaining({ limiter: 'rl:api:anon:' })
      );
    });

    it('falls back to rl:api:anon: IP bucket when verifyAccessToken throws', async () => {
      mockVerifyAccessToken.mockImplementation(() => {
        throw new Error('JWT verification failure');
      });

      const app = createTestApp(
        makeConfig({ readPerMin: 10, anonPerMin: 1, ipCeilingPerMin: 10 })
      );
      const ip = '198.51.100.32';

      const r1 = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=forged');
      const r2 = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=forged');

      expect(r1.status).toBe(403);
      expect(r1.body).toEqual(expect.objectContaining({ code: 'AUTH_ERROR' }));
      expect(r2.status).toBe(429);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        'API anonymous rate limit exceeded',
        expect.objectContaining({ limiter: 'rl:api:anon:' })
      );
    });
  });

  describe('Session validation & Stage 2 enforcement', () => {
    it('throttles revoked sessions at anonPerMin without consuming the active victim bucket', async () => {
      const app = createTestApp(
        makeConfig({ readPerMin: 2, anonPerMin: 2, ipCeilingPerMin: 20 })
      );
      const ip = '198.51.100.35';

      const rev1 = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1-revoked');
      const rev2 = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1-revoked');
      const rev3 = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1-revoked');

      expect(rev1.status).toBe(401);
      expect(rev1.body).toEqual(
        expect.objectContaining({ code: 'SESSION_REVOKED' })
      );
      expect(rev2.status).toBe(401);
      expect(rev2.body).toEqual(
        expect.objectContaining({ code: 'SESSION_REVOKED' })
      );
      expect(rev3.status).toBe(429);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        'API anonymous rate limit exceeded',
        expect.objectContaining({ limiter: 'rl:api:anon:' })
      );

      // Active victim user still receives the full readPerMin quota on the same IP
      const victim1 = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1');
      const victim2 = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1');
      const victim3 = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1');

      expect(victim1.status).toBe(200);
      expect(victim2.status).toBe(200);
      expect(victim3.status).toBe(429);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        'API read rate limit exceeded',
        expect.objectContaining({ limiter: 'rl:api:read:' })
      );
    });

    it('shares a single u:${userId} bucket across multiple active sessions for the same user', async () => {
      const app = createTestApp(
        makeConfig({ readPerMin: 2, anonPerMin: 10, ipCeilingPerMin: 10 })
      );
      const ip = '198.51.100.36';

      const s1First = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1');
      const s2Second = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1-sess2');
      const s1Third = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1');
      const s2Fourth = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1-sess2');

      expect(s1First.status).toBe(200);
      expect(s2Second.status).toBe(200);
      expect(s1Third.status).toBe(429);
      expect(s2Fourth.status).toBe(429);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        'API read rate limit exceeded',
        expect.objectContaining({ limiter: 'rl:api:read:' })
      );
    });

    it('enforces Stage 2 buckets in optionalAuth and leaves req.user undefined for inactive sessions', async () => {
      const app = createTestApp(
        makeConfig({ readPerMin: 1, anonPerMin: 1, ipCeilingPerMin: 10 })
      );
      const ip = '198.51.100.37';

      const active1 = await request(app)
        .get('/api/optional')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1');
      const active2 = await request(app)
        .get('/api/optional')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1');

      expect(active1.status).toBe(200);
      expect(active1.body).toEqual({ ok: true, userId: 'user-1' });
      expect(active2.status).toBe(429);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        'API read rate limit exceeded',
        expect.objectContaining({ limiter: 'rl:api:read:' })
      );

      const revoked1 = await request(app)
        .get('/api/optional')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1-revoked');
      const revoked2 = await request(app)
        .get('/api/optional')
        .set('X-Forwarded-For', ip)
        .set('Cookie', 'token=tok-u1-revoked');

      expect(revoked1.status).toBe(200);
      expect(revoked1.body).toEqual({ ok: true, userId: null });
      expect(revoked2.status).toBe(429);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        'API anonymous rate limit exceeded',
        expect.objectContaining({ limiter: 'rl:api:anon:' })
      );
    });
  });

  describe('Coarse IP DDoS ceiling', () => {
    it('blocks requests across distinct verified users once ipCeilingPerMin is exceeded', async () => {
      const app = createTestApp(
        makeConfig({ ipCeilingPerMin: 3, readPerMin: 10 })
      );
      const sharedIp = '198.51.100.40';

      const rA = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', sharedIp)
        .set('Cookie', 'token=tok-a');
      const rB = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', sharedIp)
        .set('Cookie', 'token=tok-b');
      const rC = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', sharedIp)
        .set('Cookie', 'token=tok-c');
      const rD = await request(app)
        .get('/api/thumbnails')
        .set('X-Forwarded-For', sharedIp)
        .set('Cookie', 'token=tok-d');

      expect(rA.status).toBe(200);
      expect(rB.status).toBe(200);
      expect(rC.status).toBe(200);
      expect(rD.status).toBe(429);
      expect(rD.headers['retry-after']).toBeDefined();
      expect(Number(rD.headers['retry-after'])).toBeGreaterThanOrEqual(1);
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        'API IP ceiling rate limit exceeded',
        expect.objectContaining({ limiter: 'rl:api:ip-ceiling:' })
      );
    });
  });

  describe('resolveLayeredApiRateLimitConfig', () => {
    it('parses valid positive integer environment overrides including whitespace padding', () => {
      const resolved = resolveLayeredApiRateLimitConfig({
        API_RATE_LIMIT_READ_PER_MIN: ' 500 ',
        API_RATE_LIMIT_WRITE_PER_MIN: '90',
        API_RATE_LIMIT_ANON_PER_MIN: '45',
        API_RATE_LIMIT_IP_CEILING_PER_MIN: '2500',
      });

      expect(resolved).toEqual({
        windowSeconds: DEFAULT_LAYERED_API_RATE_LIMITS.windowSeconds,
        readPerMin: 500,
        writePerMin: 90,
        anonPerMin: 45,
        ipCeilingPerMin: 2500,
      });
      expect(mockLoggerWarn).not.toHaveBeenCalled();
    });

    it('falls back silently to defaults when env vars are undefined or whitespace-only', () => {
      expect(resolveLayeredApiRateLimitConfig({})).toEqual(
        DEFAULT_LAYERED_API_RATE_LIMITS
      );
      expect(
        resolveLayeredApiRateLimitConfig({
          API_RATE_LIMIT_READ_PER_MIN: '   ',
          API_RATE_LIMIT_WRITE_PER_MIN: '',
          API_RATE_LIMIT_ANON_PER_MIN: undefined,
          API_RATE_LIMIT_IP_CEILING_PER_MIN: ' \t ',
        })
      ).toEqual(DEFAULT_LAYERED_API_RATE_LIMITS);
      expect(mockLoggerWarn).not.toHaveBeenCalled();
    });

    it.each([
      ['scientific notation', '1e3'],
      ['trailing non-digits', '100abc'],
      ['decimal', '10.5'],
      ['zero', '0'],
      ['negative', '-5'],
      ['above max ceiling', '999999'],
    ])(
      'rejects %s (%s), falls back to default, and warns with envVar name without echoing raw value',
      (_label, badValue) => {
        const resolved = resolveLayeredApiRateLimitConfig({
          API_RATE_LIMIT_READ_PER_MIN: badValue,
          API_RATE_LIMIT_WRITE_PER_MIN: badValue,
          API_RATE_LIMIT_ANON_PER_MIN: badValue,
          API_RATE_LIMIT_IP_CEILING_PER_MIN: badValue,
        });

        expect(resolved).toEqual(DEFAULT_LAYERED_API_RATE_LIMITS);
        expect(mockLoggerWarn).toHaveBeenCalledTimes(4);

        const expectedEntries = [
          [
            'API_RATE_LIMIT_READ_PER_MIN',
            DEFAULT_LAYERED_API_RATE_LIMITS.readPerMin,
          ],
          [
            'API_RATE_LIMIT_WRITE_PER_MIN',
            DEFAULT_LAYERED_API_RATE_LIMITS.writePerMin,
          ],
          [
            'API_RATE_LIMIT_ANON_PER_MIN',
            DEFAULT_LAYERED_API_RATE_LIMITS.anonPerMin,
          ],
          [
            'API_RATE_LIMIT_IP_CEILING_PER_MIN',
            DEFAULT_LAYERED_API_RATE_LIMITS.ipCeilingPerMin,
          ],
        ] as const;

        for (const [envVar, fallback] of expectedEntries) {
          expect(mockLoggerWarn).toHaveBeenCalledWith(
            'Invalid layered rate limit override; falling back to default',
            {
              category: 'rate-limit',
              envVar,
              rule: 'integer in [1, 100000]',
              fallback,
            }
          );
        }

        for (const [msg, meta] of mockLoggerWarn.mock.calls) {
          expect(String(msg)).not.toContain(badValue);
          expect(meta).not.toHaveProperty('value');
          expect(meta).not.toHaveProperty('raw');
          expect(meta).not.toHaveProperty('received');
        }
      }
    );
  });
});
