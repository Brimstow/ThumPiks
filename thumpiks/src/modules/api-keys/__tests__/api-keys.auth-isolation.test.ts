import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';

const mockVerifyApiKey = jest.fn();

jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => ({
    user: { findUnique: jest.fn() },
    userSession: { findUnique: jest.fn() },
  })),
}));

jest.mock('../../../services/jwt.enhanced.service', () => ({
  EnhancedJWTService: {
    verifyAccessToken: jest.fn(),
  },
}));

jest.mock('../../auth/user-session.service', () => ({
  isUserSessionActive: jest.fn().mockResolvedValue(true),
}));

jest.mock('../api-keys.service', () => ({
  getApiKeyService: jest.fn(() => ({
    verifyApiKey: mockVerifyApiKey,
  })),
}));

jest.mock('../../../utils/logger', () => {
  const actual = jest.requireActual('../../../utils/logger');
  return {
    ...actual,
    logger: {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      debug: jest.fn(),
      security: jest.fn(),
    },
  };
});

import {
  authenticateToken,
  authenticateWithScope,
} from '../../../middleware/auth.middleware';
import {
  createLayeredApiRateLimit,
  DEFAULT_LAYERED_API_RATE_LIMITS,
  invalidApiKeyRateLimit,
  resetApiKeyBreakerCachesForTest,
} from '../../../middleware/security.middleware';
import { EnhancedJWTService } from '../../../services/jwt.enhanced.service';
import { redactApiKeys } from '../../../utils/logger';

