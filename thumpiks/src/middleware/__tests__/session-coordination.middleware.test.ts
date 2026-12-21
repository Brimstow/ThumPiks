import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

// ── Mocks (hoisted — prevent any real Redis connection) ──────────────

jest.mock('../../config/redis.config', () => ({
  isRedisConfigured: jest.fn(() => false),
  getFailFastRedisOptions: jest.fn(
    (overrides?: Record<string, unknown>) => overrides ?? {}
  ),
}));

jest.mock('ioredis', () => ({
  Redis: jest.fn(),
}));

jest.mock('../../utils/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

interface MockRedisClient {
  status: string;
  setex: jest.Mock;
  get: jest.Mock;
  del: jest.Mock;
  on: jest.Mock;
}

interface SessionPayload {
  userId: string;
  userType: 'admin' | 'user';
  permissions: string[];
  loginTime: number;
  lastActivity: number;
  sessionId: string;
}

type SessionCoordinatorModule =
  typeof import('../session-coordination.middleware');

describe('SessionCoordinator', () => {
  let suiteTempDir: string;
  let testTempDir: string;
  let cwdSpy: jest.SpyInstance;
  let SessionCoordinatorClass: SessionCoordinatorModule['SessionCoordinator'];
  let coordinator: InstanceType<SessionCoordinatorModule['SessionCoordinator']>;

  const makeSession = (
    sessionId: string,
    userId = 'user-1'
  ): SessionPayload => ({
    userId,
    userType: 'user',
    permissions: ['read'],
    loginTime: 1700000000000,
    lastActivity: 1700000001000,
    sessionId,
  });

  const makeMockRedis = (status: string): MockRedisClient => ({
    status,
    setex: jest.fn().mockResolvedValue('OK'),
    get: jest.fn().mockResolvedValue(null),
    del: jest.fn().mockResolvedValue(1),
    on: jest.fn(),
  });

  const attachRedis = (client: MockRedisClient | null): void => {
    (
      coordinator as unknown as { redisClient: MockRedisClient | null }
    ).redisClient = client;
  };

  const sessionFilePath = (sessionId: string): string =>
    path.join(testTempDir, 'temp', 'sessions', `${sessionId}.json`);

  const fileExists = async (filePath: string): Promise<boolean> => {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  };

  beforeAll(async () => {
    suiteTempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'thumpiks-session-suite-')
    );
    cwdSpy = jest.spyOn(process, 'cwd').mockReturnValue(suiteTempDir);
    const mod =
      require('../session-coordination.middleware') as SessionCoordinatorModule;
    SessionCoordinatorClass = mod.SessionCoordinator;
  });

  afterAll(async () => {
    await new Promise(resolve => setImmediate(resolve));
    cwdSpy.mockRestore();
    await fs.rm(suiteTempDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    testTempDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'thumpiks-session-test-')
    );
    cwdSpy.mockReturnValue(testTempDir);
    coordinator = new SessionCoordinatorClass();
    // Wait for async initializeStorage() mkdir/server-state writes to settle
    await new Promise(resolve => setTimeout(resolve, 20));
  });

  afterEach(async () => {
    await fs.rm(testTempDir, { recursive: true, force: true });
  });

  it('uses file storage and skips Redis when status is not "ready"', async () => {
    const mockRedis = makeMockRedis('connecting');
    attachRedis(mockRedis);
    const session = makeSession('sess-connecting');

    await coordinator.storeSession(session.sessionId, session);

    expect(mockRedis.setex).not.toHaveBeenCalled();
    expect(await fileExists(sessionFilePath(session.sessionId))).toBe(true);

    const loaded = await coordinator.getSession(session.sessionId);
    expect(mockRedis.get).not.toHaveBeenCalled();
    expect(loaded).toEqual(session);

    await coordinator.removeSession(session.sessionId);
    expect(mockRedis.del).not.toHaveBeenCalled();
    expect(await fileExists(sessionFilePath(session.sessionId))).toBe(false);
  });

  it('falls back to file storage when ready Redis setex throws', async () => {
    const mockRedis = makeMockRedis('ready');
    mockRedis.setex.mockRejectedValueOnce(new Error('READONLY'));
    attachRedis(mockRedis);
    const session = makeSession('sess-setex-fail');

    await coordinator.storeSession(session.sessionId, session);

    expect(mockRedis.setex).toHaveBeenCalledWith(
      `session:${session.sessionId}`,
      86400,
      JSON.stringify(session)
    );
    const raw = await fs.readFile(sessionFilePath(session.sessionId), 'utf8');
    expect(JSON.parse(raw)).toEqual(session);
  });

  it('falls back to file storage when ready Redis get throws', async () => {
    const session = makeSession('sess-get-fail');
    await fs.mkdir(path.dirname(sessionFilePath(session.sessionId)), {
      recursive: true,
    });
    await fs.writeFile(
      sessionFilePath(session.sessionId),
      JSON.stringify(session),
      'utf8'
    );

    const mockRedis = makeMockRedis('ready');
    mockRedis.get.mockRejectedValueOnce(new Error('ETIMEDOUT'));
    attachRedis(mockRedis);

    const loaded = await coordinator.getSession(session.sessionId);

    expect(mockRedis.get).toHaveBeenCalledWith(`session:${session.sessionId}`);
    expect(loaded).toEqual(session);
  });

  it('reads fallback file on ready Redis miss', async () => {
    const session = makeSession('sess-redis-miss');
    await fs.mkdir(path.dirname(sessionFilePath(session.sessionId)), {
      recursive: true,
    });
    await fs.writeFile(
      sessionFilePath(session.sessionId),
      JSON.stringify(session),
      'utf8'
    );

    const mockRedis = makeMockRedis('ready');
    mockRedis.get.mockResolvedValueOnce(null);
    attachRedis(mockRedis);

    const loaded = await coordinator.getSession(session.sessionId);

    expect(mockRedis.get).toHaveBeenCalledWith(`session:${session.sessionId}`);
    expect(loaded).toEqual(session);
  });

  it('unlinks stale fallback file when ready Redis setex succeeds', async () => {
    const session = makeSession('sess-stale-file');
    const filePath = sessionFilePath(session.sessionId);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(
      filePath,
      JSON.stringify(makeSession(session.sessionId, 'old-user')),
      'utf8'
    );
    expect(await fileExists(filePath)).toBe(true);

    const mockRedis = makeMockRedis('ready');
    attachRedis(mockRedis);

    await coordinator.storeSession(session.sessionId, session);

    expect(mockRedis.setex).toHaveBeenCalledWith(
      `session:${session.sessionId}`,
      86400,
      JSON.stringify(session)
    );
    expect(await fileExists(filePath)).toBe(false);
  });

  it('removes session from BOTH Redis and fallback file when ready', async () => {
    const session = makeSession('sess-remove-both');
    const filePath = sessionFilePath(session.sessionId);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, JSON.stringify(session), 'utf8');

    const mockRedis = makeMockRedis('ready');
    attachRedis(mockRedis);

    await coordinator.removeSession(session.sessionId);

    expect(mockRedis.del).toHaveBeenCalledWith(`session:${session.sessionId}`);
    expect(await fileExists(filePath)).toBe(false);
  });

  it('still deletes fallback file when ready Redis del throws', async () => {
    const session = makeSession('sess-remove-err');
    const filePath = sessionFilePath(session.sessionId);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, JSON.stringify(session), 'utf8');

    const mockRedis = makeMockRedis('ready');
    mockRedis.del.mockRejectedValueOnce(new Error('ERR connection lost'));
    attachRedis(mockRedis);

    await coordinator.removeSession(session.sessionId);

    expect(mockRedis.del).toHaveBeenCalledWith(`session:${session.sessionId}`);
    expect(await fileExists(filePath)).toBe(false);
  });
});
