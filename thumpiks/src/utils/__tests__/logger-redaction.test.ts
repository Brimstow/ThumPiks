/**
 * Verifies logger delegates secret redaction to secret-redactor.util
 * with redactEmails: false across message, context, error.message, and error.stack.
 */

describe('logger secret redaction integration', () => {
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

  it('redacts secrets in formatMessage output while keeping emails intact', () => {
    const { logger, redactApiKeys } =
      require('../logger') as typeof import('../logger');
    const spy = jest.spyOn(console, 'error').mockImplementation();

    const err = new Error(
      'boom with sk_live_secret12345 and alice@example.com'
    );
    err.stack =
      'Error: boom with fal_sk_123:secretpart\n    at fn (https://u:pw@host.com/cb?code=oauth99)';

    logger.error('Failed with tpk_live_1234567890 and alice@example.com', err, {
      detail: 'Bearer super-secret-token-xyz',
      note: 'code=INVALID_TIER',
      blob: 'blob:https://app.thumpiks.com/11111111-2222-3333-4444-555555555555',
    });

    expect(spy).toHaveBeenCalledTimes(1);
    const out = spy.mock.calls[0]![0] as string;
    expect(out).not.toContain('tpk_live_1234567890');
    expect(out).not.toContain('sk_live_secret12345');
    expect(out).not.toContain('secretpart');
    expect(out).not.toContain('super-secret-token-xyz');
    expect(out).not.toContain('oauth99');
    expect(out).not.toContain('u:pw@');
    expect(out).not.toContain('11111111-2222-3333-4444-555555555555');
    expect(out).toContain('[REDACTED_API_KEY]');
    expect(out).toContain('[REDACTED_BLOB_URL]');
    expect(out).toContain('code=INVALID_TIER');
    expect(out).toContain('alice@example.com');

    // Backward-compatible export
    expect(redactApiKeys('Authorization: Bearer tpk_test_abcdefgh')).toContain(
      '[REDACTED_API_KEY]'
    );
  });

  it('redacts secrets in Winston structured log payloads (message, context, error.message, error.stack)', () => {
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

    const err = new Error('err gsk_secretGroqKey');
    err.stack = 'Error: err r8_secretReplicate\n    at hf_secretToken';
    loggerModule.logger.error(
      'msg polar_oat_secretPolar bob@example.com',
      err,
      {
        svg: 'data:image/svg+xml,<svg><text>secretSvg</text></svg>',
        jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.secretSig',
      }
    );

    expect(mockWinstonLog).toHaveBeenCalledTimes(1);
    const payload = mockWinstonLog.mock.calls[0]![0] as {
      message: string;
      svg: string;
      jwt: string;
      error: { message: string; stack?: string };
    };
    expect(payload.message).not.toContain('secretPolar');
    expect(payload.message).toContain('bob@example.com');
    expect(payload.svg).toBe('[REDACTED_DATA_URI]');
    expect(payload.jwt).toBe('[REDACTED_JWT]');
    expect(payload.error.message).not.toContain('secretGroqKey');
    expect(payload.error.stack).not.toContain('secretReplicate');
    expect(payload.error.stack).not.toContain('hf_secretToken');
  });

  it('redacts each field once per log call and preserves tail stack frames via head+tail truncation', () => {
    const secretRedactor =
      require('../secret-redactor.util') as typeof import('../secret-redactor.util');
    const spyRedact = jest.spyOn(secretRedactor, 'redactSecretString');
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation();

    const { logger } = require('../logger') as typeof import('../logger');
    const longStack = `Error: boom\n${'    at fillerFrame (x.ts:1:1)\n'.repeat(800)}    at finalCrashSite (studio.ts:123:4)`;
    const err = new Error('msg with tpk_live_1234567890');
    err.stack = longStack;

    logger.error('top-level error message', err, { requestId: 'req-1' });

    expect(consoleSpy).toHaveBeenCalledTimes(1);
    const out = consoleSpy.mock.calls[0]![0] as string;
    expect(out).not.toContain('tpk_live_1234567890');
    expect(out).toContain('[REDACTED_API_KEY]');
    expect(out).toContain('[TRUNCATED ');
    expect(out).toContain('finalCrashSite (studio.ts:123:4)');

    // 1 message + 1 error.message + 1 error.stack = 3 top-level calls
    // (redactSecretsInValue invokes redactSecretString internally once per context string, not redundantly)
    expect(spyRedact).toHaveBeenCalledTimes(3);
    spyRedact.mockRestore();
  });
});
