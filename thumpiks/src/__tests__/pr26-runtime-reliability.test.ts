/**
 * PR #26 Runtime Reliability Contracts:
 * - Container logger (no duplicate console output, no DailyRotateFile in prod, bounded idempotent flushLogger)
 * - SystemMonitoringService.stop() & .unref()'d intervals
 * - executeGracefulShutdown ordering & 25s safety timer
 * - Netlify build script / root netlify.toml / CI workflow / start.sh contracts
 * - getPublicCreditPacks() strips polarProductId
 */

import fs from 'fs';
import path from 'path';
import { getPublicCreditPacks } from '../modules/subscription/subscription.config';

const THUMPIKS_ROOT = path.resolve(__dirname, '../..');
const REPO_ROOT = path.resolve(THUMPIKS_ROOT, '..');

describe('PR #26 container logger contracts', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalJestWorkerId = process.env.JEST_WORKER_ID;
  const originalConsoleLog = console.log;
  const originalConsoleWarn = console.warn;
  const originalConsoleError = console.error;

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    if (originalJestWorkerId === undefined) {
      delete process.env.JEST_WORKER_ID;
    } else {
      process.env.JEST_WORKER_ID = originalJestWorkerId;
    }
    console.log = originalConsoleLog;
    console.warn = originalConsoleWarn;
    console.error = originalConsoleError;
  });

  it('does not write duplicate console.log/warn/error calls or attach DailyRotateFile in production mode', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.JEST_WORKER_ID;

    const consoleLogSpy = jest.fn();
    const consoleWarnSpy = jest.fn();
    const consoleErrorSpy = jest.fn();
    console.log = consoleLogSpy;
    console.warn = consoleWarnSpy;
    console.error = consoleErrorSpy;

    const mockDailyRotateFile = jest.fn().mockImplementation(() => ({
      on: jest.fn(),
      log: jest.fn(),
      close: jest.fn(),
    }));
    const mockWinstonLog = jest.fn();

    try {
      jest.isolateModules(() => {
        jest.doMock('winston-daily-rotate-file', () => ({
          __esModule: true,
          default: mockDailyRotateFile,
        }));
        jest.doMock('winston', () => {
          const formatFn = Object.assign(() => ({}), {
            combine: jest.fn(() => ({})),
            timestamp: jest.fn(() => ({})),
            errors: jest.fn(() => ({})),
            json: jest.fn(() => ({})),
            colorize: jest.fn(() => ({})),
            simple: jest.fn(() => ({})),
          });
          const actualConsole = jest.fn().mockImplementation(() => ({}));
          const winstonMock = {
            format: formatFn,
            transports: { Console: actualConsole },
            createLogger: jest.fn(() => ({
              log: mockWinstonLog,
              add: jest.fn(),
              on: jest.fn(),
              end: jest.fn(),
              exceptions: { handle: jest.fn() },
              rejections: { handle: jest.fn() },
            })),
          };
          return {
            __esModule: true,
            default: winstonMock,
            ...winstonMock,
          };
        });

        const { logger } = require('../utils/logger');
        logger.info('prod-info', { a: 1 });
        logger.warn('prod-warn', { a: 2 });
        logger.error('prod-error', new Error('boom'), { a: 3 });
      });
    } finally {
      jest.dontMock('winston-daily-rotate-file');
      jest.dontMock('winston');
    }

    expect(mockDailyRotateFile).not.toHaveBeenCalled();
    expect(mockWinstonLog).toHaveBeenCalledTimes(3);
    expect(consoleLogSpy).not.toHaveBeenCalled();
    expect(consoleWarnSpy).not.toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it('flushLogger(50) is idempotent and bounds hung transports/Axiom flush', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.JEST_WORKER_ID;
    process.env.AXIOM_TOKEN = 'test-axiom-token';

    let flushLoggerFn!: (timeoutMs?: number) => Promise<void>;
    try {
      jest.isolateModules(() => {
        jest.doMock('@axiomhq/winston', () => ({
          WinstonTransport: jest.fn().mockImplementation(() => ({
            flush: jest.fn(() => undefined), // Never calls callback
            on: jest.fn(),
            log: jest.fn(),
          })),
        }));
        jest.doMock('winston', () => {
          const formatFn = Object.assign(() => ({}), {
            combine: jest.fn(() => ({})),
            timestamp: jest.fn(() => ({})),
            errors: jest.fn(() => ({})),
            json: jest.fn(() => ({})),
            colorize: jest.fn(() => ({})),
            simple: jest.fn(() => ({})),
          });
          const mockLogger = {
            log: jest.fn(),
            add: jest.fn(),
            on: jest.fn(), // Never emits 'finish'
            end: jest.fn(),
            exceptions: { handle: jest.fn() },
            rejections: { handle: jest.fn() },
          };
          const winstonMock = {
            format: formatFn,
            transports: { Console: jest.fn() },
            createLogger: jest.fn(() => mockLogger),
          };
          return {
            __esModule: true,
            default: winstonMock,
            ...winstonMock,
          };
        });

        flushLoggerFn = require('../utils/logger').flushLogger;
      });
    } finally {
      jest.dontMock('@axiomhq/winston');
      jest.dontMock('winston');
    }

    delete process.env.AXIOM_TOKEN;

    const firstOutcome = await Promise.race([
      flushLoggerFn(50).then(() => 'RESOLVED'),
      new Promise<string>(resolve => setTimeout(() => resolve('HUNG'), 250)),
    ]);
    expect(firstOutcome).toBe('RESOLVED');

    const secondOutcome = await Promise.race([
      flushLoggerFn(50).then(() => 'RESOLVED'),
      new Promise<string>(resolve => setTimeout(() => resolve('HUNG'), 150)),
    ]);
    expect(secondOutcome).toBe('RESOLVED');
  });
});

