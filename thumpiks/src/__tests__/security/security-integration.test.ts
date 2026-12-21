import request from 'supertest';
import express from 'express';
import type { Request, Response } from 'express';
import { createServer } from 'http';
import {
  securityHeaders,
  sanitizeInput,
  securityLogger,
  apiVersioning,
  generalRateLimit,
  authRateLimit,
  createGeneralRateLimit,
  createAuthRateLimit,
  resolveTrustedClientIp,
} from '../../middleware/security.middleware';
import { resolveRateLimitConfig } from '../../config/security.config';

// Create test app
const createTestApp = () => {
  const app = express();

  // Add security middleware (body parsers BEFORE securityLogger & sanitizeInput per Express 5)
  app.disable('x-powered-by');
  app.use(securityHeaders);
  app.use(apiVersioning);
  app.use(express.json());
  app.use(securityLogger);
  app.use(sanitizeInput);

  // Test routes
  app.get('/test', (_req: Request, res: Response) => {
    res.json({ message: 'success' });
  });

  app.post('/test-input', (req: Request, res: Response) => {
    res.json({ received: req.body });
  });

  return app;
};

describe('Security Integration Tests', () => {
  let app: express.Application;

  beforeEach(() => {
    app = createTestApp();
  });

  describe('Security Headers', () => {
    test('should set security headers', async () => {
      const response = await request(createServer(app)).get('/test');

      expect(response.headers['x-frame-options']).toBe('SAMEORIGIN'); // Helmet default
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.headers['referrer-policy']).toBeTruthy();
      expect(response.headers['content-security-policy']).toBe(
        "default-src 'none';frame-ancestors 'none'"
      );
      expect(response.headers['cross-origin-resource-policy']).toBe(
        'cross-origin'
      );
    });

    test('should set HSTS header', async () => {
      const response = await request(createServer(app)).get('/test');

      expect(response.headers['strict-transport-security']).toBeTruthy();
    });
  });

  describe('Input Sanitization', () => {
    test('should strip prototype pollution keys and null bytes without corrupting valid characters', async () => {
      const response = await request(createServer(app))
        .post('/test-input')
        .set('Content-Type', 'application/json')
        .send(
          '{"name":"John\\u0000Doe","url":"https://a.com?x=1&y=2","__proto__":{"polluted":true}}'
        );

      expect(response.body.received.name).toBe('JohnDoe');
      expect(response.body.received.url).toBe('https://a.com?x=1&y=2');
      expect(
        Object.prototype.hasOwnProperty.call(
          response.body.received,
          '__proto__'
        )
      ).toBe(false);
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    test('should preserve safe content', async () => {
      const safeInput = {
        name: 'John Doe',
        description: 'A safe description',
      };

      const response = await request(createServer(app))
        .post('/test-input')
        .send(safeInput);

      expect(response.body.received.name).toBe('John Doe');
      expect(response.body.received.description).toBe('A safe description');
    });
  });

  describe('Security Response Headers', () => {
    test('should include API version header', async () => {
      const response = await request(createServer(app)).get('/test');

      expect(response.status).toBe(200);
      expect(response.headers['x-api-version']).toBe('1.0.0');
    });

    test('should remove X-Powered-By header', async () => {
      const response = await request(createServer(app)).get('/test');

      expect(response.headers['x-powered-by']).toBeUndefined();
    });
  });

  describe('Client IP Spoofing & Rate-Limit Protection', () => {
    const originalSecret = process.env.API_PROXY_SECRET;
    const proxySecret = 'integration-test-proxy-secret';

    beforeEach(() => {
      process.env.API_PROXY_SECRET = proxySecret;
    });

    afterEach(() => {
      if (originalSecret === undefined) {
        delete process.env.API_PROXY_SECRET;
      } else {
        process.env.API_PROXY_SECRET = originalSecret;
      }
    });

    test('ignores spoofed X-Real-IP and X-Forwarded-For when trust proxy is disabled', async () => {
      const devApp = express();
      devApp.set('trust proxy', false);
      devApp.get('/ip', (req: Request, res: Response) => {
        res.json({
          resolved: resolveTrustedClientIp(req, process.env.API_PROXY_SECRET),
          reqIp: req.ip,
        });
      });

      const response = await request(createServer(devApp))
        .get('/ip')
        .set('X-Real-IP', '198.51.100.55')
        .set('X-Forwarded-For', '198.51.100.77')
        .set('X-Client-IP', '198.51.100.88');

      expect(response.status).toBe(200);
      expect(response.body.resolved).toBe(response.body.reqIp);
      expect(response.body.resolved).not.toBe('198.51.100.55');
      expect(response.body.resolved).not.toBe('198.51.100.77');
      expect(response.body.resolved).not.toBe('198.51.100.88');
    });

    test('rotating spoofed X-Real-IP headers cannot bypass authRateLimit', async () => {
      const prodApp = express();
      prodApp.set('trust proxy', 1);
      prodApp.post('/login', authRateLimit, (_req: Request, res: Response) => {
        res.status(401).json({ error: 'Invalid credentials' });
      });
      const server = createServer(prodApp);

      for (let attempt = 1; attempt <= 5; attempt++) {
        const res = await request(server)
          .post('/login')
          .set('X-Real-IP', `198.51.100.${attempt}`)
          .set('X-Client-IP', `203.0.113.${attempt}`);
        expect(res.status).toBe(401);
      }

      const blocked = await request(server)
        .post('/login')
        .set('X-Real-IP', '198.51.100.99')
        .set('X-Client-IP', '203.0.113.99');
      expect(blocked.status).toBe(429);

      const authenticatedProxyUser = await request(server)
        .post('/login')
        .set('X-Proxy-Secret', proxySecret)
        .set('X-Client-IP', '203.0.113.200')
        .set('X-Real-IP', '198.51.100.99');
      expect(authenticatedProxyUser.status).toBe(401);
    });
  });

  describe('Rate-Limit Single Source of Truth Integration', () => {
    const originalEnv = process.env;
    const proxySecret = 'rate-limit-ssot-test-secret';

    const clearRateLimitEnvOverrides = (env: NodeJS.ProcessEnv): void => {
      delete env.BYPASS_RATE_LIMIT;
      delete env.FORCE_RATE_LIMITING;
      delete env.ENABLE_RATE_LIMITING;
      delete env.RATE_LIMIT_WINDOW_MS;
      delete env.RATE_LIMIT_MAX_REQUESTS;
      delete env.AUTH_RATE_LIMIT_WINDOW_MS;
      delete env.AUTH_RATE_LIMIT_MAX_ATTEMPTS;
    };

    beforeEach(() => {
      process.env = { ...originalEnv, API_PROXY_SECRET: proxySecret };
      clearRateLimitEnvOverrides(process.env);
    });

    afterEach(() => {
      process.env = originalEnv;
    });

    test('NODE_ENV=development + FORCE_RATE_LIMITING=true without overrides uses DEV_DEFAULTS on mounted Express limiters', async () => {
      process.env.NODE_ENV = 'development';
      process.env.FORCE_RATE_LIMITING = 'true';

      const cfg = resolveRateLimitConfig();
      expect(cfg).toEqual({
        enabled: true,
        windowMs: 60000,
        maxRequests: 10000,
        authWindowMs: 60000,
        authMaxAttempts: 1000,
      });

      const devApp = express();
      devApp.use('/api/', createGeneralRateLimit(cfg));
      devApp.use('/api/auth/', createAuthRateLimit(cfg));
      devApp.get('/api/ping', (_req: Request, res: Response) => {
        res.status(200).json({ ok: true });
      });
      devApp.post('/api/auth/ping', (_req: Request, res: Response) => {
        res.status(401).json({ error: 'unauthorized' });
      });
      const server = createServer(devApp);

      const generalRes = await request(server)
        .get('/api/ping')
        .set('X-Proxy-Secret', proxySecret)
        .set('X-Client-IP', '203.0.113.210');
      expect(generalRes.status).toBe(200);
      expect(generalRes.headers['ratelimit-limit']).toBe('10000');
      expect(Number(generalRes.headers['ratelimit-reset'])).toBeGreaterThan(0);
      expect(Number(generalRes.headers['ratelimit-reset'])).toBeLessThanOrEqual(
        60
      );

      const authRes = await request(server)
        .post('/api/auth/ping')
        .set('X-Proxy-Secret', proxySecret)
        .set('X-Client-IP', '203.0.113.211');
      expect(authRes.status).toBe(401);
      expect(authRes.headers['ratelimit-limit']).toBe('1000');
      expect(Number(authRes.headers['ratelimit-reset'])).toBeGreaterThan(0);
      expect(Number(authRes.headers['ratelimit-reset'])).toBeLessThanOrEqual(
        60
      );
    });

    test('NODE_ENV=development + ENABLE_RATE_LIMITING=true without overrides uses DEV_DEFAULTS on mounted Express limiters', async () => {
      process.env.NODE_ENV = 'development';
      process.env.ENABLE_RATE_LIMITING = 'true';

      const cfg = resolveRateLimitConfig();
      expect(cfg).toEqual({
        enabled: true,
        windowMs: 60000,
        maxRequests: 10000,
        authWindowMs: 60000,
        authMaxAttempts: 1000,
      });

      const devApp = express();
      devApp.use('/api/', createGeneralRateLimit(cfg));
      devApp.use('/api/auth/', createAuthRateLimit(cfg));
      devApp.get('/api/ping', (_req: Request, res: Response) => {
        res.status(200).json({ ok: true });
      });
      devApp.post('/api/auth/ping', (_req: Request, res: Response) => {
        res.status(401).json({ error: 'unauthorized' });
      });
      const server = createServer(devApp);

      const generalRes = await request(server)
        .get('/api/ping')
        .set('X-Proxy-Secret', proxySecret)
        .set('X-Client-IP', '203.0.113.212');
      expect(generalRes.status).toBe(200);
      expect(generalRes.headers['ratelimit-limit']).toBe('10000');
      expect(Number(generalRes.headers['ratelimit-reset'])).toBeGreaterThan(0);
      expect(Number(generalRes.headers['ratelimit-reset'])).toBeLessThanOrEqual(
        60
      );

      const authRes = await request(server)
        .post('/api/auth/ping')
        .set('X-Proxy-Secret', proxySecret)
        .set('X-Client-IP', '203.0.113.213');
      expect(authRes.status).toBe(401);
      expect(authRes.headers['ratelimit-limit']).toBe('1000');
      expect(Number(authRes.headers['ratelimit-reset'])).toBeGreaterThan(0);
      expect(Number(authRes.headers['ratelimit-reset'])).toBeLessThanOrEqual(
        60
      );
    });

    test('NODE_ENV=development + FORCE_RATE_LIMITING=true honors explicit overrides on mounted Express limiters', async () => {
      process.env.NODE_ENV = 'development';
      process.env.FORCE_RATE_LIMITING = 'true';
      process.env.RATE_LIMIT_MAX_REQUESTS = '42';
      process.env.RATE_LIMIT_WINDOW_MS = '120000';
      process.env.AUTH_RATE_LIMIT_MAX_ATTEMPTS = '7';
      process.env.AUTH_RATE_LIMIT_WINDOW_MS = '180000';

      const cfg = resolveRateLimitConfig();
      expect(cfg).toEqual({
        enabled: true,
        windowMs: 120000,
        maxRequests: 42,
        authWindowMs: 180000,
        authMaxAttempts: 7,
      });

      const devApp = express();
      devApp.use('/api/', createGeneralRateLimit(cfg));
      devApp.use('/api/auth/', createAuthRateLimit(cfg));
      devApp.get('/api/ping', (_req: Request, res: Response) => {
        res.status(200).json({ ok: true });
      });
      devApp.post('/api/auth/ping', (_req: Request, res: Response) => {
        res.status(401).json({ error: 'unauthorized' });
      });
      const server = createServer(devApp);

      const generalRes = await request(server)
        .get('/api/ping')
        .set('X-Proxy-Secret', proxySecret)
        .set('X-Client-IP', '203.0.113.214');
      expect(generalRes.status).toBe(200);
      expect(generalRes.headers['ratelimit-limit']).toBe('42');
      expect(Number(generalRes.headers['ratelimit-reset'])).toBeGreaterThan(60);
      expect(Number(generalRes.headers['ratelimit-reset'])).toBeLessThanOrEqual(
        120
      );

      const authRes = await request(server)
        .post('/api/auth/ping')
        .set('X-Proxy-Secret', proxySecret)
        .set('X-Client-IP', '203.0.113.215');
      expect(authRes.status).toBe(401);
      expect(authRes.headers['ratelimit-limit']).toBe('7');
      expect(Number(authRes.headers['ratelimit-reset'])).toBeGreaterThan(120);
      expect(Number(authRes.headers['ratelimit-reset'])).toBeLessThanOrEqual(
        180
      );
    });

    test('standalone generalRateLimit and authRateLimit enforce strict production defaults under NODE_ENV=test', async () => {
      expect(process.env.NODE_ENV).toBe('test');

      const standaloneApp = express();
      standaloneApp.use('/api/', generalRateLimit);
      standaloneApp.use('/api/auth/', authRateLimit);
      standaloneApp.get('/api/ping', (_req: Request, res: Response) => {
        res.status(200).json({ ok: true });
      });
      standaloneApp.post('/api/auth/ping', (_req: Request, res: Response) => {
        res.status(200).json({ ok: true });
      });
      const server = createServer(standaloneApp);

      const generalRes = await request(server)
        .get('/api/ping')
        .set('X-Proxy-Secret', proxySecret)
        .set('X-Client-IP', '203.0.113.241');
      expect(generalRes.status).toBe(200);
      expect(generalRes.headers['ratelimit-limit']).toBe('100');
      expect(Number(generalRes.headers['ratelimit-reset'])).toBeGreaterThan(60);
      expect(Number(generalRes.headers['ratelimit-reset'])).toBeLessThanOrEqual(
        900
      );

      const authRes = await request(server)
        .post('/api/auth/ping')
        .set('X-Proxy-Secret', proxySecret)
        .set('X-Client-IP', '203.0.113.242');
      expect(authRes.status).toBe(200);
      expect(authRes.headers['ratelimit-limit']).toBe('5');
      expect(Number(authRes.headers['ratelimit-reset'])).toBeGreaterThan(60);
      expect(Number(authRes.headers['ratelimit-reset'])).toBeLessThanOrEqual(
        900
      );
    });
  });
});

describe('JWT Security Tests', () => {
  // Import JWT service for testing
  const { EnhancedJWTService } = require('../../services/jwt.enhanced.service');

  test('should create secure tokens', () => {
    const tokens = EnhancedJWTService.createTokens(
      'user123',
      'test@example.com'
    );

    expect(tokens.accessToken).toBeTruthy();
    expect(tokens.refreshToken).toBeTruthy();
    expect(tokens.sessionId).toBeTruthy();
    expect(tokens.expiresIn).toBe(900); // 15 minutes
  });

  test('should verify tokens correctly', () => {
    const tokens = EnhancedJWTService.createTokens(
      'user123',
      'test@example.com'
    );

    const accessDecoded = EnhancedJWTService.verifyAccessToken(
      tokens.accessToken
    );
    const refreshDecoded = EnhancedJWTService.verifyRefreshToken(
      tokens.refreshToken
    );

    expect(accessDecoded).toBeTruthy();
    expect(refreshDecoded).toBeTruthy();
    expect(accessDecoded?.userId).toBe('user123');
    expect(refreshDecoded?.type).toBe('refresh');
  });

  test('should reject malformed tokens', () => {
    const invalidTokens = [
      'invalid.token.here',
      'malicious-token',
      '',
      null,
      undefined,
    ];

    invalidTokens.forEach(token => {
      const accessResult = EnhancedJWTService.verifyAccessToken(token);
      const refreshResult = EnhancedJWTService.verifyRefreshToken(token);

      expect(accessResult).toBeNull();
      expect(refreshResult).toBeNull();
    });
  });

  test('should reject token type mismatches', () => {
    const tokens = EnhancedJWTService.createTokens(
      'user123',
      'test@example.com'
    );

    // Try to use access token as refresh token
    const invalidRefresh = EnhancedJWTService.verifyRefreshToken(
      tokens.accessToken
    );

    expect(invalidRefresh).toBeNull();
  });

  test('should generate unique session IDs', () => {
    const tokens1 = EnhancedJWTService.createTokens(
      'user123',
      'test@example.com'
    );
    const tokens2 = EnhancedJWTService.createTokens(
      'user123',
      'test@example.com'
    );

    expect(tokens1.sessionId).not.toBe(tokens2.sessionId);
  });
});

describe('Validation Security Tests', () => {
  test('should validate email formats', () => {
    const validator = require('validator');

    const validEmails = [
      'test@example.com',
      'user.name@domain.co.uk',
      'user+tag@example.org',
    ];

    const invalidEmails = [
      'invalid-email',
      '@example.com',
      'user@',
      'user..name@example.com',
      'user@.com',
    ];

    validEmails.forEach(email => {
      expect(validator.isEmail(email)).toBe(true);
    });

    invalidEmails.forEach(email => {
      expect(validator.isEmail(email)).toBe(false);
    });
  });

  test('should validate URL formats', () => {
    const validator = require('validator');

    const validUrls = ['https://example.com', 'http://example.com'];

    const invalidUrls = [
      'not-a-url',
      'ftp://example.com', // Invalid protocol
      'javascript:alert(1)', // XSS attempt
      'http://',
      '',
    ];

    validUrls.forEach(url => {
      expect(
        validator.isURL(url, {
          require_protocol: true,
          protocols: ['http', 'https'],
        })
      ).toBe(true);
    });

    invalidUrls.forEach(url => {
      expect(
        validator.isURL(url, {
          require_protocol: true,
          protocols: ['http', 'https'],
        })
      ).toBe(false);
    });
  });

  test('should validate UUID formats', () => {
    const validator = require('validator');

    const validUUIDs = ['123e4567-e89b-12d3-a456-426614174000'];

    const invalidUUIDs = [
      'not-a-uuid',
      '123e4567-e89b-12d3-a456-42661417400g', // Invalid character
      '123e4567-e89b-12d3-a456-4266141740000', // Too long
      '123e4567-e89b-12d3-a456-42661417400', // Too short
      '',
    ];

    validUUIDs.forEach(uuid => {
      expect(validator.isUUID(uuid)).toBe(true);
    });

    invalidUUIDs.forEach(uuid => {
      expect(validator.isUUID(uuid)).toBe(false);
    });
  });
});

describe('Crypto Security Tests', () => {
  test('should generate secure random values', () => {
    const crypto = require('crypto');

    // Test random bytes generation
    const randomBytes1 = crypto.randomBytes(32);
    const randomBytes2 = crypto.randomBytes(32);

    expect(randomBytes1).toHaveLength(32);
    expect(randomBytes2).toHaveLength(32);
    expect(randomBytes1.equals(randomBytes2)).toBe(false);
  });

  test('should hash data consistently', () => {
    const crypto = require('crypto');

    const data = 'test-data-to-hash';
    const hash1 = crypto.createHash('sha256').update(data).digest('hex');
    const hash2 = crypto.createHash('sha256').update(data).digest('hex');

    expect(hash1).toBe(hash2);
    expect(hash1).toHaveLength(64); // SHA-256 produces 64-character hex string
  });
});
