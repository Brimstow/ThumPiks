import type { Response } from 'express';
import type { AuthRequest } from '../../../types/auth';
import {
  listTypographyStyles,
  createTypographyStyle,
  deleteTypographyStyle,
} from '../brand-kit.controller';
import { SavedTypographyDnaSchema } from '../saved-typography-style.schema';
import type { PrismaClient } from '@prisma/client';

jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => ({})),
}));

const mockList = jest.fn();
const mockCreateWithCap = jest.fn();
const mockDeleteTypographyStyle = jest.fn();
const mockGetCurrentSubscription = jest.fn();

jest.mock('../brand-kit.service', () => ({
  getBrandKitService: () => ({
    listTypographyStyles: mockList,
    createTypographyStyleWithCap: mockCreateWithCap,
    deleteTypographyStyle: mockDeleteTypographyStyle,
  }),
}));

jest.mock('../../subscription/subscription.service', () => ({
  getCurrentSubscription: (...args: unknown[]) =>
    mockGetCurrentSubscription(...args),
}));

function makeRes() {
  const res: Record<string, unknown> = { statusCode: 200, body: undefined };
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((payload: unknown) => {
    res.body = payload;
    return res;
  });
  return res as unknown as Response & {
    statusCode: number;
    body: Record<string, unknown>;
  };
}

function makeReq(overrides: Partial<AuthRequest> = {}): AuthRequest {
  return {
    user: { id: 'u1', email: 'creator@example.com' },
    params: {},
    body: {},
    ...overrides,
  } as unknown as AuthRequest;
}

const VALID_DNA = {
  fontFamily: "'Black Ops One', sans-serif",
  fontWeight: 400,
  fontStyle: 'normal',
  fill: '#FFFFFF',
  stroke: '#000000',
  strokeWidth: 4,
  outerStroke: true,
  liftShadow: true,
  letterSpacing: 0,
  lineHeight: 0.92,
  textTransform: 'uppercase',
  accentDecoration: 'none',
  theme: 'dark',
};

