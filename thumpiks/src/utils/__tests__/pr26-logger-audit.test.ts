/**
 * PR #26 Part 1 Audit-Fix: Winston Container Logger Contracts
 */

describe('PR #26 Part 1 logger audit contracts', () => {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalJestWorkerId = process.env.JEST_WORKER_ID;

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
    if (originalJestWorkerId === undefined) {
      delete process.env.JEST_WORKER_ID;
    } else {
      process.env.JEST_WORKER_ID = originalJestWorkerId;
    }
    jest.restoreAllMocks();
  });

  it('calls winstonLogger.log with single-argument object form, preserving context.message as contextMessage without mutating caller context', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.JEST_WORKER_ID;

    const mockWinstonLog = jest.fn();
    let loggerModule!: typeof import('../logger');

    try {
      jest.isolateModules(() => {
        jest.doMock('winston', () => {
          const formatFn = Object.assign(() => ({}), {
            combine: jest.fn(() => ({})),
            timestamp: jest.fn(() => ({})),
            errors: jest.fn(() => ({})),
            json: jest.fn(() => ({})),
            colorize: jest.fn(() => ({})),
            simple: jest.fn(() => ({})),
          });
          const winstonMock = {
            format: formatFn,
            transports: { Console: jest.fn().mockImplementation(() => ({})) },
            createLogger: jest.fn(() => ({
              log: mockWinstonLog,
              add: jest.fn(),
              on: jest.fn(),
              once: jest.fn(),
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

        loggerModule = require('../logger');
      });
    } finally {
      jest.dontMock('winston');
    }

    const callerContext = { message: 'sub-detail', port: 8080 };
    loggerModule.logger.info('Server started', callerContext);

    expect(mockWinstonLog).toHaveBeenCalledTimes(1);
    expect(mockWinstonLog.mock.calls[0]).toHaveLength(1);
    expect(mockWinstonLog).toHaveBeenCalledWith(
      expect.objectContaining({
        level: 'info',
        message: 'Server started',
        contextMessage: 'sub-detail',
        port: 8080,
      })
    );
    expect(callerContext).toEqual({ message: 'sub-detail', port: 8080 });
  });

  it('flushLogger(50) returns immediately without calling end() when _writableState.finished is true even if writableFinished is undefined', async () => {
    process.env.NODE_ENV = 'production';
    delete process.env.JEST_WORKER_ID;

    const mockEnd = jest.fn();
    let flushLoggerFn!: (timeoutMs?: number) => Promise<void>;

    try {
      jest.isolateModules(() => {
        jest.doMock('winston', () => {
          const formatFn = Object.assign(() => ({}), {
            combine: jest.fn(() => ({})),
            timestamp: jest.fn(() => ({})),
            errors: jest.fn(() => ({})),
            json: jest.fn(() => ({})),
            colorize: jest.fn(() => ({})),
            simple: jest.fn(() => ({})),
          });
          const winstonMock = {
            format: formatFn,
            transports: { Console: jest.fn().mockImplementation(() => ({})) },
            createLogger: jest.fn(() => ({
              log: jest.fn(),
              add: jest.fn(),
              on: jest.fn(),
              once: jest.fn(),
              end: mockEnd,
              writableFinished: undefined,
              _writableState: { finished: true },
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

        flushLoggerFn = require('../logger').flushLogger;
      });
    } finally {
      jest.dontMock('winston');
    }

    const start = Date.now();
    await flushLoggerFn(50);
    const elapsedMs = Date.now() - start;

    expect(mockEnd).not.toHaveBeenCalled();
    expect(elapsedMs).toBeLessThan(35);
  });
});
