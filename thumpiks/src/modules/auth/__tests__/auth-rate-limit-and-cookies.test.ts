// ── Mocks (hoisted) ─────────────────────────────────────────────────

const mockAuthServiceLogin = jest.fn();
const mockAuthServiceLogout = jest.fn();
const mockAuthServiceRefreshToken = jest.fn();
const mockAuthServiceRegister = jest.fn();
const mockAuthServiceVerifyEmail = jest.fn();
const mockAuthServiceResendVerification = jest.fn();
const mockAuthServiceSuggestUsernames = jest.fn();
const mockAuthServiceCheckUsername = jest.fn();
const mockAuthServiceUpdateDisplayPreference = jest.fn();

jest.mock('../auth.service', () => ({
  AuthService: jest.fn().mockImplementation(() => ({
    login: (...args: unknown[]) => mockAuthServiceLogin(...args),
    logout: (...args: unknown[]) => mockAuthServiceLogout(...args),
    refreshToken: (...args: unknown[]) => mockAuthServiceRefreshToken(...args),
    register: (...args: unknown[]) => mockAuthServiceRegister(...args),
    verifyEmail: (...args: unknown[]) => mockAuthServiceVerifyEmail(...args),
    resendVerification: (...args: unknown[]) =>
      mockAuthServiceResendVerification(...args),
    generateUsernameSuggestions: (...args: unknown[]) =>
      mockAuthServiceSuggestUsernames(...args),
    checkUsernameAvailability: (...args: unknown[]) =>
      mockAuthServiceCheckUsername(...args),
    updateDisplayPreference: (...args: unknown[]) =>
      mockAuthServiceUpdateDisplayPreference(...args),
  })),
}));

const mockRequestPasswordReset = jest.fn();
const mockResetPassword = jest.fn();

jest.mock('../password-reset.service', () => ({
  passwordResetService: {
    requestPasswordReset: (...args: unknown[]) =>
      mockRequestPasswordReset(...args),
    resetPassword: (...args: unknown[]) => mockResetPassword(...args),
  },
}));

const mockGenerateTokensForOAuthUser = jest.fn();

jest.mock('../oauth.service', () => ({
  OAuthService: {
    generateTokensForOAuthUser: (...args: unknown[]) =>
      mockGenerateTokensForOAuthUser(...args),
  },
}));

const mockEmailHandleWebhook = jest.fn();

jest.mock('../../email/email.service', () => ({
  EmailService: {
    handleWebhook: (...args: unknown[]) => mockEmailHandleWebhook(...args),
  },
}));

const mockVerifySvixSignature = jest.fn();

jest.mock('../../../utils/svix-webhook.util', () => ({
  verifySvixSignature: (...args: unknown[]) => mockVerifySvixSignature(...args),
}));

jest.mock('../../../middleware/auth.middleware', () => ({
  authenticate: (
    req: { user?: { id: string; sessionId: string } },
    _res: unknown,
    next: () => void
  ) => {
    req.user = { id: 'user-1', sessionId: 'session-1' };
    next();
  },
}));

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

// ── Imports ─────────────────────────────────────────────────────────