describe('PR #26 SystemMonitoringService timer & Redis lifecycle contracts', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('unrefs both intervals on creation and clears both intervals + disconnects Redis on stop()', () => {
    const fakeTimers: Array<{ unref: jest.Mock; id: number }> = [];
    const setIntervalSpy = jest
      .spyOn(global, 'setInterval')
      .mockImplementation(() => {
        const timer = { unref: jest.fn(), id: fakeTimers.length + 1 };
        fakeTimers.push(timer);
        return timer as unknown as NodeJS.Timeout;
      });
    const clearIntervalSpy = jest
      .spyOn(global, 'clearInterval')
      .mockImplementation(() => undefined);

    const mockRedisDisconnect = jest.fn();
    let ServiceClass!: typeof import('../modules/admin/system-monitoring.service').SystemMonitoringService;

    try {
      jest.isolateModules(() => {
        jest.doMock('ioredis', () =>
          jest.fn().mockImplementation(() => ({
            on: jest.fn(),
            disconnect: mockRedisDisconnect,
          }))
        );
        jest.doMock('../config/redis.config', () => ({
          isRedisConfigured: jest.fn(() => true),
          getFailFastRedisOptions: jest.fn(
            (opts: Record<string, unknown>) => opts
          ),
        }));
        jest.doMock('../utils/prisma-factory', () => ({
          getPrisma: jest.fn(() => ({})),
        }));
        jest.doMock('../utils/logger', () => ({
          logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
        }));
        jest.doMock('../modules/admin/analytics.service', () => ({
          analyticsService: {},
        }));
        jest.doMock('../modules/admin/admin-auth.service', () => ({
          adminAuthService: {},
        }));

        ServiceClass =
          require('../modules/admin/system-monitoring.service').SystemMonitoringService;
      });
    } finally {
      jest.dontMock('ioredis');
      jest.dontMock('../config/redis.config');
      jest.dontMock('../utils/prisma-factory');
      jest.dontMock('../utils/logger');
      jest.dontMock('../modules/admin/analytics.service');
      jest.dontMock('../modules/admin/admin-auth.service');
    }

    // Instantiating creates module singleton (2 intervals) + explicit instance (2 intervals)
    const beforeCount = fakeTimers.length;
    const instance = new ServiceClass();
    const instanceTimers = fakeTimers.slice(beforeCount);

    expect(setIntervalSpy).toHaveBeenCalled();
    expect(instanceTimers).toHaveLength(2);
    expect(instanceTimers[0]!.unref).toHaveBeenCalledTimes(1);
    expect(instanceTimers[1]!.unref).toHaveBeenCalledTimes(1);

    instance.stop();

    expect(clearIntervalSpy).toHaveBeenCalledWith(instanceTimers[0]);
    expect(clearIntervalSpy).toHaveBeenCalledWith(instanceTimers[1]);
    expect(mockRedisDisconnect).toHaveBeenCalledTimes(1);
  });
});

