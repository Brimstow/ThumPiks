import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { AuthRequest } from '../../types/auth';
import { AuthService } from './auth.service';
import { passwordResetService } from './password-reset.service';
import { logger } from '../../utils/logger';
import { isDevelopmentEnv } from '../../utils/env';
import { getTrustedClientIp } from '../../middleware/security.middleware';
import { setAuthCookies, clearAuthCookies } from './auth-cookies.util';
import {
  ValidationError,
  ConflictError,
  UnauthorizedError,
} from '../../utils/errors';

const authService = new AuthService();

/**
 * Register a new user
 * POST /api/auth/register
 * Body: { username, email, name, password }
 */
export const register = async (req: Request, res: Response) => {
  try {
    const { username, email, name, password } = req.body;

    // Validate required fields
    if (!username || !email || !name || !password) {
      return res.status(400).json({
        error: 'Username, email, name, and password are required',
      });
    }

    const result = await authService.register(username, email, name, password);

    // Set HttpOnly auth cookies + non-HttpOnly UI session hint cookie
    setAuthCookies(res, {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
    });

    // Return user info without tokens in response body
    // Tokens are stored securely in HttpOnly cookies (set above)
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { accessToken, refreshToken, ...userResponse } = result;
    return res.status(201).json(userResponse);
  } catch (error: unknown) {
    logger.error(
      'Registration failed',
      error instanceof Error ? error : new Error(String(error)),
      {
        username: req.body.username,
        email: req.body.email,
        userAgent: req.get('User-Agent'),
      }
    );

    // Handle typed errors with appropriate status codes
    if (error instanceof ConflictError) {
      return res.status(409).json({
        error: error.message,
      });
    }

    if (error instanceof ValidationError) {
      return res.status(400).json({
        error: error.message,
      });
    }

    // Generic error for unexpected failures
    return res.status(500).json({
      error: 'Registration failed. Please try again.',
    });
  }
};

/**
 * Login with username or email
 * POST /api/auth/login
 * Body: { identifier, password } where identifier can be username or email
 */
export const login = async (req: Request, res: Response) => {
  try {
    const { identifier, email, password } = req.body;

    // Support both 'identifier' and 'email' fields for backward compatibility
    const loginIdentifier = identifier || email;

    if (!loginIdentifier || !password) {
      return res.status(400).json({
        error: 'Username/email and password are required',
      });
    }

    // Get client IP and user agent for session tracking (never trust raw X-Forwarded-For)
    const ipAddress = getTrustedClientIp(req);
    const userAgent = req.headers['user-agent'] || 'Unknown';

    const result = await authService.login(
      loginIdentifier,
      password,
      ipAddress,
      userAgent
    );

    // Set HttpOnly auth cookies + non-HttpOnly UI session hint cookie
    setAuthCookies(res, {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
    });

    // Return user info without tokens in response body
    // Tokens are stored securely in HttpOnly cookies (set above)
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { accessToken, refreshToken, ...userResponse } = result;
    return res.status(200).json(userResponse);
  } catch (error: unknown) {
    const errMessage = error instanceof Error ? error.message : String(error);
    const errStack = error instanceof Error ? error.stack : undefined;
    const errName = error instanceof Error ? error.name : undefined;

    logger.error(
      'Login failed',
      error instanceof Error ? error : new Error(String(error)),
      {
        identifier: req.body.identifier || req.body.email,
        userAgent: req.get('User-Agent'),
        errorMessage: errMessage,
        errorStack: errStack,
        errorName: errName,
      }
    );

    // Log to structured logger for Railway logs
    logger.error('Login error', error instanceof Error ? error : undefined, {
      identifier: req.body.identifier || req.body.email,
    });

    // Handle typed errors with appropriate status codes
    if (error instanceof UnauthorizedError) {
      return res.status(401).json({
        error: error.message,
      });
    }

    // Generic error for unexpected failures - include error message in development
    return res.status(500).json({
      error: 'Login failed. Please try again.',
      debug: isDevelopmentEnv() ? errMessage : undefined,
    });
  }
};

