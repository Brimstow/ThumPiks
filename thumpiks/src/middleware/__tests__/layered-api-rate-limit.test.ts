/**
 * Unit/middleware tests for layered general API rate limiting
 * (`createLayeredApiRateLimit`, `resolveLayeredApiRateLimitConfig`,
 * `GENERAL_RATE_LIMIT_EXEMPT_PREFIXES`).
 */

// ---------------------------------------------------------------------------
// Mocks – must be declared before imports (Jest hoisting)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Imports
// ---------------------------------------------------------------------------

import express from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import {
  DEFAULT_LAYERED_API_RATE_LIMITS,
  GENERAL_RATE_LIMIT_EXEMPT_PREFIXES,
  LayeredApiRateLimitConfig,
  createLayeredApiRateLimit,
  resolveLayeredApiRateLimitConfig,
} from '../security.middleware';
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

const TOKEN_USER_MAP: Readonly<Record<string, string>> = {
  'tok-u1': 'user-1',
  'tok-u2': 'user-2',
  'tok-a': 'user-a',
  'tok-b': 'user-b',
  'tok-c': 'user-c',
  'tok-d': 'user-d',
};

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
    mockVerifyAccessToken.mockReset();
    mockVerifyAccessToken.mockImplementation(token => {
      const userId = TOKEN_USER_MAP[token];
      if (!userId) {
        return null;
      }
      return { userId, email: `${userId}@example.com` };
    });
  });

  describe('Exemptions', () => {
    it('exports the expected exempt path prefixes', () => {
      expect(GENERAL_RATE_LIMIT_EXEMPT_PREFIXES).toEqual(
        expect.arrayContaining([
          '/api/polar',
          '/api/auth/webhooks',
          '/api/billing/webhook',
          '/api/subscription/webhook',
          '/api/stripe/webhook',
          '/api/auth',
          '/api/health',
        ])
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
      ['POST', '/api/stripe/webhook', '203.0.113.14'],
      ['POST', '/api/auth/login', '203.0.113.15'],
      ['GET', '/api/health', '203.0.113.16'],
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
      ['/api/polar-other', '203.0.113.17'],
      ['/api/author', '203.0.113.18'],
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

      expect(anonReq.status).toBe(200);
      expect(forgedReq.status).toBe(200);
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

      expect(r1.status).toBe(200);
      expect(r2.status).toBe(429);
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
    it('parses valid positive integer environment overrides', () => {
      const resolved = resolveLayeredApiRateLimitConfig({
        API_RATE_LIMIT_READ_PER_MIN: '500',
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
    });

    it('falls back to DEFAULT_LAYERED_API_RATE_LIMITS when env vars are missing', () => {
      expect(resolveLayeredApiRateLimitConfig({})).toEqual(
        DEFAULT_LAYERED_API_RATE_LIMITS
      );
    });

    it.each([
      ['zero', '0'],
      ['negative', '-10'],
      ['non-numeric', 'not-a-number'],
      ['empty string', ''],
    ])(
      'falls back to DEFAULT_LAYERED_API_RATE_LIMITS for %s env values',
      (_label, badValue) => {
        const resolved = resolveLayeredApiRateLimitConfig({
          API_RATE_LIMIT_READ_PER_MIN: badValue,
          API_RATE_LIMIT_WRITE_PER_MIN: badValue,
          API_RATE_LIMIT_ANON_PER_MIN: badValue,
          API_RATE_LIMIT_IP_CEILING_PER_MIN: badValue,
        });

        expect(resolved).toEqual(DEFAULT_LAYERED_API_RATE_LIMITS);
      }
    );
  });
});
