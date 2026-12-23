import {
  createUserSession,
  isUserSessionActive,
  rotateUserSession,
  revokeUserSession,
  SessionPrismaClient,
  SessionTransactionClient,
} from '../user-session.service';

interface MockSessionPrisma {
  prisma: SessionPrismaClient;
  userSession: {
    create: jest.Mock;
    findUnique: jest.Mock;
    updateMany: jest.Mock;
  };
  txUserSession: {
    create: jest.Mock;
    updateMany: jest.Mock;
  };
  transaction: jest.Mock;
}

function createMockPrisma(): MockSessionPrisma {
  const txUserSession = {
    create: jest.fn(),
    updateMany: jest.fn(),
  };
  const userSession = {
    create: jest.fn(),
    findUnique: jest.fn(),
    updateMany: jest.fn(),
  };
  const transaction = jest.fn(
    async <T>(fn: (tx: SessionTransactionClient) => Promise<T>): Promise<T> =>
      fn({ userSession: txUserSession })
  );

  return {
    prisma: {
      userSession,
      $transaction: transaction as SessionPrismaClient['$transaction'],
    },
    userSession,
    txUserSession,
    transaction,
  };
}

describe('user-session.service', () => {
  describe('createUserSession', () => {
    it('persists an active session with id === sessionId and explicit metadata', async () => {
      const { prisma, userSession } = createMockPrisma();
      userSession.create.mockResolvedValueOnce({
        id: 'sess-1',
        isActive: true,
      });

      await createUserSession(prisma, {
        userId: 'user-1',
        sessionId: 'sess-1',
        ipAddress: '198.51.100.10',
        userAgent: 'JestAgent/1.0',
      });

      expect(userSession.create).toHaveBeenCalledWith({
        data: {
          id: 'sess-1',
          userId: 'user-1',
          sessionId: 'sess-1',
          ipAddress: '198.51.100.10',
          userAgent: 'JestAgent/1.0',
          isActive: true,
        },
      });
    });

    it('defaults ipAddress and userAgent to null when omitted or undefined', async () => {
      const { prisma, userSession } = createMockPrisma();
      userSession.create.mockResolvedValueOnce({
        id: 'sess-2',
        isActive: true,
      });

      await createUserSession(prisma, {
        userId: 'user-1',
        sessionId: '  sess-2  ',
        ipAddress: undefined,
        userAgent: undefined,
      });

      expect(userSession.create).toHaveBeenCalledWith({
        data: {
          id: 'sess-2',
          userId: 'user-1',
          sessionId: 'sess-2',
          ipAddress: null,
          userAgent: null,
          isActive: true,
        },
      });
    });

    it.each(['', '   ', '\t\n'])(
      'rejects empty/whitespace sessionId (%j) without writing to DB',
      async badSessionId => {
        const { prisma, userSession } = createMockPrisma();

        await expect(
          createUserSession(prisma, {
            userId: 'user-1',
            sessionId: badSessionId,
          })
        ).rejects.toThrow(
          'Cannot create user session without a valid sessionId'
        );

        expect(userSession.create).not.toHaveBeenCalled();
      }
    );

    it('propagates DB errors (fail-closed)', async () => {
      const { prisma, userSession } = createMockPrisma();
      const dbError = new Error('DB connection lost');
      userSession.create.mockRejectedValueOnce(dbError);

      await expect(
        createUserSession(prisma, {
          userId: 'user-1',
          sessionId: 'sess-err',
        })
      ).rejects.toThrow(dbError);
    });
  });

  describe('isUserSessionActive', () => {
    it.each([null, undefined, '', '   ', '\n'])(
      'returns false without querying DB for %j',
      async badSessionId => {
        const { prisma, userSession } = createMockPrisma();

        await expect(isUserSessionActive(prisma, badSessionId)).resolves.toBe(
          false
        );
        expect(userSession.findUnique).not.toHaveBeenCalled();
      }
    );

    it('returns false when DB row is null (missing)', async () => {
      const { prisma, userSession } = createMockPrisma();
      userSession.findUnique.mockResolvedValueOnce(null);

      await expect(isUserSessionActive(prisma, 'sess-missing')).resolves.toBe(
        false
      );
      expect(userSession.findUnique).toHaveBeenCalledWith({
        where: { sessionId: 'sess-missing' },
        select: { isActive: true },
      });
    });

    it('returns false when DB row has isActive: false', async () => {
      const { prisma, userSession } = createMockPrisma();
      userSession.findUnique.mockResolvedValueOnce({ isActive: false });

      await expect(isUserSessionActive(prisma, 'sess-revoked')).resolves.toBe(
        false
      );
    });

    it('returns true only when DB row has isActive: true', async () => {
      const { prisma, userSession } = createMockPrisma();
      userSession.findUnique.mockResolvedValueOnce({ isActive: true });

      await expect(
        isUserSessionActive(prisma, '  sess-active  ')
      ).resolves.toBe(true);
      expect(userSession.findUnique).toHaveBeenCalledWith({
        where: { sessionId: 'sess-active' },
        select: { isActive: true },
      });
    });
  });

  describe('rotateUserSession', () => {
    it('atomically revokes old session and creates new session inside $transaction', async () => {
      const { prisma, userSession, txUserSession, transaction } =
        createMockPrisma();
      const callOrder: string[] = [];

      txUserSession.updateMany.mockImplementationOnce(async () => {
        callOrder.push('updateMany');
        return { count: 1 };
      });
      txUserSession.create.mockImplementationOnce(async () => {
        callOrder.push('create');
        return { id: 'sess-new', isActive: true };
      });

      await rotateUserSession(prisma, {
        userId: 'user-1',
        oldSessionId: 'sess-old',
        newSessionId: 'sess-new',
      });

      expect(transaction).toHaveBeenCalledTimes(1);
      expect(userSession.updateMany).not.toHaveBeenCalled();
      expect(userSession.create).not.toHaveBeenCalled();
      expect(callOrder).toEqual(['updateMany', 'create']);
      expect(txUserSession.updateMany).toHaveBeenCalledWith({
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
      expect(txUserSession.create).toHaveBeenCalledWith({
        data: {
          id: 'sess-new',
          userId: 'user-1',
          sessionId: 'sess-new',
          isActive: true,
        },
      });
    });

    it.each([
      { oldSessionId: '', newSessionId: 'sess-new' },
      { oldSessionId: '   ', newSessionId: 'sess-new' },
      { oldSessionId: 'sess-old', newSessionId: '' },
      { oldSessionId: 'sess-old', newSessionId: '   ' },
    ])(
      'rejects empty/whitespace session IDs (%j) without starting transaction',
      async ({ oldSessionId, newSessionId }) => {
        const { prisma, transaction } = createMockPrisma();

        await expect(
          rotateUserSession(prisma, {
            userId: 'user-1',
            oldSessionId,
            newSessionId,
          })
        ).rejects.toThrow('Invalid session rotation parameters');

        expect(transaction).not.toHaveBeenCalled();
      }
    );

    it('throws and does NOT call create when updateMany returns count: 0', async () => {
      const { prisma, txUserSession } = createMockPrisma();
      txUserSession.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        rotateUserSession(prisma, {
          userId: 'user-1',
          oldSessionId: 'sess-already-rotated',
          newSessionId: 'sess-new',
        })
      ).rejects.toThrow('Session has been revoked or already rotated');

      expect(txUserSession.create).not.toHaveBeenCalled();
    });

    it('propagates updateMany errors and skips create', async () => {
      const { prisma, txUserSession } = createMockPrisma();
      const updateErr = new Error('updateMany failed');
      txUserSession.updateMany.mockRejectedValueOnce(updateErr);

      await expect(
        rotateUserSession(prisma, {
          userId: 'user-1',
          oldSessionId: 'sess-old',
          newSessionId: 'sess-new',
        })
      ).rejects.toThrow(updateErr);

      expect(txUserSession.create).not.toHaveBeenCalled();
    });

    it('propagates create errors so the transaction rolls back', async () => {
      const { prisma, txUserSession } = createMockPrisma();
      const createErr = new Error('create failed');
      txUserSession.updateMany.mockResolvedValueOnce({ count: 1 });
      txUserSession.create.mockRejectedValueOnce(createErr);

      await expect(
        rotateUserSession(prisma, {
          userId: 'user-1',
          oldSessionId: 'sess-old',
          newSessionId: 'sess-new',
        })
      ).rejects.toThrow(createErr);
    });
  });

  describe('revokeUserSession', () => {
    it.each([null, undefined, '', '   '])(
      'returns { count: 0 } without querying DB for %j',
      async badSessionId => {
        const { prisma, userSession } = createMockPrisma();

        await expect(
          revokeUserSession(prisma, 'user-1', badSessionId)
        ).resolves.toEqual({ count: 0 });
        expect(userSession.updateMany).not.toHaveBeenCalled();
      }
    );

    it('marks active session inactive with logoutAt timestamp', async () => {
      const { prisma, userSession } = createMockPrisma();
      userSession.updateMany.mockResolvedValueOnce({ count: 1 });

      const result = await revokeUserSession(prisma, 'user-1', '  sess-1  ');

      expect(result).toEqual({ count: 1 });
      expect(userSession.updateMany).toHaveBeenCalledWith({
        where: {
          userId: 'user-1',
          sessionId: 'sess-1',
          isActive: true,
        },
        data: {
          isActive: false,
          logoutAt: expect.any(Date),
        },
      });
    });
  });
});