function verifyLogoutToken(
  token: string | undefined,
  secret: string | undefined
): { userId: string; sessionId: string } | null {
  if (!token || !secret) {
    return null;
  }
  try {
    const decoded = jwt.verify(token, secret, {
      algorithms: ['HS256'],
      ignoreExpiration: true,
    });
    if (
      decoded &&
      typeof decoded === 'object' &&
      typeof (decoded as Record<string, unknown>).userId === 'string' &&
      typeof (decoded as Record<string, unknown>).sessionId === 'string'
    ) {
      return {
        userId: (decoded as Record<string, unknown>).userId as string,
        sessionId: (decoded as Record<string, unknown>).sessionId as string,
      };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Logout user by revoking session (when cryptographically verifiable, even if expired)
 * and clearing authentication cookies. Returns 503 WITHOUT clearing cookies if
 * session revocation fails so the client can safely retry.
 * POST /api/auth/logout
 */
export const logout = async (req: AuthRequest, res: Response) => {
  try {
    let userId = req.user?.id;
    let sessionId = req.user?.sessionId;

    if (!userId || !sessionId) {
      const refreshTokenCookie = req.cookies?.refreshToken as
        | string
        | undefined;
      const fromRefresh = verifyLogoutToken(
        refreshTokenCookie,
        process.env.REFRESH_TOKEN_SECRET
      );
      if (fromRefresh) {
        userId = fromRefresh.userId;
        sessionId = fromRefresh.sessionId;
      } else {
        const authHeader = req.headers?.authorization;
        const accessToken =
          (req.cookies?.token as string | undefined) ||
          (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
            ? authHeader.slice(7).trim()
            : undefined);
        const fromAccess = verifyLogoutToken(
          accessToken,
          process.env.JWT_SECRET
        );
        if (fromAccess) {
          userId = fromAccess.userId;
          sessionId = fromAccess.sessionId;
        }
      }
    }

    if (userId && sessionId) {
      try {
        await authService.logout(userId, sessionId);
      } catch (serviceError: unknown) {
        logger.error(
          'Logout session revocation failed; preserving cookies for retry',
          serviceError instanceof Error
            ? serviceError
            : new Error(String(serviceError))
        );
        return res.status(503).json({
          success: false,
          code: 'SESSION_REVOCATION_FAILED',
          error: 'Failed to revoke session. Please try again.',
        });
      }
    }

    clearAuthCookies(res);
    return res.status(200).json({
      success: true,
      message: 'Logged out successfully',
    });
  } catch (error: unknown) {
    logger.error(
      'Logout error; proceeding to clear cookies',
      error instanceof Error ? error : new Error(String(error))
    );
    clearAuthCookies(res);
    return res.status(200).json({
      success: true,
      message: 'Logged out successfully',
    });
  }
};

/**
 * Verify email with token
 * GET /api/auth/verify-email/:token
 */
export const verifyEmail = async (req: Request, res: Response) => {
  try {
    const token = req.params.token as string;

    if (!token) {
      return res.status(400).json({
        error: 'Verification token is required',
      });
    }

    const result = await authService.verifyEmail(token);

    return res.status(200).json(result);
  } catch (error: unknown) {
    logger.error(
      'Email verification failed',
      error instanceof Error ? error : new Error(String(error)),
      {
        token: req.params.token,
      }
    );

    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('Invalid') || message.includes('expired')) {
      return res.status(400).json({
        error: message,
      });
    }

    return res.status(500).json({
      error: 'Email verification failed',
    });
  }
};

/**
 * Resend verification email
 * POST /api/auth/resend-verification
 * Body: { email }
 */
export const resendVerification = async (req: Request, res: Response) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({
        error: 'Email is required',
      });
    }

    const result = await authService.resendVerification(email);

    return res.status(200).json(result);
  } catch (error: unknown) {
    logger.error(
      'Resend verification failed',
      error instanceof Error ? error : new Error(String(error)),
      {
        email: req.body.email,
      }
    );

    const message = error instanceof Error ? error.message : String(error);
    if (message === 'Email is already verified') {
      return res.status(400).json({
        error: message,
      });
    }

    return res.status(500).json({
      error: 'Failed to resend verification email',
    });
  }
};

/**
 * Request password reset
 * POST /api/auth/request-password-reset
 * Body: { email }
 */
export const requestPasswordReset = async (req: Request, res: Response) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({
        error: 'Email is required',
      });
    }

    // Get client IP and user agent for rate limiting and audit logging (trusted IP only)
    const ipAddress = getTrustedClientIp(req);
    const userAgent = req.headers['user-agent'];

    const result = await passwordResetService.requestPasswordReset(
      email,
      ipAddress,
      userAgent
    );

    // Return appropriate status code for rate limiting
    if (result.rateLimited) {
      return res.status(429).json(result);
    }

    return res.status(200).json(result);
  } catch (error: unknown) {
    logger.error(
      'Password reset request failed',
      error instanceof Error ? error : new Error(String(error)),
      {
        email: req.body.email,
      }
    );

    return res.status(500).json({
      error: 'Password reset request failed',
    });
  }
};

/**
 * Reset password with token
 * POST /api/auth/reset-password
 * Body: { token, newPassword }
 */
