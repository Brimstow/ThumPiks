import http from 'http';
import express from 'express';
import request from 'supertest';

const mockCreateMany = jest.fn().mockResolvedValue({ count: 1 });
const mockFindMany = jest.fn().mockResolvedValue([]);
const mockCount = jest.fn().mockResolvedValue(0);
const mockDeleteMany = jest.fn().mockResolvedValue({ count: 0 });
const mockQueryRaw = jest.fn();

jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: () => ({
    $queryRaw: mockQueryRaw,
    clientTelemetryEvent: {
      createMany: mockCreateMany,
      findMany: mockFindMany,
      count: mockCount,
      deleteMany: mockDeleteMany,
    },
  }),
}));

jest.mock('../../../middleware/auth.middleware', () => ({
  optionalAuth: (
    _req: express.Request,
    _res: express.Response,
    next: express.NextFunction
  ) => next(),
}));

import {
  createTelemetryIngestGuards,
  createTelemetryRoutes,
} from '../telemetry.routes';
import { pruneExpiredTelemetryEvents } from '../telemetry.service';

describe('telemetry.routes', () => {
  const originalCanaryToken = process.env.CANARY_PROBE_TOKEN;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CANARY_PROBE_TOKEN = 'test-canary-secret-token';
  });

  afterAll(() => {
    process.env.CANARY_PROBE_TOKEN = originalCanaryToken;
  });

  function buildApp(rateLimitPoints = 30) {
    const app = express();
    app.use(
      '/api/telemetry',
      createTelemetryRoutes({
        rateLimitPoints,
        rateLimitDurationSec: 60,
        keyPrefix: `test-telemetry-${Math.random().toString(36).slice(2)}`,
      })
    );
    return app;
  }

  it('accepts valid client events, redacts secrets, and returns 202', async () => {
    const app = buildApp();
    const res = await request(app)
      .post('/api/telemetry/client-events')
      .send({
        events: [
          {
            kind: 'tool_error',
            severity: 'error',
            action: 'remove-background',
            httpStatus: 500,
            message: 'Failed with Bearer super-secret-jwt-value',
            sessionId: 'sess-1',
          },
        ],
      });

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ success: true, accepted: 1 });
    expect(mockCreateMany).toHaveBeenCalledTimes(1);
    const saved = mockCreateMany.mock.calls[0][0].data[0];
    expect(saved.message).not.toContain('super-secret-jwt-value');
    expect(saved.userId).toBeNull();
    expect(saved.fingerprint).toMatch(/^[0-9a-f]{16}$/);
  });

  it('rejects client-supplied userId and malformed schemas with 400', async () => {
    const app = buildApp();
    const res = await request(app)
      .post('/api/telemetry/client-events')
      .send({
        events: [
          {
            kind: 'react_crash',
            message: 'boom',
            userId: 'spoofed-admin-id',
          },
        ],
      });

    expect(res.status).toBe(400);
    expect(mockCreateMany).not.toHaveBeenCalled();
  });

  it('rejects payloads over 32 KiB with 413', async () => {
    const app = buildApp();
    const res = await request(app)
      .post('/api/telemetry/client-events')
      .set('Content-Type', 'application/json')
      .send(
        JSON.stringify({
          events: [{ kind: 'window_error', message: 'x'.repeat(40_000) }],
        })
      );

    expect(res.status).toBe(413);
    expect(mockCreateMany).not.toHaveBeenCalled();
  });

  it('enforces per-IP rate limiting with 429', async () => {
    const app = buildApp(1);
    const payload = { events: [{ kind: 'window_error', message: 'err' }] };
    const r1 = await request(app)
      .post('/api/telemetry/client-events')
      .send(payload);
    const r2 = await request(app)
      .post('/api/telemetry/client-events')
      .send(payload);
    expect(r1.status).toBe(202);
    expect(r2.status).toBe(429);
  });

  it('fails closed (401) on GET /summary without a valid X-Canary-Token', async () => {
    const app = buildApp();
    expect((await request(app).get('/api/telemetry/summary')).status).toBe(401);
    expect(
      (
        await request(app)
          .get('/api/telemetry/summary')
          .set('X-Canary-Token', 'wrong')
      ).status
    ).toBe(401);
    expect(
      (
        await request(app)
          .get('/api/telemetry/summary')
          .set('X-Canary-Token', 'test-canary-secret-token, extra')
      ).status
    ).toBe(401);
  });

  it('rejects chunked >32 KiB bodies before a downstream 10 MB global parser runs', async () => {
    const app = express();
    const globalParserSpy = jest.fn();
    app.post(
      '/api/telemetry/client-events',
      ...createTelemetryIngestGuards({
        rateLimitPoints: 30,
        rateLimitDurationSec: 60,
        keyPrefix: `test-preparser-${Math.random().toString(36).slice(2)}`,
      })
    );
    app.use(
      express.json({
        limit: '10mb',
        verify: () => {
          globalParserSpy();
        },
      })
    );
    app.use(
      '/api/telemetry',
      createTelemetryRoutes({ includeIngestGuards: false })
    );

    // Send real chunked transfer WITHOUT Content-Length header
    const status = await new Promise<number>((resolve, reject) => {
      const server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/telemetry/client-events',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Transfer-Encoding': 'chunked',
            },
          },
          res => {
            res.resume();
            res.on('end', () => {
              server.close(() => resolve(res.statusCode ?? 0));
            });
          }
        );
        req.on('error', err => {
          server.close(() => reject(err));
        });
        req.write('{"events":[{"kind":"window_error","message":"');
        req.write('x'.repeat(20_000));
        req.write('x'.repeat(20_000));
        req.write('"}]}');
        req.end();
      });
    });

    expect(status).toBe(413);
    expect(globalParserSpy).not.toHaveBeenCalled();
    expect(mockCreateMany).not.toHaveBeenCalled();
  });

  it('returns SQL-aggregated summary with isolated topCrashFingerprints when X-Canary-Token matches', async () => {
    const now = new Date();
    mockQueryRaw
      .mockResolvedValueOnce([
        {
          reactCrashes: BigInt(1),
          windowErrors: BigInt(0),
          unhandledRejections: BigInt(0),
          toolErrors: BigInt(1),
          hydrationAnomalies: BigInt(0),
          distinctSessions: BigInt(2),
          distinctUsers: BigInt(2),
        },
      ])
      .mockResolvedValueOnce([
        {
          fingerprint: '1111222233334444',
          kind: 'tool_error',
          action: 'remove-background',
          sampleMessage: 'Bad gateway',
          count: BigInt(25),
          affectedSessions: BigInt(5),
          affectedUsers: BigInt(5),
          firstSeenAt: now,
          lastSeenAt: now,
          latestBuildSha: 'cd92544',
        },
      ])
      .mockResolvedValueOnce([
        {
          fingerprint: 'abcdef0123456789',
          kind: 'react_crash',
          action: 'boundary:studio',
          sampleMessage: 'Crash for alice@example.com',
          count: BigInt(3),
          affectedSessions: BigInt(2),
          affectedUsers: BigInt(2),
          firstSeenAt: now,
          lastSeenAt: now,
          latestBuildSha: 'cd92544',
        },
      ])
      .mockResolvedValueOnce([
        {
          action: 'remove-background',
          errorCount: BigInt(1),
          distinctSessions: BigInt(1),
          sampleHttpStatuses: [502],
        },
      ]);

    const app = buildApp();
    const res = await request(app)
      .get('/api/telemetry/summary?windowHours=24')
      .set('X-Canary-Token', 'test-canary-secret-token');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body.totals.reactCrashes).toBe(1);
    expect(res.body.totals.toolErrors).toBe(1);
    expect(res.body.totals.distinctSessions).toBe(2);
    expect(res.body.topCrashFingerprints).toHaveLength(1);
    expect(res.body.topCrashFingerprints[0].fingerprint).toBe(
      'abcdef0123456789'
    );
    expect(res.body.topCrashFingerprints[0].sampleMessage).not.toContain(
      'alice@example.com'
    );
    expect(res.body.toolErrorRates).toEqual([
      {
        action: 'remove-background',
        errorCount: 1,
        distinctSessions: 1,
        sampleHttpStatuses: [502],
      },
    ]);
  });

  it('pruneExpiredTelemetryEvents loops across bounded batches until exhausted', async () => {
    mockFindMany
      .mockResolvedValueOnce([{ id: '1' }, { id: '2' }])
      .mockResolvedValueOnce([{ id: '3' }]);
    mockDeleteMany
      .mockResolvedValueOnce({ count: 2 })
      .mockResolvedValueOnce({ count: 1 });

    const deleted = await pruneExpiredTelemetryEvents(30, 2, 5);
    expect(deleted).toBe(3);
    expect(mockDeleteMany).toHaveBeenCalledTimes(2);
  });

  it('accepts layout_switched events, persists railMode/chatMode in stateSnapshot, and excludes them from topFingerprints', async () => {
    const app = buildApp();
    const res = await request(app)
      .post('/api/telemetry/client-events')
      .send({
        events: [
          {
            kind: 'layout_switched',
            severity: 'info',
            action: 'rail:adaptive_to_classic',
            message: 'Switched rail layout from adaptive to classic',
            stateSnapshot: {
              editorMode: 'pro',
              railMode: 'classic',
              chatMode: 'floating',
            },
          },
        ],
      });

    expect(res.status).toBe(202);
    expect(res.body).toEqual({ success: true, accepted: 1 });
    const saved = mockCreateMany.mock.calls[0][0].data[0];
    expect(saved.stateSnapshot).toEqual({
      editorMode: 'pro',
      railMode: 'classic',
      chatMode: 'floating',
    });

    mockQueryRaw
      .mockResolvedValueOnce([
        {
          reactCrashes: 0,
          windowErrors: 0,
          unhandledRejections: 0,
          toolErrors: 0,
          hydrationAnomalies: 0,
          distinctSessions: 0,
          distinctUsers: 0,
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const summaryRes = await request(app)
      .get('/api/telemetry/summary?windowHours=24')
      .set('X-Canary-Token', 'test-canary-secret-token');
    expect(summaryRes.status).toBe(200);
    // Verify topFingerprints SQL excludes layout_switched UX telemetry
    const topFpSql = String(mockQueryRaw.mock.calls[1][0].join(' '));
    expect(topFpSql).toContain('layout_switched');
  });

  it('rejects missing or non-JSON Content-Type with 415 before json32kb or global urlencoded parser runs', async () => {
    const app = express();
    const urlencodedSpy = jest.fn();
    app.post(
      '/api/telemetry/client-events',
      ...createTelemetryIngestGuards({
        rateLimitPoints: 30,
        rateLimitDurationSec: 60,
        keyPrefix: `test-ct-${Math.random().toString(36).slice(2)}`,
      })
    );
    app.use((req, res, next) => {
      if (req.is('application/x-www-form-urlencoded')) {
        urlencodedSpy();
      }
      express.urlencoded({ extended: true, limit: '10mb' })(req, res, next);
    });
    app.use(
      '/api/telemetry',
      createTelemetryRoutes({ includeIngestGuards: false })
    );

    const formRes = await request(app)
      .post('/api/telemetry/client-events')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send('events=1');
    expect(formRes.status).toBe(415);
    expect(formRes.body).toEqual({
      success: false,
      error: 'Content-Type must be application/json',
    });
    expect(urlencodedSpy).not.toHaveBeenCalled();

    const textRes = await request(app)
      .post('/api/telemetry/client-events')
      .set('Content-Type', 'text/plain')
      .send('hello');
    expect(textRes.status).toBe(415);

    const missingRes = await request(app)
      .post('/api/telemetry/client-events')
      .send();
    expect(missingRes.status).toBe(415);

    // Chunked non-JSON also rejected with 415
    const chunkedStatus = await new Promise<number>((resolve, reject) => {
      const server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const port = typeof addr === 'object' && addr ? addr.port : 0;
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: '/api/telemetry/client-events',
            method: 'POST',
            headers: {
              'Content-Type': 'text/plain',
              'Transfer-Encoding': 'chunked',
            },
          },
          res => {
            res.resume();
            res.on('end', () =>
              server.close(() => resolve(res.statusCode ?? 0))
            );
          }
        );
        req.on('error', err => server.close(() => reject(err)));
        req.write('not json');
        req.end();
      });
    });
    expect(chunkedStatus).toBe(415);
    expect(mockCreateMany).not.toHaveBeenCalled();
  });

  it('accepts application/json; charset=utf-8 with 202', async () => {
    const app = buildApp();
    const res = await request(app)
      .post('/api/telemetry/client-events')
      .set('Content-Type', 'application/json; charset=utf-8')
      .send(
        JSON.stringify({ events: [{ kind: 'window_error', message: 'ok' }] })
      );
    expect(res.status).toBe(202);
    expect(res.body).toEqual({ success: true, accepted: 1 });
  });

  it('returns 400 on malformed JSON and 415 on unsupported charset or content-encoding', async () => {
    const app = buildApp();
    const badJsonRes = await request(app)
      .post('/api/telemetry/client-events')
      .set('Content-Type', 'application/json')
      .send('{malformed');
    expect(badJsonRes.status).toBe(400);

    const badCharsetRes = await request(app)
      .post('/api/telemetry/client-events')
      .set('Content-Type', 'application/json; charset=iso-8859-1')
      .send('{"events":[]}');
    expect(badCharsetRes.status).toBe(415);

    const badEncodingRes = await request(app)
      .post('/api/telemetry/client-events')
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'unsupported-codec')
      .send('{"events":[]}');
    expect(badEncodingRes.status).toBe(415);
    expect(mockCreateMany).not.toHaveBeenCalled();
  });

  it('rate-limits GET /summary with 429 using dedicated telemetrySummaryRateLimit (60 req/60s default)', async () => {
    const app = express();
    app.use(
      '/api/telemetry',
      createTelemetryRoutes({
        rateLimitPoints: 30,
        rateLimitDurationSec: 60,
        keyPrefix: `test-ingest-${Math.random().toString(36).slice(2)}`,
        summaryKeyPrefix: `test-summary-${Math.random().toString(36).slice(2)}`,
      })
    );

    let saw429 = false;
    let status200or401Count = 0;
    for (let i = 0; i < 61; i += 1) {
      const res = await request(app).get('/api/telemetry/summary');
      if (res.status === 429) {
        saw429 = true;
        break;
      }
      status200or401Count += 1;
    }
    expect(status200or401Count).toBe(60);
    expect(saw429).toBe(true);
  });
});
