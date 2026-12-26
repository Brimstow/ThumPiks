/**
 * Security Service
 *
 * Provides security-related data (2FA status, sessions, login history)
 * Uses real data from database with MFA service integration
 */

import { getPrisma } from '../../utils/prisma-factory';
import { logger } from '../../utils/logger';
import { MFAService } from '../auth/mfa.service';

const prisma = getPrisma();

/**
 * 2FA status interface
 */
export interface TwoFactorStatus {
  enabled: boolean;
  method: '2fa' | 'sms' | 'email' | null;
  lastUpdated: Date | null;
}

/**
 * Active session interface
 */
export interface ActiveSession {
  id: string;
  device: string;
  location: string;
  ipAddress: string;
  lastActivity: Date;
  loginAt: Date;
  isCurrent: boolean;
}

/**
 * Login history entry
 */
export interface LoginHistoryEntry {
  id: string;
  ipAddress: string;
  userAgent: string;
  location: string;
  loginAt: Date;
  logoutAt: Date | null;
  success: boolean;
}

/**
 * Get 2FA status for user
 * Returns real data from MFA service
 */
export async function get2FAStatus(userId: string): Promise<TwoFactorStatus> {
  try {
    const mfaStatus = await MFAService.getMFAStatus(userId);
    return {
      enabled: mfaStatus.enabled,
      method: mfaStatus.enabled ? '2fa' : null,
      lastUpdated: null, // MFA service doesn't track lastUpdated yet
    };
  } catch (error) {
    logger.error('Failed to get 2FA status', error as Error, { userId });
    return {
      enabled: false,
      method: null,
      lastUpdated: null,
    };
  }
}

/**
 * Get active sessions for user
 * Returns real data from UserSession table (empty array if none; rethrows on DB error)
 */
export async function getActiveSessions(
  userId: string,
  currentSessionId?: string
): Promise<ActiveSession[]> {
  try {
    const sessions = await prisma.userSession.findMany({
      where: {
        userId,
        isActive: true,
        logoutAt: null,
      },
      orderBy: { lastActivity: 'desc' },
      take: 10,
    });

    return sessions.map(session => ({
      id: session.id,
      device: parseUserAgent(session.userAgent),
      location: session.ipAddress || 'Unknown',
      ipAddress: session.ipAddress || 'Unknown',
      lastActivity: session.lastActivity,
      loginAt: session.loginAt,
      isCurrent: session.sessionId === currentSessionId,
    }));
  } catch (error) {
    logger.error('Failed to fetch active sessions', error as Error, { userId });
    throw error;
  }
}

/**
 * Get login history for user
 * Returns real data from UserSession table (empty array if none; rethrows on DB error)
 */
export async function getLoginHistory(
  userId: string,
  limit = 20
): Promise<LoginHistoryEntry[]> {
  try {
    const sessions = await prisma.userSession.findMany({
      where: { userId },
      orderBy: { loginAt: 'desc' },
      take: limit,
    });

    return sessions.map(session => ({
      id: session.id,
      ipAddress: session.ipAddress || 'Unknown',
      userAgent: session.userAgent || 'Unknown',
      location: session.ipAddress || 'Unknown',
      loginAt: session.loginAt,
      logoutAt: session.logoutAt,
      success: true, // If it exists in DB, login was successful
    }));
  } catch (error) {
    logger.error('Failed to fetch login history', error as Error, { userId });
    throw error;
  }
}

/**
 * Terminate a session
 * Only affects real database, never mock data
 */
export async function terminateSession(
  sessionId: string,
  userId: string
): Promise<boolean> {
  try {
    const result = await prisma.userSession.updateMany({
      where: { id: sessionId, userId },
      data: {
        isActive: false,
        logoutAt: new Date(),
      },
    });

    if (result.count > 0) {
      logger.info('Session terminated', { sessionId, userId });
    }
    return result.count > 0;
  } catch (error) {
    logger.error('Failed to terminate session', error as Error, {
      sessionId,
      userId,
    });
    throw new Error('Failed to terminate session');
  }
}

/**
 * Parse user agent string to friendly device name
 */
function parseUserAgent(userAgent: string | null): string {
  if (!userAgent) return 'Unknown Device';

  const ua = userAgent.toLowerCase();

  // Browser detection
  let browser = 'Unknown Browser';
  if (ua.includes('chrome')) browser = 'Chrome';
  else if (ua.includes('firefox')) browser = 'Firefox';
  else if (ua.includes('safari')) browser = 'Safari';
  else if (ua.includes('edge')) browser = 'Edge';

  // OS detection
  let os = 'Unknown OS';
  if (ua.includes('windows')) os = 'Windows';
  else if (ua.includes('mac')) os = 'macOS';
  else if (ua.includes('linux')) os = 'Linux';
  else if (ua.includes('android')) os = 'Android';
  else if (ua.includes('iphone') || ua.includes('ipad')) os = 'iOS';

  return `${browser} on ${os}`;
}