describe('Wave 3C-1 Saved Typography DNA Styles', () => {
  const origFlag = process.env.FEATURE_TYPOGRAPHY_SAVED_STYLES;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.FEATURE_TYPOGRAPHY_SAVED_STYLES = 'true';
    mockGetCurrentSubscription.mockResolvedValue({
      planType: 'pro',
      status: 'active',
      periodEnd: new Date(Date.now() + 86_400_000),
    });
  });

  afterAll(() => {
    if (origFlag === undefined) {
      delete process.env.FEATURE_TYPOGRAPHY_SAVED_STYLES;
    } else {
      process.env.FEATURE_TYPOGRAPHY_SAVED_STYLES = origFlag;
    }
  });

  it('fails closed when feature flag is off', async () => {
    process.env.FEATURE_TYPOGRAPHY_SAVED_STYLES = 'false';

    const getRes = makeRes();
    await listTypographyStyles(makeReq(), getRes);
    expect(getRes.statusCode).toBe(200);
    expect(getRes.body.enabled).toBe(false);
    expect(getRes.body.styles).toEqual([]);
    expect(mockList).not.toHaveBeenCalled();

    const postRes = makeRes();
    await createTypographyStyle(
      makeReq({ body: { name: 'My Hook', typographyDna: VALID_DNA } }),
      postRes
    );
    expect(postRes.statusCode).toBe(403);
    expect(postRes.body.code).toBe('FEATURE_DISABLED');

    const delRes = makeRes();
    await deleteTypographyStyle(makeReq({ params: { id: 's1' } }), delRes);
    expect(delRes.statusCode).toBe(403);
    expect(delRes.body.code).toBe('FEATURE_DISABLED');
  });

  it('requires Creator Pro for free and starter tiers', async () => {
    for (const planType of ['free', 'starter']) {
      mockGetCurrentSubscription.mockResolvedValueOnce({
        planType,
        status: 'active',
        periodEnd: new Date(Date.now() + 86_400_000),
      });
      const res = makeRes();
      await createTypographyStyle(
        makeReq({ body: { name: 'Locked', typographyDna: VALID_DNA } }),
        res
      );
      expect(res.statusCode).toBe(403);
      expect(res.body.code).toBe('UPGRADE_REQUIRED');
      expect(res.body.requiredTier).toBe('pro');
    }
  });

  it('enforces Creator Pro 5-style cap with ultra_pro upsell code', async () => {
    const capErr = new Error('STYLE_LIMIT_REACHED') as Error & { code: string };
    capErr.code = 'STYLE_LIMIT_REACHED';
    mockCreateWithCap.mockRejectedValueOnce(capErr);

    const res = makeRes();
    await createTypographyStyle(
      makeReq({ body: { name: 'Sixth Style', typographyDna: VALID_DNA } }),
      res
    );
    expect(mockCreateWithCap).toHaveBeenCalledWith(
      'u1',
      'Sixth Style',
      expect.objectContaining({ fontFamily: "'Black Ops One', sans-serif" }),
      5
    );
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe('STYLE_LIMIT_REACHED');
    expect(res.body.requiredTier).toBe('ultra_pro');
  });

  it('allows unlimited saved styles on Ultra Pro and rejects cross-user deletes with 404', async () => {
    mockGetCurrentSubscription.mockResolvedValueOnce({
      planType: 'ultra_pro',
      status: 'active',
      periodEnd: new Date(Date.now() + 86_400_000),
    });
    mockCreateWithCap.mockResolvedValueOnce({
      id: 'st-1',
      name: 'Signature',
      typographyDna: VALID_DNA,
    });

    const createRes = makeRes();
    await createTypographyStyle(
      makeReq({ body: { name: 'Signature', typographyDna: VALID_DNA } }),
      createRes
    );
    expect(mockCreateWithCap).toHaveBeenCalledWith(
      'u1',
      'Signature',
      expect.any(Object),
      -1
    );
    expect(createRes.statusCode).toBe(201);

    mockDeleteTypographyStyle.mockRejectedValueOnce(
      new Error('Style not found')
    );
    const delRes = makeRes();
    await deleteTypographyStyle(
      makeReq({ params: { id: 'other-user-style' } }),
      delRes
    );
    expect(delRes.statusCode).toBe(404);
  });

  it('rejects CSS/HTML injection in fontFamily, textShadow, and invalid hex colors', () => {
    expect(
      SavedTypographyDnaSchema.safeParse({
        ...VALID_DNA,
        fontFamily: 'Anton; background: url(evil)',
      }).success
    ).toBe(false);
    expect(
      SavedTypographyDnaSchema.safeParse({
        ...VALID_DNA,
        textShadow: '0 0 10px red; } body { display:none }',
      }).success
    ).toBe(false);
    expect(
      SavedTypographyDnaSchema.safeParse({
        ...VALID_DNA,
        fill: 'red',
      }).success
    ).toBe(false);
  });

  it('enforces strict fontFamily allowlist and rejects unbalanced quotes or unknown stacks', () => {
    for (const allowed of [
      'Anton',
      "'Black Ops One', sans-serif",
      'Impact, Arial Black, sans-serif',
      'Oswald, Impact, sans-serif',
      'tp_u_0123456789abcdef',
    ]) {
      expect(
        SavedTypographyDnaSchema.safeParse({
          ...VALID_DNA,
          fontFamily: allowed,
        }).success
      ).toBe(true);
    }

    for (const rejected of [
      "Anton'",
      '"Montserrat',
      'Anton, EvilFont',
      "'Comic Sans MS', cursive",
      'tp_u_INVALID',
    ]) {
      expect(
        SavedTypographyDnaSchema.safeParse({
          ...VALID_DNA,
          fontFamily: rejected,
        }).success
      ).toBe(false);
    }
  });

  it('enforces positive textShadow allowlist (<= 2 layers, non-negative blur, bounded px)', () => {
    for (const allowed of [
      '',
      'none',
      '6px 6px 0px #000000',
      '0 0 22px rgba(239,68,68,0.85), 5px 5px 0px #000000',
      '0 0 20px rgba(180,255,0,0.45), 6px 6px 0px #000000',
      '0 2px 12px rgba(0,0,0,0.6)',
      '0 6px 28px rgba(0,0,0,0.92), 0 2px 10px rgba(0,0,0,0.85)',
      '3px 3px 6px rgba(0,0,0,0.8), 0 0 20px rgba(0,0,0,0.4)',
    ]) {
      expect(
        SavedTypographyDnaSchema.safeParse({
          ...VALID_DNA,
          textShadow: allowed,
        }).success
      ).toBe(true);
    }

    for (const rejected of [
      '0 0 10px #000000, 1px 1px 2px #000000, 2px 2px 3px #000000',
      '0 0 -5px #000000',
      '0 0 10px var(--evil)',
      '0 0 999px #000000',
      '60px 0 0 #000000',
      '0 0 10px rgba(0,0,0,0.5',
    ]) {
      expect(
        SavedTypographyDnaSchema.safeParse({
          ...VALID_DNA,
          textShadow: rejected,
        }).success
      ).toBe(false);
    }
  });

  it('acquires pg_advisory_xact_lock before count() inside createTypographyStyleWithCap', async () => {
    const callOrder: string[] = [];
    const tx = {
      $executeRaw: jest.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        expect(sql).toContain('pg_advisory_xact_lock');
        callOrder.push('lock');
        return 0;
      }),
      brandStylePreset: {
        count: jest.fn(async () => {
          callOrder.push('count');
          return 4;
        }),
        create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
          callOrder.push('create');
          return data;
        }),
      },
    };
    const fakePrisma = {
      $transaction: jest.fn(
        async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx)
      ),
    } as unknown as PrismaClient;

    const { BrandKitService } = jest.requireActual<
      typeof import('../brand-kit.service')
    >('../brand-kit.service');
    const service = new BrandKitService(fakePrisma);
    await service.createTypographyStyleWithCap('u1', 'Fifth', VALID_DNA, 5);
    expect(callOrder).toEqual(['lock', 'count', 'create']);

    callOrder.length = 0;
    await service.createTypographyStyleWithCap(
      'u1',
      'Unlimited',
      VALID_DNA,
      -1
    );
    expect(callOrder).toEqual(['create']);
  });

  it('accepts Studio TextFillGradient ({top, bottom}) and TextExtrude3d ({depth, dx, dy, color?}) shapes', () => {
    const parsed = SavedTypographyDnaSchema.safeParse({
      ...VALID_DNA,
      fillGradient: { top: '#FFFFFF', bottom: '#FACC15' },
      extrude3d: { depth: 8, dx: 2, dy: 2, color: '#111827' },
    });
    expect(parsed.success).toBe(true);
    expect(
      SavedTypographyDnaSchema.safeParse({
        ...VALID_DNA,
        fillGradient: { colors: ['#FFFFFF', '#000000'] },
      }).success
    ).toBe(false);
    expect(
      SavedTypographyDnaSchema.safeParse({
        ...VALID_DNA,
        extrude3d: { depth: 8, angleDeg: 45, color: '#000000' },
      }).success
    ).toBe(false);
  });

  it('isolates legacy Brand Kit styles from saved typography styles in delete operations', async () => {
    const { BrandKitService } = jest.requireActual<
      typeof import('../brand-kit.service')
    >('../brand-kit.service');
    const del = jest.fn().mockResolvedValue({});
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce({
        id: 'legacy-1',
        userId: 'u1',
        typographyDna: null,
      })
      .mockResolvedValueOnce({
        id: 'typo-1',
        userId: 'u1',
        typographyDna: VALID_DNA,
      });
    const service = new BrandKitService({
      brandStylePreset: { findUnique, delete: del },
    } as unknown as PrismaClient);

    await expect(
      service.deleteTypographyStyle('legacy-1', 'u1')
    ).rejects.toThrow('Style not found');
    await expect(service.deleteStyle('typo-1', 'u1')).rejects.toThrow(
      'Style not found'
    );
    expect(del).not.toHaveBeenCalled();
  });

  it('supports Studio strokeWidth up to 30 and bounded curve/warp fields', () => {
    expect(
      SavedTypographyDnaSchema.safeParse({
        ...VALID_DNA,
        strokeWidth: 30,
        curve: -45,
        warpType: 'arch',
        warpIntensity: 75,
      }).success
    ).toBe(true);
    expect(
      SavedTypographyDnaSchema.safeParse({ ...VALID_DNA, strokeWidth: 31 })
        .success
    ).toBe(false);
    expect(
      SavedTypographyDnaSchema.safeParse({ ...VALID_DNA, curve: 101 }).success
    ).toBe(false);
    expect(
      SavedTypographyDnaSchema.safeParse({ ...VALID_DNA, warpType: 'spiral' })
        .success
    ).toBe(false);
    expect(
      SavedTypographyDnaSchema.safeParse({ ...VALID_DNA, warpIntensity: 101 })
        .success
    ).toBe(false);
  });
});