import express, { type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { createAuthRoutes } from '../auth.routes';
import {
  ACCESS_TOKEN_MAX_AGE_MS,
  REFRESH_TOKEN_MAX_AGE_MS,
  SESSION_HINT_COOKIE_NAME,
  clearAuthCookies,
  setAuthCookies,
} from '../auth-cookies.util';
import { UnauthorizedError } from '../../../utils/errors';

function createTestApp() {
  const app = express();
  app.use(
    express.json({
      verify: (req: Request & { rawBody?: Buffer }, _res, buf) => {
        req.rawBody = buf;
      },
    })
  );
  app.use(cookieParser());
  app.use(
    '/api/auth',
    createAuthRoutes({ authMaxAttempts: 2, authWindowMs: 60_000 })
  );
  return app;
}

function getSetCookies(headers: Record<string, unknown>): string[] {
  const header = headers['set-cookie'];
  if (Array.isArray(header)) {
    return header.filter((entry): entry is string => typeof entry === 'string');
  }
  if (typeof header === 'string') {
    return [header];
  }
  return [];
}

function createMockResponse() {
  const cookie = jest.fn();
  const clearCookie = jest.fn();
  return {
    res: { cookie, clearCookie } as unknown as Response,
    cookie,
    clearCookie,
  };
}

describe('Auth Route Rate Limit Isolation & Session Hint Cookies', () => {
  const validPassword = 'StrongP@ss1!';
  const savedResendSecret = process.env.RESEND_WEBHOOK_SECRET;
  const savedNodeEnv = process.env.NODE_ENV;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.RESEND_WEBHOOK_SECRET = 'whsec_test_resend_secret';
    mockAuthServiceLogin.mockRejectedValue(
      new UnauthorizedError('Invalid credentials')
    );
    mockAuthServiceRefreshToken.mockRejectedValue(
      new UnauthorizedError('Invalid refresh token')
    );
    mockAuthServiceVerifyEmail.mockRejectedValue(
      new Error('Invalid verification token')
    );
    mockAuthServiceLogout.mockResolvedValue({ success: true });
    mockRequestPasswordReset.mockResolvedValue({
      success: true,
      message: 'Password reset link sent if account exists',
    });
    mockVerifySvixSignature.mockReturnValue({
      valid: false,
      reason: 'No matching v1 signature',
    });
  });

  afterEach(() => {
    process.env.NODE_ENV = savedNodeEnv;
  });

  afterAll(() => {
    process.env.RESEND_WEBHOOK_SECRET = savedResendSecret;
    process.env.NODE_ENV = savedNodeEnv;
  });

  describe('Per-route rate limiter isolation', () => {
    it('does not burn the /login budget after 10 failed /refresh-token calls', async () => {
      const app = createTestApp();

      for (let i = 0; i < 10; i++) {
        const res = await request(app)
          .post('/api/auth/refresh-token')
          .set('Cookie', [`refreshToken=bad-token-${i}`])
          .send({});
        expect(res.status).toBe(401);
      }

      const login1 = await request(app)
        .post('/api/auth/login')
        .send({ identifier: 'user@example.com', password: validPassword });
      const login2 = await request(app)
        .post('/api/auth/login')
        .send({ identifier: 'user@example.com', password: validPassword });

      expect(login1.status).toBe(401);
      expect(login2.status).toBe(401);
    });

    it('limits /login on the 3rd failed attempt while keeping recovery and logout accessible', async () => {
      const app = createTestApp();

      const login1 = await request(app)
        .post('/api/auth/login')
        .send({ identifier: 'user@example.com', password: validPassword });
      const login2 = await request(app)
        .post('/api/auth/login')
        .send({ identifier: 'user@example.com', password: validPassword });
      const login3 = await request(app)
        .post('/api/auth/login')
        .send({ identifier: 'user@example.com', password: validPassword });

      expect(login1.status).toBe(401);
      expect(login2.status).toBe(401);
      expect(login3.status).toBe(429);

      const resetRes = await request(app)
        .post('/api/auth/request-password-reset')
        .send({ email: 'user@example.com' });
      const logoutRes = await request(app).post('/api/auth/logout').send({});

      expect(resetRes.status).toBe(200);
      expect(logoutRes.status).toBe(200);
    });

    it('limits GET /api/auth/verify-email/:token on the 16th request without burning the /login budget', async () => {
      const app = createTestApp();

      for (let i = 0; i < 15; i++) {
        const res = await request(app).get(
          `/api/auth/verify-email/bad-token-${i}`
        );
        expect(res.status).toBe(400);
      }

      const blockedRes = await request(app).get(
        '/api/auth/verify-email/bad-token-15'
      );
      expect(blockedRes.status).toBe(429);

      const login1 = await request(app)
        .post('/api/auth/login')
        .send({ identifier: 'user@example.com', password: validPassword });
      const login2 = await request(app)
        .post('/api/auth/login')
        .send({ identifier: 'user@example.com', password: validPassword });

      expect(login1.status).toBe(401);
      expect(login2.status).toBe(401);
    });

    it('exempts POST /api/auth/webhooks/resend from the 2-attempt login limiter', async () => {
      const app = createTestApp();

      for (let i = 0; i < 5; i++) {
        const res = await request(app)
          .post('/api/auth/webhooks/resend')
          .set('svix-id', `svix_${i}`)
          .set('svix-timestamp', String(Math.floor(Date.now() / 1000)))
          .set('svix-signature', 'v1,invalid')
          .send({ type: 'email.bounced', data: { email_id: `msg_${i}` } });

        expect(res.status).toBe(401);
      }

      expect(mockVerifySvixSignature).toHaveBeenCalledTimes(5);
      expect(mockEmailHandleWebhook).not.toHaveBeenCalled();
    });
  });

  describe('Auth cookies utility', () => {
    it('setAuthCookies sets HttpOnly token & refreshToken plus non-HttpOnly has_session=1', () => {
      process.env.NODE_ENV = 'test';
      const { res, cookie } = createMockResponse();

      setAuthCookies(res, {
        accessToken: 'access-abc',
        refreshToken: 'refresh-xyz',
      });

      expect(cookie).toHaveBeenCalledTimes(3);
      expect(cookie).toHaveBeenNthCalledWith(1, 'token', 'access-abc', {
        secure: false,
        sameSite: 'strict',
        httpOnly: true,
        maxAge: ACCESS_TOKEN_MAX_AGE_MS,
      });
      expect(cookie).toHaveBeenNthCalledWith(2, 'refreshToken', 'refresh-xyz', {
        secure: false,
        sameSite: 'strict',
        httpOnly: true,
        maxAge: REFRESH_TOKEN_MAX_AGE_MS,
      });
      expect(cookie).toHaveBeenNthCalledWith(3, SESSION_HINT_COOKIE_NAME, '1', {
        secure: false,
        sameSite: 'strict',
        httpOnly: false,
        path: '/',
        maxAge: REFRESH_TOKEN_MAX_AGE_MS,
      });
      expect(ACCESS_TOKEN_MAX_AGE_MS).toBe(15 * 60 * 1000);
      expect(REFRESH_TOKEN_MAX_AGE_MS).toBe(7 * 24 * 60 * 60 * 1000);
    });

    it('clearAuthCookies clears token, refreshToken, and has_session with matching options', () => {
      process.env.NODE_ENV = 'test';
      const { res, clearCookie } = createMockResponse();

      clearAuthCookies(res);

      expect(clearCookie).toHaveBeenCalledTimes(3);
      expect(clearCookie).toHaveBeenNthCalledWith(1, 'token', {
        secure: false,
        sameSite: 'strict',
        httpOnly: true,
      });
      expect(clearCookie).toHaveBeenNthCalledWith(2, 'refreshToken', {
        secure: false,
        sameSite: 'strict',
        httpOnly: true,
      });
      expect(clearCookie).toHaveBeenNthCalledWith(3, SESSION_HINT_COOKIE_NAME, {
        secure: false,
        sameSite: 'strict',
        httpOnly: false,
        path: '/',
      });
    });
  });

  describe('POST /api/auth/refresh-token clears has_session cookie on errors', () => {
    it('clears has_session via Set-Cookie when refresh token is missing (400)', async () => {
      const app = createTestApp();

      const res = await request(app)
        .post('/api/auth/refresh-token')
        .set('Cookie', ['has_session=1'])
        .send({});

      expect(res.status).toBe(400);
      const setCookies = getSetCookies(res.headers);
      const clearedHint = setCookies.find(c =>
        c.startsWith(`${SESSION_HINT_COOKIE_NAME}=;`)
      );
      expect(clearedHint).toBeDefined();
      expect(clearedHint).toContain('Path=/');
      expect(clearedHint).not.toMatch(/HttpOnly/i);
      expect(setCookies.some(c => c.startsWith('token=;'))).toBe(true);
      expect(setCookies.some(c => c.startsWith('refreshToken=;'))).toBe(true);
    });

    it('clears has_session via Set-Cookie when refresh token is invalid (401)', async () => {
      const app = createTestApp();

      const res = await request(app)
        .post('/api/auth/refresh-token')
        .set('Cookie', ['refreshToken=expired-token', 'has_session=1'])
        .send({});

      expect(res.status).toBe(401);
      const setCookies = getSetCookies(res.headers);
      const clearedHint = setCookies.find(c =>
        c.startsWith(`${SESSION_HINT_COOKIE_NAME}=;`)
      );
      expect(clearedHint).toBeDefined();
      expect(clearedHint).toContain('Path=/');
      expect(clearedHint).not.toMatch(/HttpOnly/i);
      expect(setCookies.some(c => c.startsWith('token=;'))).toBe(true);
      expect(setCookies.some(c => c.startsWith('refreshToken=;'))).toBe(true);
    });

    it('clears token, refreshToken, and has_session via Set-Cookie when authService throws UnauthorizedError', async () => {
      const app = createTestApp();
      mockAuthServiceRefreshToken.mockRejectedValueOnce(
        new UnauthorizedError('Invalid refresh token')
      );

      const res = await request(app)
        .post('/api/auth/refresh-token')
        .set('Cookie', [
          'token=old-access',
          'refreshToken=revoked-refresh',
          'has_session=1',
        ])
        .send({});

      expect(res.status).toBe(401);
      const setCookies = getSetCookies(res.headers);
      expect(setCookies.some(c => c.startsWith('token=;'))).toBe(true);
      expect(setCookies.some(c => c.startsWith('refreshToken=;'))).toBe(true);
      const clearedHint = setCookies.find(c =>
        c.startsWith(`${SESSION_HINT_COOKIE_NAME}=;`)
      );
      expect(clearedHint).toBeDefined();
      expect(clearedHint).toContain('Path=/');
      expect(clearedHint).not.toMatch(/HttpOnly/i);
    });

    it('responds 503 with Retry-After: 5 and preserves auth cookies on transient DB error', async () => {
      const app = createTestApp();
      mockAuthServiceRefreshToken.mockRejectedValueOnce(
        new Error("P1001: Can't reach database server")
      );

      const res = await request(app)
        .post('/api/auth/refresh-token')
        .set('Cookie', [
          'token=valid-access',
          'refreshToken=valid-refresh',
          'has_session=1',
        ])
        .send({});

      expect(res.status).toBe(503);
      expect(res.headers['retry-after']).toBe('5');
      const setCookies = getSetCookies(res.headers);
      expect(setCookies.some(c => c.startsWith('token=;'))).toBe(false);
      expect(setCookies.some(c => c.startsWith('refreshToken=;'))).toBe(false);
      expect(
        setCookies.some(c => c.startsWith(`${SESSION_HINT_COOKIE_NAME}=;`))
      ).toBe(false);
    });
  });
});
