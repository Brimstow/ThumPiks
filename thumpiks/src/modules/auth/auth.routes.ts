import { Router, RequestHandler, Response, NextFunction } from 'express';
import passport from 'passport';
import {
  register,
  login,
  logout,
  verifyEmail,
  resendVerification,
  requestPasswordReset,
  resetPassword,
  refreshToken,
  suggestUsernames,
  checkUsername,
  updateDisplayPreference,
} from './auth.controller';
import {
  validateRequest,
  commonValidations,
} from '../../middleware/validation.middleware';
import { authenticate } from '../../middleware/auth.middleware';
import {
  createAuthRouteRateLimiters,
  type AuthRouteRateLimiters,
} from '../../middleware/security.middleware';
import type { RateLimitSettings } from '../../config/security.config';
import { AuthRequest } from '../../types/auth';
import { OAuthService } from './oauth.service';
import { setAuthCookies } from './auth-cookies.util';
import { isProductionLike, getClientUrl } from '../../utils/env';
import { logger } from '../../utils/logger';
import { EmailService } from '../email/email.service';
import { verifySvixSignature } from '../../utils/svix-webhook.util';

const noopMiddleware: RequestHandler = (_req, _res, next) => next();

const noopAuthLimiters: AuthRouteRateLimiters = {
  login: noopMiddleware,
  register: noopMiddleware,
  verifyEmail: noopMiddleware,
  recovery: noopMiddleware,
  refresh: noopMiddleware,
  logout: noopMiddleware,
  oauth: noopMiddleware,
  usernameCheck: noopMiddleware,
};

/**
 * Shared OAuth callback handler — eliminates duplication between providers.
 */
function oauthCallbackHandler(provider: string) {
  return async (req: AuthRequest, res: Response, _next: NextFunction) => {
    try {
      if (!req.user) {
        return res.redirect(`${getClientUrl()}/login?error=oauth_no_user`);
      }

      const result = await OAuthService.generateTokensForOAuthUser(
        req.user as unknown as Parameters<
          typeof OAuthService.generateTokensForOAuthUser
        >[0]
      );

      setAuthCookies(res, {
        accessToken: result.accessToken,
        refreshToken: result.refreshToken,
      });

      logger.info('OAuth login successful', {
        userId: result.user.id,
        provider,
        email: result.user.email,
      });

      res.redirect(`${getClientUrl()}/dashboard?oauth=1`);
    } catch (error) {
      logger.error('OAuth callback error', error as Error);
      res.redirect(`${getClientUrl()}/login?error=oauth_callback_error`);
    }
  };
}

/**
 * Create the `/api/auth` router with optional isolated per-route rate limiters.
 * Webhooks (`/webhooks/resend`) are intentionally exempt from auth rate limits
 * and rely on Svix HMAC signature verification.
 */
