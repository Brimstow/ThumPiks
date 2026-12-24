/**
 * User Session Lifecycle Service
 *
 * Single source of truth for persisting, verifying, rotating, and revoking
 * `UserSession` records. All operations are strictly fail-closed:
 * - Missing `sessionId` or missing DB row is treated as inactive/revoked.
 * - Persistence errors propagate rather than minting untracked JWTs.
 * - Refresh rotation revokes the old session and creates the new session
 *   inside a single atomic transaction (checking `count === 1`).
 */

import { UnauthorizedError } from '../../utils/errors';

export interface SessionRecordData {
  id: string;
  userId: string;
  sessionId: string;
  ipAddress?: string | null;
  userAgent?: string | null;
  isActive: boolean;
}

export interface SessionTransactionClient {
  userSession: {
    create: (args: { data: SessionRecordData }) => Promise<unknown>;
    updateMany: (args: {
      where: { userId: string; sessionId: string; isActive: boolean };
      data: { isActive: boolean; logoutAt: Date };
    }) => Promise<{ count: number }>;
  };
}

export interface SessionPrismaClient {
  userSession: SessionTransactionClient['userSession'] & {
    findUnique: (args: {
      where: { sessionId: string };
      select: { isActive: true };
    }) => Promise<{ isActive: boolean } | null>;
  };
  $transaction: <T>(
    fn: (tx: SessionTransactionClient) => Promise<T>
  ) => Promise<T>;
}

export interface CreateUserSessionParams {
  userId: string;
  sessionId: string;
  ipAddress?: string | null | undefined;
  userAgent?: string | null | undefined;
}

export interface RotateUserSessionParams {
  userId: string;
  oldSessionId: string;
  newSessionId: string;
}

/**
 * Persist a new active session record. Fails closed on missing sessionId or DB error.
 */
export async function createUserSession(
  prisma: SessionPrismaClient,
  params: CreateUserSessionParams
): Promise<void> {
  const sessionId = params.sessionId?.trim();
  if (!sessionId) {
    throw new Error('Cannot create user session without a valid sessionId');
  }

  await prisma.userSession.create({
    data: {
      id: sessionId,
      userId: params.userId,
      sessionId,
      ipAddress: params.ipAddress ?? null,
      userAgent: params.userAgent ?? null,
      isActive: true,
    },
  });
}

/**
 * Verify a session exists AND is marked active. Fails closed on missing
 * sessionId, missing DB row, or inactive row.
 */
export async function isUserSessionActive(
  prisma: SessionPrismaClient,
  sessionId?: string | null
): Promise<boolean> {
  const normalizedSessionId = sessionId?.trim();
  if (!normalizedSessionId) {
    return false;
  }

  const session = await prisma.userSession.findUnique({
    where: { sessionId: normalizedSessionId },
    select: { isActive: true },
  });

  return session?.isActive === true;
}

/**
 * Atomically revoke the old session (verifying `count === 1`) and create the
 * replacement session inside a single database transaction.
 * Guarantees old refresh tokens cannot survive failed rotation and rejects
 * concurrent replay attempts.
 */
export async function rotateUserSession(
  prisma: SessionPrismaClient,
  params: RotateUserSessionParams
): Promise<void> {
  const oldSessionId = params.oldSessionId?.trim();
  const newSessionId = params.newSessionId?.trim();
  if (!oldSessionId || !newSessionId) {
    throw new UnauthorizedError('Invalid session rotation parameters');
  }

  await prisma.$transaction(async tx => {
    const revoked = await tx.userSession.updateMany({
      where: {
        userId: params.userId,
        sessionId: oldSessionId,
        isActive: true,
      },
      data: {
        isActive: false,
        logoutAt: new Date(),
      },
    });

    if (revoked.count !== 1) {
      throw new UnauthorizedError(
        'Session has been revoked or already rotated'
      );
    }

    await tx.userSession.create({
      data: {
        id: newSessionId,
        userId: params.userId,
        sessionId: newSessionId,
        isActive: true,
      },
    });
  });
}

/**
 * Mark an active user session as revoked/logged out.
 */
export async function revokeUserSession(
  prisma: SessionPrismaClient,
  userId: string,
  sessionId?: string | null
): Promise<{ count: number }> {
  const normalizedSessionId = sessionId?.trim();
  if (!normalizedSessionId) {
    return { count: 0 };
  }

  return prisma.userSession.updateMany({
    where: {
      userId,
      sessionId: normalizedSessionId,
      isActive: true,
    },
    data: {
      isActive: false,
      logoutAt: new Date(),
    },
  });
}
