const mockDeductCredits = jest.fn();

jest.mock('../../../middleware/auth.middleware', () => ({
  authenticate: (
    req: { user?: { id: string } },
    _res: unknown,
    next: () => void
  ) => {
    req.user = { id: 'user-1' };
    next();
  },
}));

jest.mock('../subscription.service', () => ({
  createCheckoutSession: jest.fn(),
  getCurrentSubscription: jest.fn(),
  ensureFreeSubscription: jest.fn(),
  cancelSubscription: jest.fn(),
  deductCredits: (...args: unknown[]) => mockDeductCredits(...args),
  handleCheckoutComplete: jest.fn(),
  handleSubscriptionRenewed: jest.fn(),
  handleSubscriptionCancelled: jest.fn(),
  completeDemoCheckout: jest.fn(),
}));

jest.mock('../pricing.service', () => ({
  getCurrentPricing: jest.fn(),
}));

jest.mock('../../billing', () => ({
  executeIdempotentWebhook: jest.fn(),
}));

jest.mock('../../thumbnail/watermark.service', () => ({
  getWatermarkFreeStatus: jest.fn(),
  consumeWatermarkFreeExport: jest.fn(),
}));

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import express, {
  type Request,
  type Response,
  type RequestHandler,
} from 'express';
import request from 'supertest';
import subscriptionRoutes from '../subscription.routes';
import { deduct } from '../subscription.controller';
import type { AuthRequest } from '../../../types/auth';

interface RouterLayer {
  route?: {
    path?: string;
    methods?: Record<string, boolean>;
    stack?: Array<{ handle: RequestHandler }>;
  };
}

function getDeductRouteHandlers(): RequestHandler[] {
  const stack = (subscriptionRoutes as unknown as { stack: RouterLayer[] })
    .stack;
  const layer = stack.find(
    l => l.route?.path === '/deduct-credits' && l.route?.methods?.post
  );
  if (!layer?.route?.stack) {
    throw new Error('POST /deduct-credits route not found');
  }
  return layer.route.stack.map(s => s.handle);
}

function makeMockRes() {
  const res = {
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
  return res;
}

describe('POST /api/subscription/deduct-credits validation & controller guards', () => {
  const app = express();
  app.use(express.json());
  app.use('/api/subscription', subscriptionRoutes);

  beforeEach(() => {
    jest.clearAllMocks();
    mockDeductCredits.mockResolvedValue(false);
  });

  describe('HTTP route (validateRequest)', () => {
    it.each([
      { label: 'fractional float 1.5', amount: 1.5 },
      { label: 'numeric string "5"', amount: '5' },
      { label: 'zero 0', amount: 0 },
      { label: 'negative -1', amount: -1 },
      { label: 'INT4 overflow 2147483648', amount: 2_147_483_648 },
    ])(
      'returns 400 and never calls deductCredits for $label',
      async ({ amount }) => {
        const res = await request(app)
          .post('/api/subscription/deduct-credits')
          .send({ amount });

        expect(res.status).toBe(400);
        expect(res.body).toEqual(
          expect.objectContaining({
            error: 'Validation failed',
            code: 'VALIDATION_ERROR',
          })
        );
        expect(mockDeductCredits).not.toHaveBeenCalled();
      }
    );

    it('returns 402 Insufficient credits for valid positive integer 5 when balance is short', async () => {
      mockDeductCredits.mockResolvedValueOnce(false);

      const res = await request(app)
        .post('/api/subscription/deduct-credits')
        .send({ amount: 5 });

      expect(res.status).toBe(402);
      expect(res.body).toEqual({ error: 'Insufficient credits' });
      expect(mockDeductCredits).toHaveBeenCalledTimes(1);
      expect(mockDeductCredits).toHaveBeenCalledWith(
        'user-1',
        5,
        'Manual credit deduction via subscription API'
      );
    });

    it('returns 200 for valid positive integer 5 when deduction succeeds', async () => {
      mockDeductCredits.mockResolvedValueOnce(true);

      const res = await request(app)
        .post('/api/subscription/deduct-credits')
        .send({ amount: 5 });

      expect(res.status).toBe(200);
      expect(res.body).toBe(true);
      expect(mockDeductCredits).toHaveBeenCalledTimes(1);
    });
  });

  describe('route validateRequest middleware direct invocation (non-JSON values)', () => {
    const handlers = getDeductRouteHandlers();
    // [authenticate, validateRequest, deduct]
    const validateMiddleware = handlers[1]!;

    it.each([
      { label: 'NaN', amount: Number.NaN },
      { label: 'Infinity', amount: Number.POSITIVE_INFINITY },
      { label: '-Infinity', amount: Number.NEGATIVE_INFINITY },
      { label: '1.5', amount: 1.5 },
      { label: '"5"', amount: '5' },
      { label: '0', amount: 0 },
      { label: '-1', amount: -1 },
      { label: '2147483648', amount: 2_147_483_648 },
    ])('rejects $label with 400 and does not call next()', ({ amount }) => {
      const req = {
        user: { id: 'user-1' },
        body: { amount },
        url: '/deduct-credits',
        method: 'POST',
        get: jest.fn(),
      } as unknown as Request;
      const res = makeMockRes();
      const next = jest.fn();

      validateMiddleware(req, res as unknown as Response, next);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Validation failed',
          code: 'VALIDATION_ERROR',
        })
      );
      expect(next).not.toHaveBeenCalled();
      expect(mockDeductCredits).not.toHaveBeenCalled();
    });

    it('calls next() for valid positive integer 5 without coercing', () => {
      const req = {
        user: { id: 'user-1' },
        body: { amount: 5 },
        url: '/deduct-credits',
        method: 'POST',
        get: jest.fn(),
      } as unknown as Request;
      const res = makeMockRes();
      const next = jest.fn();

      validateMiddleware(req, res as unknown as Response, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
      expect(req.body.amount).toBe(5);
    });
  });

  describe('deduct controller defense-in-depth', () => {
    it.each([
      { label: '1.5', amount: 1.5 },
      { label: '"5"', amount: '5' },
      { label: 'NaN', amount: Number.NaN },
      { label: 'Infinity', amount: Number.POSITIVE_INFINITY },
      { label: '0', amount: 0 },
      { label: '-1', amount: -1 },
      { label: '2147483648', amount: 2_147_483_648 },
    ])(
      'returns 400 and never calls deductCredits when invoked directly with $label',
      async ({ amount }) => {
        const req = {
          user: { id: 'user-1' },
          body: { amount },
        } as unknown as AuthRequest;
        const res = makeMockRes();

        await deduct(req, res as unknown as Response);

        expect(res.status).toHaveBeenCalledWith(400);
        expect(res.json).toHaveBeenCalledWith({
          error: 'Valid positive integer credit amount is required',
        });
        expect(mockDeductCredits).not.toHaveBeenCalled();
      }
    );

    it('returns 402 when invoked directly with valid positive integer 5 and insufficient balance', async () => {
      mockDeductCredits.mockResolvedValueOnce(false);
      const req = {
        user: { id: 'user-1' },
        body: { amount: 5 },
      } as unknown as AuthRequest;
      const res = makeMockRes();

      await deduct(req, res as unknown as Response);

      expect(res.status).toHaveBeenCalledWith(402);
      expect(res.json).toHaveBeenCalledWith({ error: 'Insufficient credits' });
      expect(mockDeductCredits).toHaveBeenCalledWith(
        'user-1',
        5,
        'Manual credit deduction via subscription API'
      );
    });
  });
});