describe('PR #26 executeGracefulShutdown contract', () => {
  afterAll(() => {
    try {
      const monitoringPath = require.resolve(
        '../modules/admin/system-monitoring.service'
      );
      if (require.cache[monitoringPath]) {
        require.cache[
          monitoringPath
        ]!.exports?.systemMonitoringService?.stop?.();
      }
    } catch {
      // ignore
    }
  });

  it('arms an unref safety timer, drains HTTP/SSE/monitoring/queues BEFORE disconnectPrisma, flushes logger, clears timer, and calls exit(0)', async () => {
    const serverModule = require('../server');
    expect(typeof serverModule.executeGracefulShutdown).toBe('function');

    const callOrder: string[] = [];
    const safetyTimer = { unref: jest.fn() } as unknown as NodeJS.Timeout;
    const setTimeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((
      fn: () => void,
      ms?: number
    ) => {
      if (ms === 25000 || ms === 25_000) {
        callOrder.push('safetyTimer:armed');
        return safetyTimer;
      }
      return { unref: jest.fn(), _fn: fn } as unknown as NodeJS.Timeout;
    }) as typeof setTimeout);
    const clearTimeoutSpy = jest
      .spyOn(global, 'clearTimeout')
      .mockImplementation((timer: unknown) => {
        if (timer === safetyTimer) {
          callOrder.push('safetyTimer:cleared');
        }
      });

    const mockServer = {
      close: jest.fn((cb: () => void) => {
        callOrder.push('http:close');
        cb();
      }),
      closeIdleConnections: jest.fn(() => {
        callOrder.push('http:closeIdle');
      }),
      closeAllConnections: jest.fn(() => {
        callOrder.push('http:closeAll');
      }),
    };

    const mockExit = jest.fn(() => {
      callOrder.push('exit:0');
    });

    await serverModule.executeGracefulShutdown('SIGTERM', {
      server: mockServer,
      shutdownSse: () => callOrder.push('sse:shutdown'),
      stopMonitoring: () => callOrder.push('monitoring:stop'),
      stopDigest: () => callOrder.push('digest:stop'),
      abortBackfill: () => callOrder.push('backfill:abort'),
      shutdownReplicateQueue: async () => {
        callOrder.push('replicateQueue:shutdown');
      },
      shutdownAiQueue: async () => {
        callOrder.push('aiQueue:shutdown');
      },
      disconnectEmail: async () => {
        callOrder.push('email:disconnect');
      },
      closeRateLimitRedis: async () => {
        callOrder.push('rateLimitRedis:close');
      },
      cleanupCache: () => callOrder.push('cache:cleanup'),
      disconnectCache: async () => {
        callOrder.push('cache:disconnect');
      },
      disconnectPrisma: async () => {
        callOrder.push('prisma:disconnect');
      },
      flushLogger: async () => {
        callOrder.push('logger:flush');
      },
      exit: mockExit,
    });

    setTimeoutSpy.mockRestore();
    clearTimeoutSpy.mockRestore();

    expect(safetyTimer.unref as jest.Mock).toHaveBeenCalledTimes(1);
    expect(callOrder).toContain('safetyTimer:armed');
    expect(callOrder).toContain('safetyTimer:cleared');

    const prismaIdx = callOrder.indexOf('prisma:disconnect');
    expect(prismaIdx).toBeGreaterThan(callOrder.indexOf('http:close'));
    expect(prismaIdx).toBeGreaterThan(callOrder.indexOf('sse:shutdown'));
    expect(prismaIdx).toBeGreaterThan(callOrder.indexOf('monitoring:stop'));
    expect(prismaIdx).toBeGreaterThan(
      callOrder.indexOf('replicateQueue:shutdown')
    );
    expect(prismaIdx).toBeGreaterThan(callOrder.indexOf('aiQueue:shutdown'));

    const flushIdx = callOrder.indexOf('logger:flush');
    expect(flushIdx).toBeGreaterThan(prismaIdx);
    expect(callOrder.indexOf('exit:0')).toBeGreaterThan(flushIdx);
    expect(mockExit).toHaveBeenCalledWith(0);
  });

  it('handles boot-time SIGTERM when deps.server is null and still drains queues/downstream/logger and calls exit(0)', async () => {
    const { executeGracefulShutdown } = require('../server');
    const calls: string[] = [];
    const mockExit = jest.fn(() => calls.push('exit:0'));

    await executeGracefulShutdown('SIGTERM', {
      server: null,
      shutdownSse: () => calls.push('sse:shutdown'),
      stopMonitoring: () => calls.push('monitoring:stop'),
      stopDigest: () => calls.push('digest:stop'),
      abortBackfill: () => calls.push('backfill:abort'),
      shutdownReplicateQueue: async () => {
        calls.push('replicateQueue:shutdown');
      },
      shutdownAiQueue: async () => {
        calls.push('aiQueue:shutdown');
      },
      disconnectEmail: async () => {
        calls.push('email:disconnect');
      },
      closeRateLimitRedis: async () => {
        calls.push('rateLimitRedis:close');
      },
      cleanupCache: () => calls.push('cache:cleanup'),
      disconnectCache: async () => {
        calls.push('cache:disconnect');
      },
      disconnectPrisma: async () => {
        calls.push('prisma:disconnect');
      },
      flushLogger: async () => {
        calls.push('logger:flush');
      },
      exit: mockExit,
    });

    expect(calls).toContain('replicateQueue:shutdown');
    expect(calls).toContain('aiQueue:shutdown');
    expect(calls).toContain('prisma:disconnect');
    expect(calls).toContain('logger:flush');
    expect(mockExit).toHaveBeenCalledWith(0);
  });

  it('runs queue shutdowns in parallel (both invoked before either resolves)', async () => {
    const { executeGracefulShutdown } = require('../server');
    let replicateStarted = false;
    let aiStarted = false;
    let releaseQueues!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseQueues = resolve;
    });

    const mockServer = {
      close: (cb: () => void) => cb(),
      closeIdleConnections: jest.fn(),
      closeAllConnections: jest.fn(),
    };

    const shutdownPromise = executeGracefulShutdown('SIGTERM', {
      server: mockServer,
      shutdownSse: jest.fn(),
      stopMonitoring: jest.fn(),
      stopDigest: jest.fn(),
      abortBackfill: jest.fn(),
      shutdownReplicateQueue: async () => {
        replicateStarted = true;
        await gate;
      },
      shutdownAiQueue: async () => {
        aiStarted = true;
        await gate;
      },
      disconnectEmail: async () => undefined,
      closeRateLimitRedis: async () => undefined,
      cleanupCache: jest.fn(),
      disconnectCache: async () => undefined,
      disconnectPrisma: async () => undefined,
      flushLogger: async () => undefined,
      exit: jest.fn(),
    });

    await new Promise(resolve => setTimeout(resolve, 25));
    const bothStartedInParallel = replicateStarted && aiStarted;
    releaseQueues();
    await shutdownPromise;

    expect(bothStartedInParallel).toBe(true);
  });

  it('runs downstream disconnects (email, rateLimitRedis, cache, prisma) in parallel (all invoked before any resolves)', async () => {
    const { executeGracefulShutdown } = require('../server');
    const started: string[] = [];
    let releaseDownstream!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseDownstream = resolve;
    });

    const mockServer = {
      close: (cb: () => void) => cb(),
      closeIdleConnections: jest.fn(),
      closeAllConnections: jest.fn(),
    };

    const shutdownPromise = executeGracefulShutdown('SIGTERM', {
      server: mockServer,
      shutdownSse: jest.fn(),
      stopMonitoring: jest.fn(),
      stopDigest: jest.fn(),
      abortBackfill: jest.fn(),
      shutdownReplicateQueue: async () => undefined,
      shutdownAiQueue: async () => undefined,
      disconnectEmail: async () => {
        started.push('email');
        await gate;
      },
      closeRateLimitRedis: async () => {
        started.push('rateLimitRedis');
        await gate;
      },
      cleanupCache: jest.fn(),
      disconnectCache: async () => {
        started.push('cache');
        await gate;
      },
      disconnectPrisma: async () => {
        started.push('prisma');
        await gate;
      },
      flushLogger: async () => undefined,
      exit: jest.fn(),
    });

    await new Promise(resolve => setTimeout(resolve, 25));
    const snapshot = [...started];
    releaseDownstream();
    await shutdownPromise;

    expect(snapshot).toEqual(
      expect.arrayContaining(['email', 'rateLimitRedis', 'cache', 'prisma'])
    );
  });
});