export const resetPassword = async (req: Request, res: Response) => {
  try {
    const { token, newPassword } = req.body;

    if (!token) {
      return res.status(400).json({ error: 'Token is required' });
    }

    if (!newPassword) {
      return res.status(400).json({ error: 'New password is required' });
    }

    // Get client IP and user agent for audit logging (trusted IP only)
    const ipAddress = getTrustedClientIp(req);
    const userAgent = req.headers['user-agent'];

    const result = await passwordResetService.resetPassword(
      token,
      newPassword,
      ipAddress,
      userAgent
    );

    if (!result.success) {
      // Return specific error messages from the service
      return res.status(400).json({ error: result.message });
    }

    return res.status(200).json(result);
  } catch (error: unknown) {
    logger.error(
      'Password reset failed',
      error instanceof Error ? error : new Error(String(error))
    );

    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('Password')) {
      return res.status(400).json({
        error: message,
      });
    }

    return res.status(500).json({
      error: 'Password reset failed',
    });
  }
};

/**
 * Refresh access token
 * POST /api/auth/refresh-token
 * Body: { refreshToken }
 */
export const refreshToken = async (req: AuthRequest, res: Response) => {
  try {
    // Try to get refresh token from cookie first, then fallback to request body
    let refreshToken = req.cookies?.refreshToken;

    // Fallback to request body for backwards compatibility
    if (!refreshToken) {
      refreshToken = req.body.refreshToken;
    }

    if (!refreshToken) {
      clearAuthCookies(res);
      return res.status(400).json({
        error: 'Refresh token is required',
      });
    }

    const result = await authService.refreshToken(refreshToken);

    // Set rotated HttpOnly auth cookies + refresh UI session hint cookie
    setAuthCookies(res, {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
    });

    // Return user info without tokens in response body (HttpOnly cookies only)
    const userResponse = {
      user: result.user,
      sessionId: result.sessionId,
      expiresIn: result.expiresIn,
    };
    return res.status(200).json(userResponse);
  } catch (error: unknown) {
    logger.error(
      'Token refresh failed',
      error instanceof Error ? error : new Error(String(error))
    );

    if (error instanceof UnauthorizedError) {
      clearAuthCookies(res);
      return res.status(401).json({
        error: 'Invalid refresh token',
      });
    }

    // Preserve valid browser cookies on transient DB/infrastructure failures
    res.set('Retry-After', '5');
    return res.status(503).json({
      error:
        'Authentication service temporarily unavailable. Please try again.',
    });
  }
};

/**
 * Generate username suggestions
 * POST /api/auth/suggest-usernames
 * Body: { fullName, email }
 */
export const suggestUsernames = async (req: Request, res: Response) => {
  try {
    const { fullName, email } = req.body;

    if (!fullName || !email) {
      return res.status(400).json({
        error: 'Full name and email are required',
      });
    }

    const result = await authService.generateUsernameSuggestions(
      fullName,
      email
    );

    return res.status(200).json(result);
  } catch (error: unknown) {
    logger.error(
      'Username suggestion generation failed',
      error instanceof Error ? error : new Error(String(error))
    );

    return res.status(500).json({
      error: 'Failed to generate username suggestions',
    });
  }
};

/**
 * Check username availability
 * GET /api/auth/check-username/:username
 */
export const checkUsername = async (req: Request, res: Response) => {
  try {
    const username = req.params.username as string;

    if (!username) {
      return res.status(400).json({
        error: 'Username is required',
      });
    }

    const result = await authService.checkUsernameAvailability(username);

    return res.status(200).json(result);
  } catch (error: unknown) {
    logger.error(
      'Username availability check failed',
      error instanceof Error ? error : new Error(String(error))
    );

    return res.status(500).json({
      error: 'Failed to check username availability',
    });
  }
};

/**
 * Update display preference
 * PUT /api/auth/display-preference
 * Body: { preference } where preference is 'name' or 'username'
 * Requires authentication
 */
export const updateDisplayPreference = async (
  req: AuthRequest,
  res: Response
) => {
  try {
    const { preference } = req.body;
    const userId = req.user?.id; // Auth middleware sets req.user via AuthRequest

    if (!userId) {
      return res.status(401).json({
        error: 'Authentication required',
      });
    }

    if (!preference || !['name', 'username'].includes(preference)) {
      return res.status(400).json({
        error: 'Preference must be either "name" or "username"',
      });
    }

    const result = await authService.updateDisplayPreference(
      userId,
      preference
    );

    return res.status(200).json(result);
  } catch (error: unknown) {
    logger.error(
      'Display preference update failed',
      error instanceof Error ? error : new Error(String(error))
    );

    return res.status(500).json({
      error: 'Failed to update display preference',
    });
  }
};
