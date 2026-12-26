/**
 * PR B Auth, Webhook, Rate-Limit & Trusted IP Hardening Tests
 */

import fs from 'fs';
import path from 'path';
import {
  WEBHOOK_EXEMPT_PREFIXES,
  resolveTrustedClientIp,
} from '../../../middleware/security.middleware';
import { AuthService } from '../auth.service';
import { EnhancedJWTService } from '../../../services/jwt.enhanced.service';
import { getPrisma } from '../../../utils/prisma-factory';

describe('PR B Auth, Rate-Limit & Webhook Hardening', () => {
  describe('WEBHOOK_EXEMPT_PREFIXES', () => {
    it('exempts Stripe /api/subscription/webhook from body mutation middleware', () => {
      expect(WEBHOOK_EXEMPT_PREFIXES).toContain('/api/subscription/webhook');
      expect(WEBHOOK_EXEMPT_PREFIXES).toContain('/api/polar');
    });
  });

  describe('resolveTrustedClientIp anti-spoofing', () => {
    it('ignores spoofed X-Forwarded-For and X-Real-IP without valid X-Proxy-Secret', () => {
      const req = {
        headers: {
          'x-forwarded-for': '1.2.3.4',
          'x-real-ip': '5.6.7.8',
          'x-client-ip': '9.9.9.9',
          'x-proxy-secret': 'wrong-secret',
        },
        ip: '203.0.113.10',
      };

      expect(resolveTrustedClientIp(req, 'real-secret')).toBe('203.0.113.10');
    });

    it('trusts X-Client-IP when X-Proxy-Secret matches in constant time', () => {
      const req = {
        headers: {
          'x-client-ip': '198.51.100.42, 10.0.0.1',
          'x-proxy-secret': 'real-secret',
        },
        ip: '203.0.113.10',
      };

      expect(resolveTrustedClientIp(req, 'real-secret')).toBe('198.51.100.42');
    });
  });

  describe('Route wiring assertions', () => {
    it('does not gate POST /api/auth/logout behind strict authenticate (H-1 cookie-expiry logout fix)', () => {
      const authRoutesSrc = fs.readFileSync(
        path.resolve(__dirname, '../auth.routes.ts'),
        'utf-8'
      );
      expect(authRoutesSrc).toMatch(
        /router\.post\(\s*'\/logout',\s*limiters\.logout,\s*logout/
      );
      expect(authRoutesSrc).not.toMatch(
        /router\.post\(\s*'\/logout',\s*limiters\.logout,\s*authenticate,/
      );
    });

    it('strips accessToken and refreshToken from /refresh-token JSON response', () => {
      const authControllerSrc = fs.readFileSync(
        path.resolve(__dirname, '../auth.controller.ts'),
        'utf-8'
      );
      expect(authControllerSrc).toMatch(
        /const userResponse = \{\s*user: result\.user,\s*sessionId: result\.sessionId,\s*expiresIn: result\.expiresIn,\s*\};/
      );
      expect(authControllerSrc).not.toMatch(
        /refreshToken[\s\S]{0,600}return res\.status\(200\)\.json\(result\);/
      );
    });

    it('mounts creditGenerationRateLimit on all 10 /ai/* POST routes', () => {
      const thumbRoutesSrc = fs.readFileSync(
        path.resolve(__dirname, '../../thumbnail/thumbnail.routes.ts'),
        'utf-8'
      );
      const aiPostRoutes = [
        '/ai/generate',
        '/ai/inpaint',
        '/ai/face-swap',
        '/ai/upscale',
        '/ai/remove-background',
        '/ai/enhance',
        '/ai/generate-text',
        '/ai/segment',
        '/ai/decompose',
        '/ai/expand',
      ];
      for (const route of aiPostRoutes) {
        const pattern = new RegExp(
          `router\\.post\\(\\s*'${route.replace('/', '\\/')}',\\s*creditGenerationRateLimit`
        );
        expect(thumbRoutesSrc).toMatch(pattern);
      }
    });

    it('Stripe webhook verifies signature using req.rawBody', () => {
      const subControllerSrc = fs.readFileSync(
        path.resolve(
          __dirname,
          '../../subscription/subscription.controller.ts'
        ),
        'utf-8'
      );
      expect(subControllerSrc).toContain(
        'stripe.webhooks.constructEvent(rawBody, sig, webhookSecret)'
      );
    });
  });

  describe('AuthService.refreshToken & logout session revocation', () => {
    it('rejects refreshToken when session is revoked', async () => {
      const prisma = getPrisma() as any;
      const origUserFind = prisma.user.findUnique;
      const origSessionFind = prisma.userSession?.findUnique;

      jest.spyOn(EnhancedJWTService, 'verifyRefreshToken').mockReturnValueOnce({
        userId: 'user-1',
        email: 'u@example.com',
        sessionId: 'sess-revoked',
        type: 'refresh',
      });
      prisma.user.findUnique = jest.fn().mockResolvedValueOnce({
        id: 'user-1',
        email: 'u@example.com',
        username: 'u',
        name: 'User',
        isVerified: true,
        isActive: true,
        displayPreference: 'name',
      });
      if (prisma.userSession) {
        prisma.userSession.findUnique = jest
          .fn()
          .mockResolvedValueOnce({ isActive: false });
      }

      try {
        const service = new AuthService();
        await expect(service.refreshToken('tok')).rejects.toThrow(
          'Invalid refresh token'
        );
      } finally {
        prisma.user.findUnique = origUserFind;
        if (prisma.userSession && origSessionFind) {
          prisma.userSession.findUnique = origSessionFind;
        }
      }
    });

    it('rejects refreshToken when UserSession row is missing (fail-closed)', async () => {
      const prisma = getPrisma() as any;
      const origUserFind = prisma.user.findUnique;
      const origSessionFind = prisma.userSession?.findUnique;
      const origTransaction = prisma.$transaction;

      jest.spyOn(EnhancedJWTService, 'verifyRefreshToken').mockReturnValueOnce({
        userId: 'user-1',
        email: 'u@example.com',
        sessionId: 'sess-missing',
        type: 'refresh',
      });
      prisma.user.findUnique = jest.fn().mockResolvedValueOnce({
        id: 'user-1',
        email: 'u@example.com',
        username: 'u',
        name: 'User',
        isVerified: true,
        isActive: true,
        displayPreference: 'name',
      });
      prisma.$transaction = jest.fn();
      if (prisma.userSession) {
        prisma.userSession.findUnique = jest.fn().mockResolvedValueOnce(null);
      }

      try {
        const service = new AuthService();
        await expect(service.refreshToken('tok')).rejects.toThrow(
          'Invalid refresh token'
        );
        expect(prisma.$transaction).not.toHaveBeenCalled();
      } finally {
        prisma.user.findUnique = origUserFind;
        prisma.$transaction = origTransaction;
        if (prisma.userSession && origSessionFind) {
          prisma.userSession.findUnique = origSessionFind;
        }
      }
    });

    it('atomically revokes old session before creating new session inside $transaction', async () => {
      const prisma = getPrisma() as any;
      const origUserFind = prisma.user.findUnique;
      const origSessionFind = prisma.userSession?.findUnique;
      const origTransaction = prisma.$transaction;

      const callOrder: string[] = [];
      const txUpdateMany = jest.fn(async () => {
        callOrder.push('updateMany');
        return { count: 1 };
      });
      const txCreate = jest.fn(async () => {
        callOrder.push('create');
        return { id: 'sess-new', isActive: true };
      });

      jest.spyOn(EnhancedJWTService, 'verifyRefreshToken').mockReturnValueOnce({
        userId: 'user-1',
        email: 'u@example.com',
        sessionId: 'sess-old',
        type: 'refresh',
      });
      jest.spyOn(EnhancedJWTService, 'createTokens').mockReturnValueOnce({
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        sessionId: 'sess-new',
        expiresIn: 900,
      });
      prisma.user.findUnique = jest.fn().mockResolvedValueOnce({
        id: 'user-1',
        email: 'u@example.com',
        username: 'u',
        name: 'User',
        isVerified: true,
        isActive: true,
        displayPreference: 'name',
      });
      if (prisma.userSession) {
        prisma.userSession.findUnique = jest
          .fn()
          .mockResolvedValueOnce({ isActive: true });
      }
      prisma.$transaction = jest.fn(async (fn: (tx: any) => Promise<any>) =>
        fn({ userSession: { updateMany: txUpdateMany, create: txCreate } })
      );

      try {
        const service = new AuthService();
        const result = await service.refreshToken('tok');

        expect(result.sessionId).toBe('sess-new');
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(callOrder).toEqual(['updateMany', 'create']);
        expect(txUpdateMany).toHaveBeenCalledWith({
          where: {
            userId: 'user-1',
            sessionId: 'sess-old',
            isActive: true,
          },
          data: {
            isActive: false,
            logoutAt: expect.any(Date),
          },
        });
        expect(txCreate).toHaveBeenCalledWith({
          data: {
            id: 'sess-new',
            userId: 'user-1',
            sessionId: 'sess-new',
            isActive: true,
          },
        });
      } finally {
        prisma.user.findUnique = origUserFind;
        prisma.$transaction = origTransaction;
        if (prisma.userSession && origSessionFind) {
          prisma.userSession.findUnique = origSessionFind;
        }
      }
    });

    it('rejects refreshToken when atomic rotation revoke returns count: 0', async () => {
      const prisma = getPrisma() as any;
      const origUserFind = prisma.user.findUnique;
      const origSessionFind = prisma.userSession?.findUnique;
      const origTransaction = prisma.$transaction;

      const txUpdateMany = jest.fn().mockResolvedValueOnce({ count: 0 });
      const txCreate = jest.fn();

      jest.spyOn(EnhancedJWTService, 'verifyRefreshToken').mockReturnValueOnce({
        userId: 'user-1',
        email: 'u@example.com',
        sessionId: 'sess-old',
        type: 'refresh',
      });
      jest.spyOn(EnhancedJWTService, 'createTokens').mockReturnValueOnce({
        accessToken: 'new-access',
        refreshToken: 'new-refresh',
        sessionId: 'sess-new',
        expiresIn: 900,
      });
      prisma.user.findUnique = jest.fn().mockResolvedValueOnce({
        id: 'user-1',
        email: 'u@example.com',
        username: 'u',
        name: 'User',
        isVerified: true,
        isActive: true,
        displayPreference: 'name',
      });
      if (prisma.userSession) {
        prisma.userSession.findUnique = jest
          .fn()
          .mockResolvedValueOnce({ isActive: true });
      }
      prisma.$transaction = jest.fn(async (fn: (tx: any) => Promise<any>) =>
        fn({ userSession: { updateMany: txUpdateMany, create: txCreate } })
      );

      try {
        const service = new AuthService();
        await expect(service.refreshToken('tok')).rejects.toThrow(
          'Invalid refresh token'
        );
        expect(txCreate).not.toHaveBeenCalled();
      } finally {
        prisma.user.findUnique = origUserFind;
        prisma.$transaction = origTransaction;
        if (prisma.userSession && origSessionFind) {
          prisma.userSession.findUnique = origSessionFind;
        }
      }
    });
  });
});