function computeCrc32Hex(input: string): string {
  let crc = 0xffffffff;
  const buf = Buffer.from(input, 'utf8');
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i]!;
    for (let b = 0; b < 8; b += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

/** Dynamically builds a syntactically valid tpk token so no static secret appears in source. */
function makeDynamicApiKey(env: 'live' | 'test' = 'live'): string {
  const secretPart = crypto.randomBytes(32).toString('base64url').slice(0, 43);
  const body = `tpk_${env}_${secretPart}`;
  return [body, computeCrc32Hex(body)].join('_');
}

interface MockRes {
  status: jest.Mock;
  json: jest.Mock;
  set: jest.Mock;
  headers: Record<string, string>;
}

function createMockRes(): MockRes {
  const headers: Record<string, string> = {};
  return {
    headers,
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
    set: jest.fn((name: string, value: string) => {
      headers[name.toLowerCase()] = value;
      return undefined;
    }),
  };
}

function createMockReq(overrides: Record<string, unknown> = {}): Request {
  return {
    method: 'GET',
    url: '/api/thumbnails',
    originalUrl: '/api/thumbnails',
    headers: {},
    cookies: {},
    query: {},
    ip: '127.0.0.1',
    get: jest.fn((name: string) => {
      const h = (overrides.headers as Record<string, string>) || {};
      return h[name.toLowerCase()];
    }),
    ...overrides,
  } as unknown as Request;
}

describe('API key auth isolation', () => {
  const originalRequireEmailVerification =
    process.env.REQUIRE_EMAIL_VERIFICATION;

  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyApiKey.mockReset();
    resetApiKeyBreakerCachesForTest();
    delete process.env.REQUIRE_EMAIL_VERIFICATION;
  });

  afterAll(() => {
    if (originalRequireEmailVerification === undefined) {
      delete process.env.REQUIRE_EMAIL_VERIFICATION;
    } else {
      process.env.REQUIRE_EMAIL_VERIFICATION = originalRequireEmailVerification;
    }
  });

  describe('authenticateToken rejects API keys unconditionally', () => {
    it('returns 403 API_KEY_NOT_ALLOWED with no-store headers and no canRefresh even when a valid JWT cookie is present', async () => {
      const validKey = makeDynamicApiKey('live');
      const req = createMockReq({
        headers: { authorization: `Bearer ${validKey}` },
        cookies: {
          token: 'valid-jwt-cookie',
          refreshToken: 'valid-refresh-cookie',
        },
      });
      const res = createMockRes();
      const next = jest.fn() as NextFunction;

      (EnhancedJWTService.verifyAccessToken as jest.Mock).mockReturnValue({
        userId: 'user-1',
        sessionId: 'sess-1',
      });

      await authenticateToken(req, res as unknown as Response, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'API_KEY_NOT_ALLOWED' })
      );
      const jsonArg = res.json.mock.calls[0][0];
      expect(jsonArg).not.toHaveProperty('canRefresh');
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.headers['vary']).toBe('Authorization, Cookie');
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe('authenticateWithScope', () => {
    it.each([
      { token: makeDynamicApiKey('live') },
      { api_key: makeDynamicApiKey('test') },
    ])(
      'rejects tpk_ token passed via query string %j with 401',
      async query => {
        const req = createMockReq({ query });
        const res = createMockRes();
        const next = jest.fn() as NextFunction;

        const middleware = authenticateWithScope('brand-kit:read');
        await middleware(req, res as unknown as Response, next);

        expect(res.status).toHaveBeenCalledWith(401);
        expect(next).not.toHaveBeenCalled();
      }
    );

    it('rejects invalid syntax/CRC32 Bearer tpk_ token with 401 API_KEY_INVALID, no canRefresh, and consumes invalidApiKeyRateLimit', async () => {
      const badKey = ['tpk', 'live', 'A'.repeat(43), 'deadbeef'].join('_');
      const req = createMockReq({
        headers: { authorization: `Bearer ${badKey}` },
        cookies: { refreshToken: 'has-refresh-cookie' },
      });
      const res = createMockRes();
      const next = jest.fn() as NextFunction;

      expect(invalidApiKeyRateLimit).toBeDefined();

      const middleware = authenticateWithScope('brand-kit:read');
      await middleware(req, res as unknown as Response, next);

      expect(mockVerifyApiKey).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'API_KEY_INVALID' })
      );
      expect(res.json.mock.calls[0][0]).not.toHaveProperty('canRefresh');
      expect(next).not.toHaveBeenCalled();
    });

    it('returns 403 INSUFFICIENT_SCOPE with requiredScope when key lacks required scope', async () => {
      const validKey = makeDynamicApiKey('live');
      const req = createMockReq({
        headers: { authorization: `Bearer ${validKey}` },
      });
      const res = createMockRes();
      const next = jest.fn() as NextFunction;

      mockVerifyApiKey.mockResolvedValueOnce({
        id: 'key-1',
        userId: 'user-1',
        name: 'Read Only Thumbnails',
        keyPrefix: validKey.slice(0, 12),
        scopes: ['thumbnails:read'],
        expiresAt: null,
        user: {
          id: 'user-1',
          email: 'u@example.com',
          name: 'User',
          isVerified: true,
          isActive: true,
        },
      });

      const middleware = authenticateWithScope('brand-kit:read');
      await middleware(req, res as unknown as Response, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'INSUFFICIENT_SCOPE',
          requiredScope: 'brand-kit:read',
        })
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('returns 403 EMAIL_NOT_VERIFIED when REQUIRE_EMAIL_VERIFICATION is true and user is unverified', async () => {
      process.env.REQUIRE_EMAIL_VERIFICATION = 'true';
      const validKey = makeDynamicApiKey('live');
      const req = createMockReq({
        headers: { authorization: `Bearer ${validKey}` },
      });
      const res = createMockRes();
      const next = jest.fn() as NextFunction;

      mockVerifyApiKey.mockResolvedValueOnce({
        id: 'key-1',
        userId: 'user-1',
        name: 'Brand Kit Reader',
        keyPrefix: validKey.slice(0, 12),
        scopes: ['brand-kit:read'],
        expiresAt: null,
        user: {
          id: 'user-1',
          email: 'unverified@example.com',
          name: 'Unverified',
          isVerified: false,
          isActive: true,
        },
      });

      const middleware = authenticateWithScope('brand-kit:read');
      await middleware(req, res as unknown as Response, next);

      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'EMAIL_NOT_VERIFIED' })
      );
      expect(next).not.toHaveBeenCalled();
    });

    it('attaches authKind=api_key, apiKey, user, sets no-store & Vary headers, and calls next() for valid scoped key', async () => {
      const validKey = makeDynamicApiKey('live');
      const req = createMockReq({
        headers: { authorization: `Bearer ${validKey}` },
      }) as Request & {
        authKind?: string;
        apiKey?: unknown;
        user?: { id: string };
      };
      const res = createMockRes();
      const next = jest.fn() as NextFunction;

      mockVerifyApiKey.mockResolvedValueOnce({
        id: 'key-1',
        userId: 'user-1',
        name: 'Brand Kit Reader',
        keyPrefix: validKey.slice(0, 12),
        scopes: ['brand-kit:read'],
        expiresAt: null,
        user: {
          id: 'user-1',
          email: 'verified@example.com',
          name: 'Verified',
          isVerified: true,
          isActive: true,
        },
      });

      const middleware = authenticateWithScope('brand-kit:read');
      await middleware(req, res as unknown as Response, next);

      expect(req.authKind).toBe('api_key');
      expect(req.apiKey).toEqual(
        expect.objectContaining({
          id: 'key-1',
          scopes: ['brand-kit:read'],
        })
      );
      expect(req.user).toEqual(expect.objectContaining({ id: 'user-1' }));
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.headers['vary']).toBe('Authorization, Cookie');
      expect(next).toHaveBeenCalledTimes(1);
    });
  });

  describe('createLayeredApiRateLimit Stage 1', () => {
    it('does NOT defer malformed or bad-checksum Bearer tpk_ tokens to Stage 2 (bills to anon limiter)', async () => {
      const badChecksumKey = ['tpk', 'live', 'B'.repeat(43), '00000000'].join(
        '_'
      );
      const limiter = createLayeredApiRateLimit({
        ...DEFAULT_LAYERED_API_RATE_LIMITS,
        anonPerMin: 1,
        ipCeilingPerMin: 100,
      });

      const req1 = createMockReq({
        headers: { authorization: `Bearer ${badChecksumKey}` },
        ip: '198.51.100.42',
      }) as Request & { __layeredRateLimit?: unknown };
      const res1 = createMockRes();
      await new Promise<void>(resolve => {
        limiter(req1, res1 as unknown as Response, () => resolve());
      });

      // Stage 1 must NOT attach deferred Stage 2 hook for malformed tpk_ token
      expect(req1.__layeredRateLimit).toBeUndefined();

      // Second request from same IP should hit the anon limiter (429) immediately in Stage 1
      const req2 = createMockReq({
        headers: { authorization: `Bearer ${badChecksumKey}` },
        ip: '198.51.100.42',
      });
      const res2 = createMockRes();
      const next2 = jest.fn();
      limiter(req2, res2 as unknown as Response, next2);
      await new Promise(resolve => setImmediate(resolve));

      expect(res2.status).toHaveBeenCalledWith(429);
      expect(next2).not.toHaveBeenCalled();
    });

    it('does NOT defer a CRC32-valid Bearer tpk_ token to Stage 2 on a public non-opt-in route and trips invalidApiKeyRateLimit', async () => {
      const validSyntaxKey = makeDynamicApiKey('live');
      mockVerifyApiKey.mockResolvedValue(null);
      const limiter = createLayeredApiRateLimit({
        ...DEFAULT_LAYERED_API_RATE_LIMITS,
        anonPerMin: 1,
        ipCeilingPerMin: 100,
      });

      const req1 = createMockReq({
        url: '/api/templates',
        originalUrl: '/api/templates',
        headers: { authorization: `Bearer ${validSyntaxKey}` },
        ip: '198.51.100.99',
      }) as Request & { __layeredRateLimit?: unknown };
      const res1 = createMockRes();
      await new Promise<void>(resolve => {
        limiter(req1, res1 as unknown as Response, () => resolve());
      });

      expect(req1.__layeredRateLimit).toBeUndefined();
      expect(mockVerifyApiKey).toHaveBeenCalledTimes(1);

      const req2 = createMockReq({
        url: '/api/templates',
        originalUrl: '/api/templates',
        headers: { authorization: `Bearer ${validSyntaxKey}` },
        ip: '198.51.100.99',
      });
      const res2 = createMockRes();
      const next2 = jest.fn();
      limiter(req2, res2 as unknown as Response, next2);
      await new Promise(resolve => setImmediate(resolve));

      expect(res2.status).toHaveBeenCalledWith(429);
      expect(next2).not.toHaveBeenCalled();

      // Repeated forged keys from a fresh IP trip the 15-failure invalidApiKeyRateLimit breaker (0 DB calls after trip)
      mockVerifyApiKey.mockClear();
      const bruteIp = '203.0.113.77';
      const highAnonLimiter = createLayeredApiRateLimit({
        ...DEFAULT_LAYERED_API_RATE_LIMITS,
        anonPerMin: 100,
        ipCeilingPerMin: 200,
      });
      for (let i = 0; i < 15; i += 1) {
        const req = createMockReq({
          url: '/api/templates',
          originalUrl: '/api/templates',
          headers: { authorization: `Bearer ${makeDynamicApiKey('live')}` },
          ip: bruteIp,
        });
        const res = createMockRes();
        await new Promise<void>(resolve => {
          highAnonLimiter(req, res as unknown as Response, () => resolve());
        });
      }
      expect(mockVerifyApiKey).toHaveBeenCalledTimes(15);

      const blockedReq = createMockReq({
        url: '/api/templates',
        originalUrl: '/api/templates',
        headers: { authorization: `Bearer ${makeDynamicApiKey('live')}` },
        ip: bruteIp,
      });
      const blockedRes = createMockRes();
      const blockedNext = jest.fn();
      highAnonLimiter(
        blockedReq,
        blockedRes as unknown as Response,
        blockedNext
      );
      await new Promise(resolve => setImmediate(resolve));

      expect(blockedRes.status).toHaveBeenCalledWith(429);
      expect(blockedNext).not.toHaveBeenCalled();
      // Breaker blocked BEFORE calling verifyApiKey again
      expect(mockVerifyApiKey).toHaveBeenCalledTimes(15);
    });

    it('bills valid API keys to independent per-user quotas behind shared NAT and reuses Stage 1 verification in authenticateWithScope', async () => {
      const keyA = makeDynamicApiKey('live');
      const keyB = makeDynamicApiKey('live');
      const sharedNatIp = '192.0.2.50';

      mockVerifyApiKey.mockImplementation(async (raw: string) => {
        if (raw === keyA) {
          return {
            id: 'key-a',
            userId: 'user-a',
            name: 'CLI A',
            keyPrefix: keyA.slice(0, 12),
            scopes: ['brand-kit:read'],
            expiresAt: null,
            user: {
              id: 'user-a',
              email: 'a@example.com',
              name: 'A',
              isVerified: true,
              isActive: true,
            },
          };
        }
        if (raw === keyB) {
          return {
            id: 'key-b',
            userId: 'user-b',
            name: 'CLI B',
            keyPrefix: keyB.slice(0, 12),
            scopes: ['brand-kit:read'],
            expiresAt: null,
            user: {
              id: 'user-b',
              email: 'b@example.com',
              name: 'B',
              isVerified: true,
              isActive: true,
            },
          };
        }
        return null;
      });

      const limiter = createLayeredApiRateLimit({
        ...DEFAULT_LAYERED_API_RATE_LIMITS,
        anonPerMin: 1, // Exhausted immediately if API keys shared anon bucket
        readPerMin: 2,
        ipCeilingPerMin: 100,
      });

      // User A succeeds twice behind shared NAT
      const reqA1 = createMockReq({
        headers: { authorization: `Bearer ${keyA}` },
        ip: sharedNatIp,
      }) as Request & {
        __apiKeyPreChecked?: boolean;
        __verifiedApiKey?: unknown;
      };
      const resA1 = createMockRes();
      await new Promise<void>(resolve => {
        limiter(reqA1, resA1 as unknown as Response, () => resolve());
      });
      expect(reqA1.__apiKeyPreChecked).toBe(true);
      expect(reqA1.__verifiedApiKey).toBeTruthy();

      // authenticateWithScope MUST reuse Stage 1 verification (no 2nd DB call)
      const callsBeforeMiddleware = mockVerifyApiKey.mock.calls.length;
      const mw = authenticateWithScope('brand-kit:read');
      const mwNext = jest.fn() as NextFunction;
      await mw(reqA1, resA1 as unknown as Response, mwNext);
      expect(mwNext).toHaveBeenCalledTimes(1);
      expect(mockVerifyApiKey).toHaveBeenCalledTimes(callsBeforeMiddleware);

      const reqA2 = createMockReq({
        headers: { authorization: `Bearer ${keyA}` },
        ip: sharedNatIp,
      });
      await new Promise<void>(resolve => {
        limiter(reqA2, createMockRes() as unknown as Response, () => resolve());
      });

      // User B behind the EXACT same NAT IP still has a full independent readPerMin bucket
      const reqB1 = createMockReq({
        headers: { authorization: `Bearer ${keyB}` },
        ip: sharedNatIp,
      });
      const resB1 = createMockRes();
      let bAllowed = false;
      await new Promise<void>(resolve => {
        limiter(reqB1, resB1 as unknown as Response, () => {
          bAllowed = true;
          resolve();
        });
      });
      expect(bAllowed).toBe(true);
      expect(resB1.status).not.toHaveBeenCalledWith(429);
    });

    it('isolates one bad/revoked key prefix behind shared NAT and lets established valid keys survive random-key sprays', async () => {
      const sharedNatIp = '198.51.100.42';
      const badKey = makeDynamicApiKey('live');
      const goodKey = makeDynamicApiKey('live');

      mockVerifyApiKey.mockImplementation(async (raw: string) => {
        if (raw === goodKey) {
          return {
            id: 'key-good',
            userId: 'user-good',
            name: 'Good CLI',
            keyPrefix: goodKey.slice(0, 16),
            scopes: ['brand-kit:read'],
            expiresAt: null,
            user: {
              id: 'user-good',
              email: 'good@example.com',
              name: 'Good',
              isVerified: true,
              isActive: true,
            },
          };
        }
        return null;
      });

      const limiter = createLayeredApiRateLimit({
        ...DEFAULT_LAYERED_API_RATE_LIMITS,
        anonPerMin: 200,
        readPerMin: 100,
        ipCeilingPerMin: 500,
      });

      // Establish goodKey once (populates L1 hash hint)
      const warmRes = createMockRes();
      let warmAllowed = false;
      await new Promise<void>(resolve => {
        limiter(
          createMockReq({
            headers: { authorization: `Bearer ${goodKey}` },
            ip: sharedNatIp,
          }),
          warmRes as unknown as Response,
          () => {
            warmAllowed = true;
            resolve();
          }
        );
      });
      expect(warmAllowed).toBe(true);

      // 15 failures with ONE bad key trip only its composite (ip, prefix) breaker
      for (let i = 0; i < 15; i += 1) {
        await new Promise<void>(resolve => {
          limiter(
            createMockReq({
              headers: { authorization: `Bearer ${badKey}` },
              ip: sharedNatIp,
            }),
            createMockRes() as unknown as Response,
            () => resolve()
          );
        });
      }

      // badKey is now 429 blocked
      const badBlockedRes = createMockRes();
      const badNext = jest.fn();
      limiter(
        createMockReq({
          headers: { authorization: `Bearer ${badKey}` },
          ip: sharedNatIp,
        }),
        badBlockedRes as unknown as Response,
        badNext
      );
      await new Promise(resolve => setImmediate(resolve));
      expect(badBlockedRes.status).toHaveBeenCalledWith(429);
      expect(badNext).not.toHaveBeenCalled();

      // Spray 14 more distinct random keys (badKey already counted as #1) from
      // the SAME NAT IP to exhaust the 15-distinct-prefix IP spray breaker
      for (let i = 0; i < 14; i += 1) {
        await new Promise<void>(resolve => {
          limiter(
            createMockReq({
              headers: { authorization: `Bearer ${makeDynamicApiKey('live')}` },
              ip: sharedNatIp,
            }),
            createMockRes() as unknown as Response,
            () => resolve()
          );
        });
      }

      // Unknown new random key from the same NAT IP is now blocked with 429
      const unknownBlockedRes = createMockRes();
      const unknownNext = jest.fn();
      limiter(
        createMockReq({
          headers: { authorization: `Bearer ${makeDynamicApiKey('live')}` },
          ip: sharedNatIp,
        }),
        unknownBlockedRes as unknown as Response,
        unknownNext
      );
      await new Promise(resolve => setImmediate(resolve));
      expect(unknownBlockedRes.status).toHaveBeenCalledWith(429);
      expect(unknownNext).not.toHaveBeenCalled();

      // Established goodKey STILL succeeds on the same NAT IP AND still calls verifyApiKey (0ms revocation)
      const callsBefore = mockVerifyApiKey.mock.calls.length;
      const goodRes = createMockRes();
      let goodAllowed = false;
      await new Promise<void>(resolve => {
        limiter(
          createMockReq({
            headers: { authorization: `Bearer ${goodKey}` },
            ip: sharedNatIp,
          }),
          goodRes as unknown as Response,
          () => {
            goodAllowed = true;
            resolve();
          }
        );
      });
      expect(goodAllowed).toBe(true);
      expect(goodRes.status).not.toHaveBeenCalledWith(429);
      expect(mockVerifyApiKey).toHaveBeenCalledTimes(callsBefore + 1);
    });
  });

  describe('logger.redactApiKeys', () => {
    it('redacts dynamically generated tpk_live_ tokens to [REDACTED_API_KEY]', () => {
      const token = makeDynamicApiKey('live');
      const redacted = redactApiKeys(`Authorization: Bearer ${token}`);

      expect(redacted).toContain('[REDACTED_API_KEY]');
      expect(redacted).not.toContain(token);
    });
  });
});