describe('PR #26 deployment & CI config contracts', () => {
  it('netlify-build.sh uses LF endings and emits /api/*, /admin/* (no !), and /* in exact order', () => {
    const scriptPath = path.join(
      THUMPIKS_ROOT,
      'client',
      'scripts',
      'netlify-build.sh'
    );
    const content = fs.readFileSync(scriptPath, 'utf8');

    expect(content).not.toContain('\r\n');

    const apiIdx = content.indexOf('/api/*');
    const adminIdx = content.indexOf('/admin/* /admin/index.html 200');
    const spaIdx = content.indexOf('/* /index.html 200');

    expect(apiIdx).toBeGreaterThan(-1);
    expect(adminIdx).toBeGreaterThan(apiIdx);
    expect(spaIdx).toBeGreaterThan(adminIdx);
    expect(content).not.toContain('/admin/* /admin/index.html 200!');
  });

  it('root netlify.toml only defines [build] with base = "thumpiks/client" and does not duplicate contexts/headers/redirects', () => {
    const netlifyTomlPath = path.join(REPO_ROOT, 'netlify.toml');
    const content = fs.readFileSync(netlifyTomlPath, 'utf8');

    expect(content).toContain('[build]');
    expect(content).toContain('base = "thumpiks/client"');
    expect(content).not.toContain('[context.');
    expect(content).not.toContain('[[headers]]');
    expect(content).not.toContain('[[redirects]]');
  });

  it('.github/workflows/ci.yml backend job runs npx tsc --noEmit and npx eslint "src/**/*.ts" --quiet', () => {
    const ciPath = path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml');
    const content = fs.readFileSync(ciPath, 'utf8');

    expect(content).toContain('npx tsc --noEmit');
    expect(content).toContain('npx eslint "src/**/*.ts" --quiet');
  });

  it('thumpiks/start.sh does not reference stale railway.json', () => {
    const startShPath = path.join(THUMPIKS_ROOT, 'start.sh');
    const content = fs.readFileSync(startShPath, 'utf8');

    expect(content).not.toContain('railway.json');
  });
});

describe('PR #26 getPublicCreditPacks contract', () => {
  it('omits polarProductId from every pack while preserving id, name, credits, and price', () => {
    const packs = getPublicCreditPacks();

    expect(Array.isArray(packs)).toBe(true);
    expect(packs.length).toBeGreaterThan(0);

    for (const pack of packs) {
      expect(pack).not.toHaveProperty('polarProductId');
      expect(typeof pack.id).toBe('string');
      expect(typeof pack.name).toBe('string');
      expect(typeof pack.credits).toBe('number');
      expect(typeof pack.price).toBe('number');
    }
  });
});