export function createAuthRoutes(
  rateLimitConfig?: Pick<RateLimitSettings, 'authMaxAttempts' | 'authWindowMs'>
): Router {
  const router = Router();
  const limiters = rateLimitConfig
    ? createAuthRouteRateLimiters(rateLimitConfig)
    : noopAuthLimiters;

  /**
   * POST /api/auth/register
   * Register a new user with username, email, name, and password
   */
  router.post(
    '/register',
    limiters.register,
    validateRequest({
      body: [
        {
          field: 'username',
          required: true,
          type: 'string',
          minLength: 3,
          maxLength: 30,
        },
        commonValidations.email,
        {
          field: 'name',
          required: true,
          type: 'string',
          minLength: 1,
          maxLength: 100,
          sanitize: true,
          custom: (value: unknown) => {
            // Reject if contains HTML tags after sanitization check
            const htmlPattern = /<[^>]*>/g;
            if (typeof value === 'string' && htmlPattern.test(value)) {
              return 'Name cannot contain HTML tags or scripts';
            }
            return true;
          },
        },
        commonValidations.password,
      ],
    }),
    register
  );

  /**
   * POST /api/auth/login
   * Login with username or email
   */
  router.post(
    '/login',
    limiters.login,
    validateRequest({
      body: [
        { field: 'identifier', required: false, type: 'string' }, // Username or email
        { field: 'email', required: false, type: 'string' }, // Backward compatibility
        commonValidations.password,
      ],
    }),
    login
  );

  /**
   * POST /api/auth/logout
   * Logout user by revoking session (if verifiable) and clearing cookies
   */
  router.post('/logout', limiters.logout, logout as unknown as RequestHandler);

  /**
   * GET /api/auth/verify-email/:token
   * Verify email with token
   */
  router.get('/verify-email/:token', limiters.verifyEmail, verifyEmail);

  /**
   * POST /api/auth/resend-verification
   * Resend verification email
   */
  router.post(
    '/resend-verification',
    limiters.recovery,
    validateRequest({
      body: [commonValidations.email],
    }),
    resendVerification
  );

  /**
   * POST /api/auth/request-password-reset
   * Request password reset email
   */
  router.post(
    '/request-password-reset',
    limiters.recovery,
    validateRequest({
      body: [commonValidations.email],
    }),
    requestPasswordReset
  );

  /**
   * POST /api/auth/reset-password
   * Reset password with token
   */
  router.post(
    '/reset-password',
    limiters.recovery,
    validateRequest({
      body: [
        { field: 'token', required: true, type: 'string', minLength: 1 },
        { field: 'newPassword', required: true, type: 'string', minLength: 8 },
      ],
    }),
    resetPassword
  );

  /**
   * POST /api/auth/refresh-token
   * Refresh access token
   */
  router.post(
    '/refresh-token',
    limiters.refresh,
    validateRequest({
      body: [
        {
          field: 'refreshToken',
          required: false,
          type: 'string',
          minLength: 1,
        },
      ],
    }),
    refreshToken as unknown as RequestHandler
  );

  /**
   * POST /api/auth/suggest-usernames
   * Generate username suggestions based on name and email
   */
  router.post(
    '/suggest-usernames',
    limiters.usernameCheck,
    validateRequest({
      body: [
        {
          field: 'fullName',
          required: true,
          type: 'string',
          minLength: 1,
          maxLength: 100,
          sanitize: true,
          custom: (value: unknown) => {
            const htmlPattern = /<[^>]*>/g;
            if (typeof value === 'string' && htmlPattern.test(value)) {
              return 'Name cannot contain HTML tags or scripts';
            }
            return true;
          },
        },
        commonValidations.email,
      ],
    }),
    suggestUsernames
  );

  /**
   * GET /api/auth/check-username/:username
   * Check if username is available
   */
  router.get(
    '/check-username/:username',
    limiters.usernameCheck,
    checkUsername
  );

  /**
   * PUT /api/auth/display-preference
   * Update user's display preference (requires authentication)
   */
  router.put(
    '/display-preference',
    authenticate,
    validateRequest({
      body: [
        {
          field: 'preference',
          required: true,
          type: 'string',
          whitelist: ['name', 'username'],
        },
      ],
    }),
    updateDisplayPreference as unknown as RequestHandler
  );

  // ===========================================================================
  // OAUTH ROUTES
  // ===========================================================================

  /**
   * GET /api/auth/google
   * Initiate Google OAuth login
   */
  router.get(
    '/google',
    limiters.oauth,
    passport.authenticate('google', {
      scope: ['profile', 'email'],
      session: false,
    })
  );

  /**
   * GET /api/auth/google/callback
   * Google OAuth callback - handles success/failure and sets cookies
   */
  router.get(
    '/google/callback',
    limiters.oauth,
    passport.authenticate('google', {
      session: false,
      failureRedirect: `${getClientUrl()}/login?error=oauth_failed`,
    }),
    oauthCallbackHandler('google') as RequestHandler
  );

  /**
   * GET /api/auth/github
   * Initiate GitHub OAuth login
   */
  router.get(
    '/github',
    limiters.oauth,
    passport.authenticate('github', {
      scope: ['user:email'],
      session: false,
    })
  );

  /**
   * GET /api/auth/github/callback
   * GitHub OAuth callback - handles success/failure and sets cookies
   */
  router.get(
    '/github/callback',
    limiters.oauth,
    passport.authenticate('github', {
      session: false,
      failureRedirect: `${getClientUrl()}/login?error=oauth_failed`,
    }),
    oauthCallbackHandler('github') as RequestHandler
  );

  /**
   * POST /api/auth/webhooks/resend
   * Handle Resend webhook events (bounces, deliveries, complaints)
   * Verified via Svix HMAC-SHA256 signature headers.
   * Intentionally exempt from auth rate limiters to avoid dropping provider retries.
   */
  router.post('/webhooks/resend', async (req, res) => {
    const webhookSecret = process.env.RESEND_WEBHOOK_SECRET;
    const allowUnsignedDev =
      !isProductionLike() &&
      process.env.ALLOW_UNSIGNED_RESEND_WEBHOOK === 'true';

    if (!webhookSecret) {
      if (!allowUnsignedDev) {
        logger.error(
          'RESEND_WEBHOOK_SECRET is not configured — rejecting webhook'
        );
        res.status(isProductionLike() ? 503 : 401).json({
          error: 'Webhook verification not configured',
        });
        return;
      }
      logger.warn(
        'ALLOW_UNSIGNED_RESEND_WEBHOOK=true in non-production — skipping verification'
      );
    } else {
      const rawBody = (req as { rawBody?: Buffer }).rawBody;
      const verification = verifySvixSignature({
        rawBody,
        headers: req.headers,
        secret: webhookSecret,
      });
      if (!verification.valid) {
        logger.warn('Rejected Resend webhook with invalid signature', {
          reason: verification.reason,
        });
        res.status(401).json({ error: 'Invalid webhook signature' });
        return;
      }
    }

    try {
      // Resend webhook payload structure: { type, created_at, data: { email_id, to, from, ... } }
      const { type, data } = req.body;
      const messageId = data?.email_id;
      const email = Array.isArray(data?.to) ? data.to[0] : data?.to;
      const reason = data?.reason;
      const bounceType = data?.bounce_type;

      logger.info('Received Resend webhook', {
        type,
        email,
        messageId,
      });

      await EmailService.handleWebhook({
        type,
        email,
        messageId,
        reason,
        bounceType,
      });

      // Always return 200 to acknowledge receipt
      res.status(200).json({ received: true });
    } catch (error) {
      logger.error('Error processing Resend webhook', error as Error);
      // Still return 200 to prevent Resend from retrying
      res.status(200).json({ received: true });
    }
  });

  return router;
}

export default createAuthRoutes();
