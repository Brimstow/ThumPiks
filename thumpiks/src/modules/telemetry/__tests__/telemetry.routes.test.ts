import express from 'express';
import request from 'supertest';

const mockCreateMany = jest.fn().mockResolvedValue({ count: 1 });
const mockFindMany = jest.fn().mockResolvedValue([]);
const mockCount = jest.fn().mockResolvedValue(0);
const mockDeleteMany = jest.fn().mockResolvedValue({ count: 0 });

jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: () => ({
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

import { createTelemetryRoutes } from '../telemetry.routes';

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

  it('returns aggregated redacted summary when X-Canary-Token matches', async () => {
    const now = new Date();
    mockFindMany.mockResolvedValueOnce([
      {
        fingerprint: 'abcdef0123456789',
        kind: 'react_crash',
        action: 'boundary:studio',
        httpStatus: null,
        message: 'Crash for alice@example.com',
        sessionId: 's1',
        userId: 'u1',
        buildSha: 'cd92544',
        createdAt: now,
      },
      {
        fingerprint: '1111222233334444',
        kind: 'tool_error',
        action: 'remove-background',
        httpStatus: 502,
        message: 'Bad gateway',
        sessionId: 's2',
        userId: 'u2',
        buildSha: 'cd92544',
        createdAt: now,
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
    expect(res.body.topFingerprints[0].sampleMessage).not.toContain(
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
});
