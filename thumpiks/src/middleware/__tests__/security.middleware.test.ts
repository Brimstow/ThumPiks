import { Request, Response, NextFunction } from 'express';

// Explicit mock — Partial<Response> loses methods under Express 5 + @types/express-serve-static-core v5
interface MockResponse {
  status: jest.Mock;
  json: jest.Mock;
  redirect: jest.Mock;
  set: jest.Mock;
  removeHeader: jest.Mock;
}
import {
  sanitizeInput,
  stripDangerousInput,
  resolveTrustedClientIp,
  createGeneralRateLimit,
  createLayeredApiRateLimit,
  GENERAL_RATE_LIMIT_EXEMPT_PREFIXES,
  GENERAL_RATE_LIMIT_EXEMPT_EXACT_PATHS,
  createAuthRateLimit,
  httpsRedirect,
  parseCorsOrigins,
  securityLogger,
  requestSizeLimit,
  apiVersioning,
} from '../security.middleware';
import { PROD_RATE_LIMIT_DEFAULTS } from '../../config/security.config';
import { logger } from '../../utils/logger';

// Mock logger
jest.mock('../../utils/logger', () => ({
  logger: {
    warn: jest.fn(),
    info: jest.fn(),
    error: jest.fn(),
  },
  redactApiKeys: jest.fn((s: string) => s),
}));

describe('Security Middleware', () => {
  let mockReq: any; // Use any to allow property mutation for testing
  let mockRes: MockResponse;
  let mockNext: NextFunction;

  beforeEach(() => {
    mockReq = {
      body: {},
      query: {},
      params: {},
      headers: {},
      ip: '127.0.0.1',
      url: '/test',
      method: 'GET',
      get: jest.fn(),
      header: jest.fn(),
      connection: {} as any,
    };
    mockRes = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      redirect: jest.fn(),
      set: jest.fn(),
      removeHeader: jest.fn(),
    };
    mockNext = jest.fn();
    jest.clearAllMocks();
  });

  describe('sanitizeInput (OWASP ASVS 5.0 structural guard)', () => {
    it('strips prototype pollution keys (__proto__, constructor, prototype) from body', () => {
      mockReq.body = JSON.parse(
        '{"name":"Safe","__proto__":{"isAdmin":true},"nested":{"constructor":{"prototype":{"polluted":true}},"ok":"yes"}}'
      );

      sanitizeInput(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockReq.body.name).toBe('Safe');
      expect(
        Object.prototype.hasOwnProperty.call(mockReq.body, '__proto__')
      ).toBe(false);
      expect(
        Object.prototype.hasOwnProperty.call(mockReq.body.nested, 'constructor')
      ).toBe(false);
      expect(mockReq.body.nested.ok).toBe('yes');
      expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
      expect(mockNext).toHaveBeenCalled();
    });

    it('strips null bytes from strings in body, nested objects, and arrays', () => {
      mockReq.body = {
        name: 'John\0Doe',
        nested: { note: 'hello\0world' },
        tags: ['a\0b', 'clean'],
      };

      sanitizeInput(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockReq.body).toEqual({
        name: 'JohnDoe',
        nested: { note: 'helloworld' },
        tags: ['ab', 'clean'],
      });
      expect(mockNext).toHaveBeenCalled();
    });

    it('preserves passwords, URLs, prompts, and whitespace without HTML-entity encoding', () => {
      mockReq.body = {
        password: '  P@ss<&>word!  ',
        url: 'https://example.com/watch?v=abc&t=10',
        prompt: 'A & B thumbnail with <glow> effect',
      };

      sanitizeInput(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockReq.body.password).toBe('  P@ss<&>word!  ');
      expect(mockReq.body.url).toBe('https://example.com/watch?v=abc&t=10');
      expect(mockReq.body.prompt).toBe('A & B thumbnail with <glow> effect');
      expect(mockNext).toHaveBeenCalled();
    });

    it('sanitizes Express 5 getter-only req.query safely via Object.defineProperty', () => {
      const getterReq: Record<string, unknown> = {
        body: {},
        url: '/api/thumbnails?search=foo%00bar',
        originalUrl: '/api/thumbnails?search=foo%00bar',
      };
      Object.defineProperty(getterReq, 'query', {
        get: () => ({ search: 'foo\0bar' }),
        configurable: true,
        enumerable: true,
      });

      sanitizeInput(
        getterReq as unknown as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect((getterReq.query as Record<string, string>).search).toBe('foobar');
      expect(mockNext).toHaveBeenCalled();
    });

    it.each([
      '/api/polar/webhook',
      '/api/auth/webhooks/resend',
      '/api/billing/webhook',
    ])(
      'exempts webhook path %s without touching body or query',
      webhookPath => {
        const webhookReq = {
          originalUrl: `${webhookPath}?sig=abc`,
          url: `${webhookPath}?sig=abc`,
          body: {
            raw: 'keep\0intact',
            data: { event: 'subscription.created' },
          },
          query: { note: 'keep\0too' },
        };

        sanitizeInput(
          webhookReq as unknown as Request,
          mockRes as unknown as Response,
          mockNext
        );

        expect(webhookReq.body.raw).toBe('keep\0intact');
        expect(webhookReq.query.note).toBe('keep\0too');
        expect(mockNext).toHaveBeenCalled();
      }
    );

    it('does NOT exempt lookalike non-webhook paths like /api/polar-other', () => {
      const lookalikeReq = {
        originalUrl: '/api/polar-other',
        url: '/api/polar-other',
        body: { name: 'strip\0me' },
        query: {},
      };

      sanitizeInput(
        lookalikeReq as unknown as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(lookalikeReq.body.name).toBe('stripme');
    });

    it('does NOT overwrite Express 5 getter-only req.query when clean', () => {
      const queryGetter = jest.fn(() => ({ search: 'clean-term' }));
      const getterReq: Record<string, unknown> = {
        body: { ok: true },
        url: '/api/thumbnails?search=clean-term',
        originalUrl: '/api/thumbnails?search=clean-term',
      };
      Object.defineProperty(getterReq, 'query', {
        get: queryGetter,
        configurable: true,
        enumerable: true,
      });

      sanitizeInput(
        getterReq as unknown as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(Object.getOwnPropertyDescriptor(getterReq, 'query')?.get).toBe(
        queryGetter
      );
      expect(mockNext).toHaveBeenCalled();
    });

    it('preserves null, undefined, numbers, booleans, Date, and Buffer values', () => {
      const now = new Date();
      const buf = Buffer.from('binary');
      mockReq.body = {
        nullValue: null,
        undefinedValue: undefined,
        number: 123,
        boolean: true,
        date: now,
        buffer: buf,
      };

      sanitizeInput(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockReq.body.nullValue).toBeNull();
      expect(mockReq.body.undefinedValue).toBeUndefined();
      expect(mockReq.body.number).toBe(123);
      expect(mockReq.body.boolean).toBe(true);
      expect(mockReq.body.date).toBe(now);
      expect(mockReq.body.buffer).toBe(buf);
      expect(mockNext).toHaveBeenCalled();
    });

    it('stripDangerousInput enforces MAX_SANITIZE_DEPTH recursion cap', () => {
      let withinCap: Record<string, unknown> = { leaf: 'ok\0' };
      for (let i = 0; i < 30; i++) {
        withinCap = { next: withinCap };
      }
      const cleaned = stripDangerousInput(withinCap) as Record<string, unknown>;
      let cur = cleaned;
      for (let i = 0; i < 30; i++) {
        cur = cur.next as Record<string, unknown>;
      }
      expect(cur.leaf).toBe('ok');

      let beyondCap: Record<string, unknown> = { leaf: 'keep\0' };
      for (let i = 0; i < 34; i++) {
        beyondCap = { next: beyondCap };
      }
      const capped = stripDangerousInput(beyondCap) as Record<string, unknown>;
      let curCapped = capped;
      for (let i = 0; i < 34; i++) {
        curCapped = curCapped.next as Record<string, unknown>;
      }
      expect(curCapped.leaf).toBe('keep\0');
    });
  });

  describe('resolveTrustedClientIp', () => {
    const secret = 'shared-proxy-secret-value';

    it('trusts X-Client-IP when X-Proxy-Secret matches in constant time', () => {
      const ip = resolveTrustedClientIp(
        {
          headers: {
            'x-proxy-secret': secret,
            'x-client-ip': '203.0.113.42, 10.0.0.1',
            'x-real-ip': '198.51.100.1',
          },
          ip: '127.0.0.1',
        },
        secret
      );

      expect(ip).toBe('203.0.113.42');
    });

    it('ignores spoofed X-Client-IP and X-Real-IP when X-Proxy-Secret is missing or wrong', () => {
      const ipMissing = resolveTrustedClientIp(
        {
          headers: {
            'x-client-ip': '1.2.3.4',
            'x-real-ip': '198.51.100.9',
          },
          ip: '127.0.0.1',
        },
        secret
      );
      const ipWrongLen = resolveTrustedClientIp(
        {
          headers: {
            'x-proxy-secret': 'wrong-length',
            'x-client-ip': '1.2.3.4',
            'x-real-ip': '198.51.100.9',
          },
          ip: '127.0.0.1',
        },
        secret
      );
      const ipSameLenWrong = resolveTrustedClientIp(
        {
          headers: {
            'x-proxy-secret': 'x'.repeat(secret.length),
            'x-client-ip': '1.2.3.4',
            'x-real-ip': '198.51.100.9',
          },
          ip: '127.0.0.1',
        },
        secret
      );

      expect(ipMissing).toBe('127.0.0.1');
      expect(ipWrongLen).toBe('127.0.0.1');
      expect(ipSameLenWrong).toBe('127.0.0.1');
    });

    it('handles array-valued headers and falls back to unknown when req.ip missing', () => {
      const ipArray = resolveTrustedClientIp(
        {
          headers: {
            'x-proxy-secret': [secret],
            'x-client-ip': ['203.0.113.7, 10.0.0.1'],
          },
          ip: undefined,
        },
        secret
      );
      const ipUnknown = resolveTrustedClientIp(
        { headers: { 'x-real-ip': '198.51.100.9' }, ip: undefined },
        secret
      );

      expect(ipArray).toBe('203.0.113.7');
      expect(ipUnknown).toBe('unknown');
    });

    it('ignores X-Real-IP and falls back to req.ip when proxySecret is unset or X-Client-IP is blank', () => {
      const ipNoSecret = resolveTrustedClientIp(
        {
          headers: {
            'x-client-ip': '1.2.3.4',
            'x-real-ip': '198.51.100.9',
          },
          ip: '10.1.2.3',
        },
        undefined
      );
      const ipBlankClientIp = resolveTrustedClientIp(
        {
          headers: {
            'x-proxy-secret': secret,
            'x-client-ip': '   ',
            'x-real-ip': '198.51.100.9',
          },
          ip: '10.1.2.3',
        },
        secret
      );
      const ipMissingClientIp = resolveTrustedClientIp(
        {
          headers: {
            'x-proxy-secret': secret,
            'x-real-ip': '198.51.100.9',
          },
          ip: '10.1.2.3',
        },
        secret
      );

      expect(ipNoSecret).toBe('10.1.2.3');
      expect(ipBlankClientIp).toBe('10.1.2.3');
      expect(ipMissingClientIp).toBe('10.1.2.3');
    });
  });

  describe('httpsRedirect', () => {
    beforeEach(() => {
      process.env.NODE_ENV = 'production';
      process.env.ENABLE_HTTPS_REDIRECT = 'true';
      process.env.ALLOWED_HOSTS = 'example.com';
      (mockReq.header as jest.Mock).mockImplementation((name: string) => {
        if (name === 'x-forwarded-proto') return 'http';
        if (name === 'host') return 'example.com';
        return undefined;
      });
    });

    afterEach(() => {
      delete process.env.NODE_ENV;
      delete process.env.ENABLE_HTTPS_REDIRECT;
      delete process.env.ALLOWED_HOSTS;
      delete process.env.RAILWAY_PUBLIC_DOMAIN;
    });

    it('should redirect HTTP to HTTPS in production', () => {
      mockReq.url = '/secure-page';

      httpsRedirect(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockRes.redirect).toHaveBeenCalledWith(
        'https://example.com/secure-page'
      );
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('should not redirect if already HTTPS', () => {
      (mockReq.header as jest.Mock).mockImplementation((name: string) => {
        if (name === 'x-forwarded-proto') return 'https';
        return undefined;
      });

      httpsRedirect(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockRes.redirect).not.toHaveBeenCalled();
      expect(mockNext).toHaveBeenCalled();
    });

    it('should not redirect in development', () => {
      process.env.NODE_ENV = 'development';

      httpsRedirect(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockRes.redirect).not.toHaveBeenCalled();
      expect(mockNext).toHaveBeenCalled();
    });

    it('should not redirect if HTTPS redirect is disabled', () => {
      process.env.ENABLE_HTTPS_REDIRECT = 'false';

      httpsRedirect(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockRes.redirect).not.toHaveBeenCalled();
      expect(mockNext).toHaveBeenCalled();
    });

    it.each(['/health', '/healthz'])(
      'should exempt healthcheck path %s from HTTPS redirect',
      path => {
        mockReq.url = path;
        mockReq.path = path;

        httpsRedirect(
          mockReq as Request,
          mockRes as unknown as Response,
          mockNext
        );

        expect(mockRes.redirect).not.toHaveBeenCalled();
        expect(mockNext).toHaveBeenCalled();
      }
    );

    it.each(['healthcheck.railway.app', 'api.railway.internal'])(
      'should exempt internal host %s from HTTPS redirect',
      host => {
        mockReq.url = '/some-endpoint';
        (mockReq.header as jest.Mock).mockImplementation((name: string) => {
          if (name === 'x-forwarded-proto') return 'http';
          if (name === 'host') return host;
          return undefined;
        });

        httpsRedirect(
          mockReq as Request,
          mockRes as unknown as Response,
          mockNext
        );

        expect(mockRes.redirect).not.toHaveBeenCalled();
        expect(mockNext).toHaveBeenCalled();
      }
    );

    it('should reject untrusted Host headers with 400 to prevent open redirects', () => {
      mockReq.url = '/secure-page';
      (mockReq.header as jest.Mock).mockImplementation((name: string) => {
        if (name === 'x-forwarded-proto') return 'http';
        if (name === 'host') return 'evil.com';
        return undefined;
      });

      httpsRedirect(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockRes.redirect).not.toHaveBeenCalled();
      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockNext).not.toHaveBeenCalled();
    });

    it.each(['//evil.com', '/\\evil.com', '/bad\r\npath'])(
      'should reject dangerous redirect path %j with 400',
      dangerousUrl => {
        mockReq.url = dangerousUrl;

        httpsRedirect(
          mockReq as Request,
          mockRes as unknown as Response,
          mockNext
        );

        expect(mockRes.redirect).not.toHaveBeenCalled();
        expect(mockRes.status).toHaveBeenCalledWith(400);
        expect(mockNext).not.toHaveBeenCalled();
      }
    );

    it('should allow RAILWAY_PUBLIC_DOMAIN host for HTTPS redirect', () => {
      delete process.env.ALLOWED_HOSTS;
      process.env.RAILWAY_PUBLIC_DOMAIN = 'my-svc.up.railway.app';
      mockReq.url = '/secure-page';
      (mockReq.header as jest.Mock).mockImplementation((name: string) => {
        if (name === 'x-forwarded-proto') return 'http';
        if (name === 'host') return 'my-svc.up.railway.app';
        return undefined;
      });

      httpsRedirect(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockRes.redirect).toHaveBeenCalledWith(
        'https://my-svc.up.railway.app/secure-page'
      );
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('should normalize default HTTP port :80 to bare hostname on redirect', () => {
      mockReq.url = '/secure-page';
      (mockReq.header as jest.Mock).mockImplementation((name: string) => {
        if (name === 'x-forwarded-proto') return 'http';
        if (name === 'host') return 'example.com:80';
        return undefined;
      });

      httpsRedirect(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockRes.redirect).toHaveBeenCalledWith(
        'https://example.com/secure-page'
      );
      expect(mockRes.status).not.toHaveBeenCalledWith(400);
    });

    it('should normalize default HTTPS port :443 to bare hostname without returning 400', () => {
      mockReq.url = '/secure-page';
      (mockReq.header as jest.Mock).mockImplementation((name: string) => {
        if (name === 'x-forwarded-proto') return 'http';
        if (name === 'host') return 'example.com:443';
        return undefined;
      });

      httpsRedirect(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockRes.redirect).toHaveBeenCalledWith(
        'https://example.com/secure-page'
      );
      expect(mockRes.status).not.toHaveBeenCalledWith(400);
    });

    it('should reject arbitrary port Host header (example.com:9999) with 400', () => {
      mockReq.url = '/secure-page';
      (mockReq.header as jest.Mock).mockImplementation((name: string) => {
        if (name === 'x-forwarded-proto') return 'http';
        if (name === 'host') return 'example.com:9999';
        return undefined;
      });

      httpsRedirect(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockRes.redirect).not.toHaveBeenCalled();
      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('should reject userinfo Host header (evil.com@example.com) with 400', () => {
      mockReq.url = '/secure-page';
      (mockReq.header as jest.Mock).mockImplementation((name: string) => {
        if (name === 'x-forwarded-proto') return 'http';
        if (name === 'host') return 'evil.com@example.com';
        return undefined;
      });

      httpsRedirect(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockRes.redirect).not.toHaveBeenCalled();
      expect(mockRes.status).toHaveBeenCalledWith(400);
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('should normalize IPv6 host literal with default port ([::1]:80 -> https://[::1]/secure-page)', () => {
      process.env.ALLOWED_HOSTS = '[::1]';
      mockReq.url = '/secure-page';
      (mockReq.header as jest.Mock).mockImplementation((name: string) => {
        if (name === 'x-forwarded-proto') return 'http';
        if (name === 'host') return '[::1]:80';
        return undefined;
      });

      httpsRedirect(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockRes.redirect).toHaveBeenCalledWith(
        'https://[::1]/secure-page'
      );
      expect(mockRes.status).not.toHaveBeenCalledWith(400);
    });
  });

  describe('parseCorsOrigins', () => {
    it('trims whitespace around comma-separated origins and drops empty entries', () => {
      expect(typeof parseCorsOrigins).toBe('function');
      expect(
        parseCorsOrigins(
          '  https://app.thumpiks.com , , https://staging.thumpiks.com  ,   '
        )
      ).toEqual(['https://app.thumpiks.com', 'https://staging.thumpiks.com']);
    });

    it('returns empty array when input is undefined or blank', () => {
      expect(parseCorsOrigins(undefined)).toEqual([]);
      expect(parseCorsOrigins('   ,  ')).toEqual([]);
    });
  });

  describe('securityLogger', () => {
    beforeEach(() => {
      (mockReq.get as jest.Mock).mockReturnValue('Mozilla/5.0');
      mockReq.ip = '192.168.1.100';
      mockReq.url = '/api/test';
      mockReq.method = 'POST';
    });

    it('should detect directory traversal attempts', () => {
      mockReq.query = { file: '../../../etc/passwd' };

      securityLogger(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(logger.warn).toHaveBeenCalledWith(
        'Suspicious request detected',
        expect.objectContaining({
          ip: '192.168.1.100',
          userAgent: 'Mozilla/5.0',
          url: '/api/test',
          method: 'POST',
        })
      );
      expect(mockNext).toHaveBeenCalled();
    });

    it('should detect XSS attempts', () => {
      mockReq.body = { content: '<script>alert("xss")</script>' };

      securityLogger(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(logger.warn).toHaveBeenCalledWith(
        'Suspicious request detected',
        expect.any(Object)
      );
      expect(mockNext).toHaveBeenCalled();
    });

    it('should detect SQL injection attempts', () => {
      mockReq.body = { username: "admin' UNION SELECT * FROM users--" };

      securityLogger(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(logger.warn).toHaveBeenCalledWith(
        'Suspicious request detected',
        expect.any(Object)
      );
      expect(mockNext).toHaveBeenCalled();
    });

    it('should detect eval injection attempts', () => {
      mockReq.body = { code: 'eval(malicious_code)' };

      securityLogger(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(logger.warn).toHaveBeenCalledWith(
        'Suspicious request detected',
        expect.any(Object)
      );
      expect(mockNext).toHaveBeenCalled();
    });

    it('should detect cookie theft attempts', () => {
      mockReq.body = { script: 'document.cookie' };

      securityLogger(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(logger.warn).toHaveBeenCalledWith(
        'Suspicious request detected',
        expect.any(Object)
      );
      expect(mockNext).toHaveBeenCalled();
    });

    it('should log authentication attempts', () => {
      mockReq.url = '/auth/login';

      securityLogger(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(logger.info).toHaveBeenCalledWith(
        'Authentication attempt',
        expect.objectContaining({
          ip: '192.168.1.100',
          userAgent: 'Mozilla/5.0',
          url: '/auth/login',
          method: 'POST',
        })
      );
      expect(mockNext).toHaveBeenCalled();
    });

    it('should log register attempts', () => {
      mockReq.url = '/register';

      securityLogger(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(logger.info).toHaveBeenCalledWith(
        'Authentication attempt',
        expect.any(Object)
      );
      expect(mockNext).toHaveBeenCalled();
    });

    it('should not log warnings for safe requests', () => {
      mockReq.body = { username: 'john', password: 'safe123' };
      mockReq.query = { page: '1' };

      securityLogger(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(logger.warn).not.toHaveBeenCalled();
      expect(mockNext).toHaveBeenCalled();
    });

    it('should handle missing IP address', () => {
      const reqWithoutIp = {
        ...mockReq,
        ip: undefined,
        connection: { remoteAddress: undefined },
      };

      securityLogger(
        reqWithoutIp as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockNext).toHaveBeenCalled();
      // Should use 'Unknown' as fallback
    });

    it('should handle missing User-Agent', () => {
      (mockReq.get as jest.Mock).mockReturnValue(undefined);

      securityLogger(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockNext).toHaveBeenCalled();
      // Should use 'Unknown' as fallback
    });
  });

  describe('requestSizeLimit', () => {
    it('should allow requests within size limit', () => {
      mockReq.headers = { 'content-length': '1000' };

      requestSizeLimit(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockNext).toHaveBeenCalled();
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    it('should reject requests exceeding size limit', () => {
      mockReq.headers = { 'content-length': '20000000' }; // 20MB
      mockReq.ip = '192.168.1.1';
      mockReq.url = '/upload';

      requestSizeLimit(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockRes.status).toHaveBeenCalledWith(413);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: 'Request entity too large',
        maxSize: '10485760 bytes',
      });
      expect(logger.warn).toHaveBeenCalledWith(
        'Request size exceeded',
        expect.objectContaining({
          ip: '192.168.1.1',
          contentLength: 20000000,
          maxSize: 10485760,
          url: '/upload',
        })
      );
      expect(mockNext).not.toHaveBeenCalled();
    });

    it('should allow requests without content-length header', () => {
      mockReq.headers = {};

      requestSizeLimit(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockNext).toHaveBeenCalled();
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    it('should respect custom MAX_FILE_SIZE env variable', () => {
      process.env.MAX_FILE_SIZE = '5000000'; // 5MB
      mockReq.headers = { 'content-length': '6000000' }; // 6MB

      requestSizeLimit(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockRes.status).toHaveBeenCalledWith(413);
      expect(mockRes.json).toHaveBeenCalledWith({
        error: 'Request entity too large',
        maxSize: '5000000 bytes',
      });

      delete process.env.MAX_FILE_SIZE;
    });

    it('should handle exactly at limit', () => {
      mockReq.headers = { 'content-length': '10485760' }; // Exactly 10MB

      requestSizeLimit(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockNext).toHaveBeenCalled();
      expect(mockRes.status).not.toHaveBeenCalled();
    });

    it('should handle one byte over limit', () => {
      mockReq.headers = { 'content-length': '10485761' }; // 1 byte over 10MB

      requestSizeLimit(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockRes.status).toHaveBeenCalledWith(413);
      expect(mockNext).not.toHaveBeenCalled();
    });
  });

  describe('apiVersioning', () => {
    it('should add API version header', () => {
      apiVersioning(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockRes.set).toHaveBeenCalledWith('X-API-Version', '1.0.0');
      expect(mockNext).toHaveBeenCalled();
    });

    it('should not set X-Powered-By header', () => {
      apiVersioning(
        mockReq as Request,
        mockRes as unknown as Response,
        mockNext
      );

      expect(mockRes.set).not.toHaveBeenCalledWith(
        'X-Powered-By',
        expect.anything()
      );
      expect(mockRes.set).toHaveBeenCalledTimes(1);
      expect(mockNext).toHaveBeenCalled();
    });
  });

  describe('createGeneralRateLimit / createAuthRateLimit fallbacks', () => {
    const invokeLimiter = (
      limiter: (req: Request, res: Response, next: NextFunction) => void,
      ip: string
    ): Promise<{ headers: Record<string, string> }> =>
      new Promise((resolve, reject) => {
        const headers: Record<string, string> = {};
        const req = {
          ip,
          headers: {},
          url: '/test',
          method: 'GET',
          get: jest.fn(),
        } as unknown as Request;
        const res = {
          statusCode: 200,
          set: jest.fn((key: string, value: string) => {
            headers[key] = value;
          }),
          on: jest.fn(),
          status: jest.fn().mockReturnThis(),
          json: jest.fn().mockImplementation(body => {
            reject(new Error(`Unexpected response: ${JSON.stringify(body)}`));
          }),
        } as unknown as Response;

        limiter(req, res, () => {
          resolve({ headers });
        });
      });

    it.each([
      ['NaN', Number.NaN, Number.NaN],
      ['zero', 0, 0],
      ['fractional below 1', 0.5, 0],
      ['negative', -10, -5000],
      ['positive Infinity', Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
      ['negative Infinity', Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY],
    ])(
      'createGeneralRateLimit falls back to PROD_RATE_LIMIT_DEFAULTS for %s values without throwing',
      async (_label, maxRequests, windowMs) => {
        const limiter = createGeneralRateLimit({ maxRequests, windowMs });
        const { headers } = await invokeLimiter(limiter, '198.51.100.10');

        expect(headers['RateLimit-Limit']).toBe(
          String(PROD_RATE_LIMIT_DEFAULTS.maxRequests)
        );
        expect(headers['X-RateLimit-Limit']).toBe(
          String(PROD_RATE_LIMIT_DEFAULTS.maxRequests)
        );
        const resetSec = Number(headers['RateLimit-Reset']);
        expect(resetSec).toBeGreaterThan(60);
        expect(resetSec).toBeLessThanOrEqual(
          PROD_RATE_LIMIT_DEFAULTS.windowMs / 1000
        );
      }
    );

    it.each([
      ['NaN', Number.NaN, Number.NaN],
      ['zero', 0, 0],
      ['fractional below 1', 0.5, 0],
      ['negative', -3, -1000],
      ['positive Infinity', Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
      ['negative Infinity', Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY],
    ])(
      'createAuthRateLimit falls back to PROD_RATE_LIMIT_DEFAULTS for %s values without throwing',
      async (_label, authMaxAttempts, authWindowMs) => {
        const limiter = createAuthRateLimit({ authMaxAttempts, authWindowMs });
        const { headers } = await invokeLimiter(limiter, '198.51.100.11');

        expect(headers['RateLimit-Limit']).toBe(
          String(PROD_RATE_LIMIT_DEFAULTS.authMaxAttempts)
        );
        expect(headers['X-RateLimit-Limit']).toBe(
          String(PROD_RATE_LIMIT_DEFAULTS.authMaxAttempts)
        );
        const resetSec = Number(headers['RateLimit-Reset']);
        expect(resetSec).toBeGreaterThan(60);
        expect(resetSec).toBeLessThanOrEqual(
          PROD_RATE_LIMIT_DEFAULTS.authWindowMs / 1000
        );
      }
    );

    it('floors fractional positive points and ceils sub-second positive windowMs', async () => {
      const general = createGeneralRateLimit({
        maxRequests: 42.9,
        windowMs: 1500,
      });
      const auth = createAuthRateLimit({
        authMaxAttempts: 7.8,
        authWindowMs: 2200,
      });

      const generalResult = await invokeLimiter(general, '198.51.100.12');
      const authResult = await invokeLimiter(auth, '198.51.100.13');

      expect(generalResult.headers['RateLimit-Limit']).toBe('42');
      expect(Number(generalResult.headers['RateLimit-Reset'])).toBeGreaterThan(
        0
      );
      expect(
        Number(generalResult.headers['RateLimit-Reset'])
      ).toBeLessThanOrEqual(2);

      expect(authResult.headers['RateLimit-Limit']).toBe('7');
      expect(Number(authResult.headers['RateLimit-Reset'])).toBeGreaterThan(0);
      expect(Number(authResult.headers['RateLimit-Reset'])).toBeLessThanOrEqual(
        3
      );
    });

    it('standalone exports ignore BYPASS_RATE_LIMIT=true and stray env overrides at import time', async () => {
      const originalBypass = process.env.BYPASS_RATE_LIMIT;
      const originalMax = process.env.RATE_LIMIT_MAX_REQUESTS;
      const originalAuthMax = process.env.AUTH_RATE_LIMIT_MAX_ATTEMPTS;

      process.env.BYPASS_RATE_LIMIT = 'true';
      process.env.RATE_LIMIT_MAX_REQUESTS = '1';
      process.env.AUTH_RATE_LIMIT_MAX_ATTEMPTS = '1';

      try {
        let isolated: typeof import('../security.middleware');
        jest.isolateModules(() => {
          isolated = require('../security.middleware');
        });
        const genRes = await invokeLimiter(
          isolated!.generalRateLimit,
          '198.51.100.14'
        );
        const authRes = await invokeLimiter(
          isolated!.authRateLimit,
          '198.51.100.15'
        );

        expect(genRes.headers['RateLimit-Limit']).toBe(
          String(PROD_RATE_LIMIT_DEFAULTS.maxRequests)
        );
        expect(authRes.headers['RateLimit-Limit']).toBe(
          String(PROD_RATE_LIMIT_DEFAULTS.authMaxAttempts)
        );
      } finally {
        if (originalBypass === undefined) delete process.env.BYPASS_RATE_LIMIT;
        else process.env.BYPASS_RATE_LIMIT = originalBypass;
        if (originalMax === undefined)
          delete process.env.RATE_LIMIT_MAX_REQUESTS;
        else process.env.RATE_LIMIT_MAX_REQUESTS = originalMax;
        if (originalAuthMax === undefined)
          delete process.env.AUTH_RATE_LIMIT_MAX_ATTEMPTS;
        else process.env.AUTH_RATE_LIMIT_MAX_ATTEMPTS = originalAuthMax;
      }
    });
  });

  describe('createLimiter Redis inMemoryBlockOnConsumed policy', () => {
    const captureRedisLimiterOptions = (config: {
      points: number;
      duration: number;
      keyPrefix: string;
      message: string;
      keyGenerator: (req: Request) => string;
      skipSuccessfulRequests?: boolean;
      logLabel: string;
    }): Record<string, unknown> => {
      const originalNodeEnv = process.env.NODE_ENV;
      const originalJestWorkerId = process.env.JEST_WORKER_ID;
      const capturedOptions: Record<string, unknown>[] = [];

      delete process.env.NODE_ENV;
      delete process.env.JEST_WORKER_ID;

      try {
        jest.isolateModules(() => {
          jest.doMock('ioredis', () => ({
            __esModule: true,
            default: jest.fn().mockImplementation(() => ({
              on: jest.fn(),
              status: 'ready',
              disconnect: jest.fn(),
              quit: jest.fn().mockResolvedValue('OK'),
            })),
          }));
          jest.doMock('rate-limiter-flexible', () => ({
            RateLimiterMemory: jest.fn().mockImplementation(() => ({
              consume: jest.fn(),
              reward: jest.fn(),
            })),
            RateLimiterRedis: jest
              .fn()
              .mockImplementation((opts: Record<string, unknown>) => {
                capturedOptions.push(opts);
                return {
                  consume: jest.fn(),
                  reward: jest.fn(),
                };
              }),
          }));

          const isolated =
            require('../security.middleware') as typeof import('../security.middleware');
          capturedOptions.length = 0;
          isolated.createLimiter(config);
        });
      } finally {
        jest.dontMock('ioredis');
        jest.dontMock('rate-limiter-flexible');
        if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
        else process.env.NODE_ENV = originalNodeEnv;
        if (originalJestWorkerId === undefined)
          delete process.env.JEST_WORKER_ID;
        else process.env.JEST_WORKER_ID = originalJestWorkerId;
      }

      if (capturedOptions.length !== 1 || !capturedOptions[0]) {
        throw new Error(
          `Expected exactly 1 RateLimiterRedis instantiation, got ${capturedOptions.length}`
        );
      }
      return capturedOptions[0];
    };

    const baseConfig = {
      points: 5,
      duration: 60,
      keyPrefix: 'rl:test-policy',
      message: 'Too many requests',
      keyGenerator: (req: Request) => req.ip || 'unknown',
      logLabel: 'test-policy',
    };

    it('omits inMemoryBlockOnConsumed when skipSuccessfulRequests is true', () => {
      const opts = captureRedisLimiterOptions({
        ...baseConfig,
        skipSuccessfulRequests: true,
      });

      expect(opts).not.toHaveProperty('inMemoryBlockOnConsumed');
    });

    it('sets inMemoryBlockOnConsumed to points + 1 when skipSuccessfulRequests is omitted', () => {
      const opts = captureRedisLimiterOptions(baseConfig);

      expect(opts.inMemoryBlockOnConsumed).toBe(baseConfig.points + 1);
    });

    it('sets inMemoryBlockOnConsumed to points + 1 when skipSuccessfulRequests is false', () => {
      const opts = captureRedisLimiterOptions({
        ...baseConfig,
        skipSuccessfulRequests: false,
      });

      expect(opts.inMemoryBlockOnConsumed).toBe(baseConfig.points + 1);
    });
  });

  describe('GENERAL_RATE_LIMIT_EXEMPT_EXACT_PATHS telemetry exemption', () => {
    it('exempts exact case-insensitive telemetry endpoints while rate-limiting /api/telemetry/other and /api/telemetry-other', async () => {
      expect(GENERAL_RATE_LIMIT_EXEMPT_PREFIXES).not.toContain(
        '/api/telemetry'
      );
      expect(GENERAL_RATE_LIMIT_EXEMPT_EXACT_PATHS).toEqual([
        '/api/telemetry/client-events',
        '/api/telemetry/summary',
      ]);

      const limiter = createLayeredApiRateLimit({
        windowSeconds: 60,
        readPerMin: 1,
        writePerMin: 1,
        anonPerMin: 1,
        ipCeilingPerMin: 1,
      });

      const run = (path: string) =>
        new Promise<{ nextCalled: boolean; status?: number }>(resolve => {
          const req = {
            method: 'POST',
            originalUrl: path,
            url: path,
            headers: {},
            ip: '198.51.100.200',
            get: jest.fn(),
          } as unknown as Request;
          const res = {
            statusCode: 200,
            set: jest.fn(),
            on: jest.fn(),
            status: jest.fn().mockImplementation((code: number) => {
              resolve({ nextCalled: false, status: code });
              return res;
            }),
            json: jest.fn().mockReturnThis(),
          } as unknown as Response;
          limiter(req, res, () => resolve({ nextCalled: true }));
        });

      // Exact telemetry endpoints (including mixed case & trailing slash) are exempt
      expect(await run('/api/telemetry/client-events')).toEqual({
        nextCalled: true,
      });
      expect(await run('/API/Telemetry/Client-Events/')).toEqual({
        nextCalled: true,
      });
      expect(await run('/api/telemetry/summary')).toEqual({ nextCalled: true });
      expect(await run('/API/TELEMETRY/SUMMARY/')).toEqual({
        nextCalled: true,
      });

      // Unknown /api/telemetry subroutes and lookalikes are NOT exempt
      expect(await run('/api/telemetry/other')).toEqual({ nextCalled: true });
      expect(await run('/api/telemetry/other')).toEqual({
        nextCalled: false,
        status: 429,
      });
      expect(await run('/api/telemetry-other')).toEqual({
        nextCalled: false,
        status: 429,
      });
    });
  });
});
