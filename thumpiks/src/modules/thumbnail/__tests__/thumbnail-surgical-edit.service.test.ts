jest.mock('sharp', () => jest.requireActual('sharp'));

const mockFindFirst = jest.fn();
const mockUpdateMany = jest.fn();
const mockDeduct = jest.fn();
const mockRefund = jest.fn();
const mockGetBalance = jest.fn();
const mockStorageUpload = jest.fn();
const mockStorageDelete = jest.fn();
const mockStorageIsAvailable = jest.fn();
const mockWatermark = jest.fn();
const mockShouldApplyWatermark = jest.fn();
const mockGetCurrentSubscription = jest.fn();
const mockBumpCache = jest.fn().mockResolvedValue(2);
const mockSafeFetchBuffer = jest.fn();

jest.mock('../../../utils/safe-fetch.util', () => ({
  safeFetchBuffer: (...args: unknown[]) => mockSafeFetchBuffer(...args),
}));

jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => ({
    thumbnail: {
      findFirst: (...args: unknown[]) => mockFindFirst(...args),
      updateMany: (...args: unknown[]) => mockUpdateMany(...args),
    },
  })),
}));

jest.mock('../../../services/cache.service', () => ({
  CacheService: { getInstance: jest.fn(() => ({})) },
}));

jest.mock('../../project/project-cache.util', () => ({
  bumpUserProjectCacheVersion: (...args: unknown[]) => mockBumpCache(...args),
}));

jest.mock('../../credit/credit.service', () => ({
  deductCreditsWithReceipt: (...args: unknown[]) => mockDeduct(...args),
  refundCredits: (...args: unknown[]) => mockRefund(...args),
  getBalance: (...args: unknown[]) => mockGetBalance(...args),
}));

jest.mock('../../subscription/subscription.service', () => ({
  getCurrentSubscription: (...args: unknown[]) =>
    mockGetCurrentSubscription(...args),
}));

jest.mock('../../storage', () => ({
  getStorageService: jest.fn(() => ({
    isAvailable: (...args: unknown[]) => mockStorageIsAvailable(...args),
    uploadThumbnail: (...args: unknown[]) => mockStorageUpload(...args),
    delete: (...args: unknown[]) => mockStorageDelete(...args),
  })),
}));

jest.mock('../watermark.service', () => ({
  watermarkImageUrls: (...args: unknown[]) => mockWatermark(...args),
  shouldApplyWatermark: (...args: unknown[]) =>
    mockShouldApplyWatermark(...args),
}));

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import sharp from 'sharp';
import { performSurgicalEdit } from '../thumbnail-surgical-edit.service';
import { InMemoryApiIdempotencyStore } from '../thumbnail-idempotency.service';

async function makePngDataUri(r = 30, g = 60, b = 120): Promise<string> {
  const buf = await sharp({
    create: {
      width: 128,
      height: 72,
      channels: 4,
      background: { r, g, b, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
  return `data:image/png;base64,${buf.toString('base64')}`;
}

const FUTURE_PERIOD_END = new Date(Date.now() + 86_400_000);
const PAST_PERIOD_END = new Date(Date.now() - 86_400_000);

describe('thumbnail-surgical-edit.service', () => {
  let sampleUri: string;

  beforeAll(async () => {
    sampleUri = await makePngDataUri();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockStorageIsAvailable.mockResolvedValue(true);
    mockStorageDelete.mockResolvedValue(undefined);
    mockRefund.mockResolvedValue(true);
    mockSafeFetchBuffer.mockImplementation(async () =>
      Buffer.from(sampleUri.split(',')[1]!, 'base64')
    );
    mockStorageUpload.mockImplementation(
      async (_buf: Buffer, opts?: { publicId?: string }) => ({
        secureUrl: `https://res.cloudinary.com/demo/${opts?.publicId ?? 'x'}.png`,
        publicId: opts?.publicId ?? 'x',
      })
    );
    mockWatermark.mockImplementation(async (_uid: string, urls: string[]) => ({
      displayUrls: urls,
      displayPublicIds: [],
      originalUrls: urls,
      originalPublicIds: [],
      watermarked: false,
    }));
    mockGetCurrentSubscription.mockResolvedValue({
      planType: 'pro',
      status: 'active',
      periodEnd: FUTURE_PERIOD_END,
    });
    mockShouldApplyWatermark.mockReturnValue(false);
    mockUpdateMany.mockResolvedValue({ count: 1 });
  });

  it('rejects invalid scopes or missing required fields with 400 at 0 credits', async () => {
    const badScope = await performSurgicalEdit('u1', 't1', { scope: 'warp' });
    expect(badScope.statusCode).toBe(400);
    expect(mockDeduct).not.toHaveBeenCalled();

    const emptyText = await performSurgicalEdit('u1', 't1', { scope: 'text' });
    expect(emptyText.statusCode).toBe(400);
    expect(mockDeduct).not.toHaveBeenCalled();
  });

  it('applies deterministic text + callout edits at 0 credits with opacity 100', async () => {
    mockFindFirst.mockResolvedValue({
      id: 't1',
      title: 'Old Title',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      parameters: {},
    });

    const textRes = await performSurgicalEdit('u1', 't1', {
      scope: 'text',
      text: 'STOP DOING THIS',
      preset: 'beast',
      lane: 'left-third',
    });
    expect(textRes.statusCode).toBe(200);
    expect(textRes.body.creditsCharged).toBe(0);
    expect(mockDeduct).not.toHaveBeenCalled();
    const doc = textRes.body.canvasDocument as {
      layers: Array<{ id: string; opacity: number; content?: string }>;
    };
    for (const layer of doc.layers) {
      expect(layer.opacity).toBe(100);
    }
    expect(doc.layers.find(l => l.id === 'headline-text')?.content).toBe(
      'STOP DOING THIS'
    );

    const calloutRes = await performSurgicalEdit('u1', 't1', {
      scope: 'callout',
      calloutStyle: 'arrow-bold',
      color: '#EF4444',
    });
    expect(calloutRes.statusCode).toBe(200);
    expect(calloutRes.body.creditsCharged).toBe(0);
  });

  it('rejects unsafe SVG logo uploads before charging or modifying DB', async () => {
    const badSvg = `data:image/svg+xml;base64,${Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="/etc/passwd"/></svg>'
    ).toString('base64')}`;
    const res = await performSurgicalEdit('u1', 't1', {
      scope: 'logo',
      asset: badSvg,
    });
    expect(res.statusCode).toBe(400);
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });

  it('watermarks base plate for free users on pixel relight edit, renders preview from clean plate, and sets surgicalEditWatermarked flag', async () => {
    const wmPlateUrl = 'https://res.cloudinary.com/demo/wm-relight-plate.png';
    mockGetCurrentSubscription.mockResolvedValueOnce({
      planType: 'free',
      status: 'active',
      periodEnd: FUTURE_PERIOD_END,
    });
    mockShouldApplyWatermark.mockReturnValueOnce(true);
    mockFindFirst.mockResolvedValue({
      id: 't1',
      title: 'Relight Me',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      storagePublicId: 'old-display-id',
      originalPublicId: 'old-orig-id',
      editCount: 0,
      parameters: {
        layered: true,
        canvasDocument: {
          schemaVersion: 1,
          canvas: { width: 1280, height: 720, backgroundColor: '#0F1117' },
          layers: [
            {
              id: 'bg-plate',
              type: 'image',
              opacity: 100,
              src: sampleUri,
              transform: {
                x: 0,
                y: 0,
                width: 1280,
                height: 720,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
              visible: true,
              locked: false,
              blendMode: 'normal',
              effects: [],
              name: 'BG',
              originalWidth: 1280,
              originalHeight: 720,
              filters: {
                brightness: 100,
                contrast: 100,
                saturation: 100,
                hue: 0,
                blur: 0,
                sharpen: 0,
              },
            },
            {
              id: 'headline-text',
              type: 'text',
              opacity: 100,
              content: 'KEEP ME',
              fontFamily: 'Anton',
              fontSize: 90,
              fontWeight: 400,
              fontStyle: 'normal',
              textAlign: 'left',
              verticalAlign: 'middle',
              fill: '#FACC15',
              stroke: '#0A0A0A',
              strokeWidth: 10,
              letterSpacing: -1,
              lineHeight: 0.96,
              textDecoration: 'none',
              textTransform: 'uppercase',
              transform: {
                x: 56,
                y: 120,
                width: 470,
                height: 480,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
              visible: true,
              locked: false,
              blendMode: 'normal',
              effects: [],
              name: 'Headline',
            },
          ],
          layerOrder: ['bg-plate', 'headline-text'],
        },
      },
    });
    mockDeduct.mockResolvedValueOnce({
      transactionId: 'tx-1',
      subscriptionId: 'sub-1',
      amount: 10,
      planDeducted: 10,
      topUpDeducted: 0,
    });
    mockWatermark
      .mockResolvedValueOnce({
        displayUrls: [wmPlateUrl],
        displayPublicIds: ['wm-p1'],
        originalUrls: [sampleUri],
        originalPublicIds: ['clean-p1'],
        watermarked: true,
      })
      .mockResolvedValueOnce({
        displayUrls: ['https://res.cloudinary.com/demo/wm-prev.png'],
        displayPublicIds: ['wm-prev'],
        originalUrls: ['https://res.cloudinary.com/demo/clean-prev.png'],
        originalPublicIds: ['clean-prev'],
        watermarked: true,
      });

    const editBasePlate = jest.fn(async () => sampleUri);
    const renderPreview = jest.fn(async (p: { basePlateBuffer: Buffer }) => {
      // Ensure preview compositor receives the clean in-memory plate, NOT a remote watermarked fetch
      expect(
        p.basePlateBuffer.equals(
          Buffer.from(sampleUri.split(',')[1]!, 'base64')
        )
      ).toBe(true);
      return Buffer.from(sampleUri.split(',')[1]!, 'base64');
    });
    const res = await performSurgicalEdit(
      'u-free',
      't1',
      { scope: 'relight', prompt: 'warm amber rim light', tier: 'standard' },
      { editBasePlate, renderPreview }
    );
    expect(res.statusCode).toBe(200);
    expect(editBasePlate).toHaveBeenCalledTimes(1);
    expect(renderPreview).toHaveBeenCalledTimes(1);
    const doc = res.body.canvasDocument as {
      layers: Array<{ id: string; src?: string; content?: string }>;
    };
    expect(doc.layers.find(l => l.id === 'bg-plate')?.src).toBe(wmPlateUrl);
    expect(doc.layers.find(l => l.id === 'headline-text')?.content).toBe(
      'KEEP ME'
    );
    const updateArg = mockUpdateMany.mock.calls[0]?.[0];
    expect(updateArg.data.parameters.surgicalEditWatermarked).toBe(true);
    expect(updateArg.data.parameters.surgicalEditWatermarkedEditCount).toBe(1);
    expect(updateArg.data.originalImageUrl).toBe(
      'https://res.cloudinary.com/demo/clean-prev.png'
    );
    expect(mockStorageDelete).toHaveBeenCalledWith('old-display-id');
    expect(mockStorageDelete).toHaveBeenCalledWith('old-orig-id');
  });

  it('refunds credits and cleans up storage when pixel edit fails post-charge', async () => {
    mockFindFirst.mockResolvedValue({
      id: 't1',
      title: 'Boom',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      parameters: {},
    });
    mockDeduct.mockResolvedValueOnce({
      transactionId: 'tx-2',
      subscriptionId: 'sub-1',
      amount: 10,
      planDeducted: 10,
      topUpDeducted: 0,
    });
    mockRefund.mockResolvedValueOnce(true);

    const res = await performSurgicalEdit(
      'u1',
      't1',
      { scope: 'bg', prompt: 'clean studio wall' },
      {
        editBasePlate: async () => {
          throw new Error('upstream provider failed');
        },
      }
    );
    expect(res.statusCode).toBe(502);
    expect(mockRefund).toHaveBeenCalledTimes(1);
    expect(res.body.refundPending).toBe(false);
  });

  it('fails closed 400 DISALLOWED_IMAGE_URL on unallowlisted bg-plate.src', async () => {
    mockFindFirst.mockResolvedValue({
      id: 't1',
      title: 'SSRF',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      parameters: {
        layered: true,
        canvasDocument: {
          schemaVersion: 1,
          layers: [
            {
              id: 'bg-plate',
              type: 'image',
              opacity: 100,
              src: 'http://169.254.169.254/latest/meta-data/',
            },
          ],
          layerOrder: ['bg-plate'],
        },
      },
    });
    const res = await performSurgicalEdit('u1', 't1', {
      scope: 'bg',
      prompt: 'studio wall',
    });
    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('DISALLOWED_IMAGE_URL');
    expect(mockDeduct).not.toHaveBeenCalled();
    expect(mockWatermark).not.toHaveBeenCalled();
  });

  it('fails closed 409 UNSUPPORTED_LAYERS on extra Studio layers or edits at 0 credits', async () => {
    mockFindFirst.mockResolvedValue({
      id: 't1',
      title: 'Studio Edit',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      parameters: {
        canvasDocument: {
          schemaVersion: 1,
          layers: [
            { id: 'bg-plate', type: 'image', opacity: 100, src: sampleUri },
            { id: 'drawing-1', type: 'drawing', opacity: 100, visible: true },
          ],
          layerOrder: ['bg-plate', 'drawing-1'],
        },
      },
    });
    const res = await performSurgicalEdit('u1', 't1', {
      scope: 'text',
      text: 'NOPE',
    });
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('UNSUPPORTED_LAYERS');
    expect(res.body.unsupportedLayers).toEqual(['drawing-1']);
    expect(res.body.studioUrl).toBeTruthy();
    expect(mockDeduct).not.toHaveBeenCalled();
  });

  it('returns 409 CONFLICT, refunds pixel credits, and cleans up on OCC miss', async () => {
    mockFindFirst.mockResolvedValue({
      id: 't1',
      title: 'Race',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 3,
      parameters: {},
    });
    mockDeduct.mockResolvedValueOnce({
      transactionId: 'tx-race',
      subscriptionId: 'sub-1',
      amount: 10,
      planDeducted: 10,
      topUpDeducted: 0,
    });
    mockUpdateMany.mockResolvedValueOnce({ count: 0 });
    mockRefund.mockResolvedValueOnce(true);

    const res = await performSurgicalEdit(
      'u1',
      't1',
      { scope: 'relight', prompt: 'cool blue rim' },
      { editBasePlate: async () => sampleUri }
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('CONFLICT');
    expect(mockRefund).toHaveBeenCalledTimes(1);
    expect(res.body.creditsRefunded).toBe(10);
  });

  it('flags refundPending: true loudly when refundCredits returns false', async () => {
    mockFindFirst.mockResolvedValue({
      id: 't1',
      title: 'Refund Fail',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      parameters: {},
    });
    mockDeduct.mockResolvedValueOnce({
      transactionId: 'tx-rf',
      subscriptionId: 'sub-1',
      amount: 10,
      planDeducted: 10,
      topUpDeducted: 0,
    });
    mockRefund.mockResolvedValueOnce(false);

    const res = await performSurgicalEdit(
      'u1',
      't1',
      { scope: 'bg', prompt: 'clean wall' },
      {
        editBasePlate: async () => {
          throw new Error('provider down');
        },
      }
    );
    expect(res.statusCode).toBe(502);
    expect(res.body.refundPending).toBe(true);
    expect(res.body.creditsCharged).toBe(10);
    expect(res.body.creditsRefunded).toBe(0);
  });

  it('clamps oversized callouts within 1280x720 bounds and resolves legacy /api/thumbnails/id/image URLs', async () => {
    mockFindFirst.mockResolvedValue({
      id: 't-legacy',
      title: 'Legacy',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: '/api/thumbnails/t-legacy/image',
      parameters: {},
    });
    const res = await performSurgicalEdit('u1', 't-legacy', {
      scope: 'callout',
      calloutStyle: 'marker-box',
      x: 0.99,
      y: 0.99,
      width: 1,
      height: 1,
    });
    expect(res.statusCode).toBe(200);
    const doc = res.body.canvasDocument as {
      layers: Array<{
        id: string;
        transform: { x: number; y: number; width: number; height: number };
      }>;
    };
    const callout = doc.layers.find(l => l.id === 'callout-shape')!;
    expect(callout.transform.x + callout.transform.width).toBeLessThanOrEqual(
      1280
    );
    expect(callout.transform.y + callout.transform.height).toBeLessThanOrEqual(
      720
    );
  });

  it('replays identical Idempotency-Key without double-executing', async () => {
    const store = new InMemoryApiIdempotencyStore();
    mockFindFirst.mockResolvedValue({
      id: 't-idem',
      title: 'Idem',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      parameters: {},
    });
    const first = await performSurgicalEdit(
      'u1',
      't-idem',
      { scope: 'text', text: 'ONCE' },
      { idempotencyKey: 'edit-key-1', idempotencyStore: store }
    );
    expect(first.statusCode).toBe(200);
    const second = await performSurgicalEdit(
      'u1',
      't-idem',
      { scope: 'text', text: 'ONCE' },
      { idempotencyKey: 'edit-key-1', idempotencyStore: store }
    );
    expect(second.statusCode).toBe(200);
    expect(second.headers?.['Idempotent-Replayed']).toBe('true');
    expect(mockUpdateMany).toHaveBeenCalledTimes(1);
  });

  it('watermarks expired paid subscription surgical edits even when planType is pro', async () => {
    mockGetCurrentSubscription.mockResolvedValueOnce({
      planType: 'pro',
      status: 'expired',
      periodEnd: PAST_PERIOD_END,
    });
    mockFindFirst.mockResolvedValue({
      id: 't-exp',
      title: 'Expired',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: {},
    });
    mockWatermark.mockResolvedValueOnce({
      displayUrls: ['https://res.cloudinary.com/demo/wm-exp.png'],
      displayPublicIds: ['wm-exp-1'],
      originalUrls: [sampleUri],
      originalPublicIds: ['orig-exp-1'],
      watermarked: true,
    });

    const res = await performSurgicalEdit('u1', 't-exp', {
      scope: 'text',
      text: 'EXPIRED',
    });

    expect(res.statusCode).toBe(200);
    expect(mockWatermark).toHaveBeenCalledTimes(1);
    const updateArg = mockUpdateMany.mock.calls[0]?.[0];
    expect(updateArg.data.parameters.surgicalEditWatermarked).toBe(true);
  });

  it('settles refund_pending on retry for pixel surgical edits without re-charging', async () => {
    const store = new InMemoryApiIdempotencyStore();
    mockFindFirst.mockResolvedValue({
      id: 't-rp',
      title: 'Pending Refund',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      parameters: {},
    });
    mockDeduct.mockResolvedValueOnce({
      transactionId: 'tx-rp-1',
      subscriptionId: 'sub-1',
      amount: 10,
      planDeducted: 10,
      addonDeducted: 0,
      balanceBefore: 50,
      balanceAfter: 40,
    });
    mockRefund.mockResolvedValueOnce(false);

    const first = await performSurgicalEdit(
      'u1',
      't-rp',
      { scope: 'bg', prompt: 'neon room' },
      {
        idempotencyKey: 'surg-rp-1',
        idempotencyStore: store,
        editBasePlate: async () => {
          throw new Error('provider down');
        },
      }
    );
    expect(first.statusCode).toBe(502);
    expect(first.body.refundPending).toBe(true);

    mockRefund.mockResolvedValueOnce(true);
    const second = await performSurgicalEdit(
      'u1',
      't-rp',
      { scope: 'bg', prompt: 'neon room' },
      {
        idempotencyKey: 'surg-rp-1',
        idempotencyStore: store,
        editBasePlate: async () => {
          throw new Error('should not be called');
        },
      }
    );
    expect(second.statusCode).toBe(502);
    expect(second.body).toEqual(
      expect.objectContaining({
        refundPending: false,
        creditsCharged: 0,
        creditsRefunded: 10,
        idempotencyStatus: 'saved',
      })
    );
    expect(mockDeduct).toHaveBeenCalledTimes(1);
  });

  it('invokes markChargedInTx inside deductCreditsWithReceipt onBeforeCommit for transactional stores', async () => {
    const markChargedInTx = jest.fn().mockResolvedValue(undefined);
    const fakeTx = { txMarker: true };
    const txStore = {
      claim: jest
        .fn()
        .mockResolvedValue({ status: 'claimed', lockToken: 'tok-1' }),
      markChargedInTx,
      markRefundedInTx: jest.fn().mockResolvedValue(undefined),
      complete: jest.fn().mockResolvedValue(undefined),
      release: jest.fn().mockResolvedValue(undefined),
    };
    mockFindFirst.mockResolvedValue({
      id: 't-tx',
      title: 'TX',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      parameters: {},
    });
    mockDeduct.mockImplementationOnce(
      async (
        _uid: string,
        amount: number,
        _desc: string,
        _tid: unknown,
        opts?: {
          onBeforeCommit?: (tx: unknown, receipt: unknown) => Promise<void>;
        }
      ) => {
        const receipt = {
          transactionId: 'tx-c1',
          subscriptionId: 'sub-1',
          amount,
          planDeducted: amount,
          addonDeducted: 0,
          balanceBefore: 50,
          balanceAfter: 50 - amount,
        };
        if (opts?.onBeforeCommit) {
          await opts.onBeforeCommit(fakeTx, receipt);
        }
        return receipt;
      }
    );

    const res = await performSurgicalEdit(
      'u1',
      't-tx',
      { scope: 'relight', prompt: 'golden hour' },
      {
        idempotencyKey: 'surg-tx-1',
        idempotencyStore: txStore,
        editBasePlate: async () => sampleUri,
      }
    );
    expect(res.statusCode).toBe(200);
    expect(markChargedInTx).toHaveBeenCalledWith(
      fakeTx,
      expect.objectContaining({ idempotencyKey: 'surg-tx-1' }),
      'tok-1'
    );
  });

  it('watermarks deterministic text edit once and saves clean originalImageUrl when paid user with clean layered thumbnail lapses', async () => {
    mockGetCurrentSubscription.mockResolvedValueOnce({
      planType: 'pro',
      status: 'cancelled',
      periodEnd: PAST_PERIOD_END,
    });
    mockFindFirst.mockResolvedValue({
      id: 't-lapsed-layered',
      title: 'Clean Paid Layered',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      originalImageUrl: null,
      editCount: 0,
      parameters: {
        layered: true,
        // plateWatermarked intentionally absent — created while paid
        canvasDocument: {
          schemaVersion: 1,
          canvas: { width: 1280, height: 720, backgroundColor: '#0F1117' },
          layers: [
            {
              id: 'bg-plate',
              type: 'image',
              opacity: 100,
              src: sampleUri,
              transform: {
                x: 0,
                y: 0,
                width: 1280,
                height: 720,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
              visible: true,
              locked: false,
              blendMode: 'normal',
              effects: [],
              name: 'BG',
              originalWidth: 1280,
              originalHeight: 720,
              filters: {
                brightness: 100,
                contrast: 100,
                saturation: 100,
                hue: 0,
                blur: 0,
                sharpen: 0,
              },
            },
          ],
          layerOrder: ['bg-plate'],
        },
      },
    });
    mockWatermark.mockResolvedValueOnce({
      displayUrls: ['https://res.cloudinary.com/demo/wm-lapsed.png'],
      displayPublicIds: ['wm-lapsed-1'],
      originalUrls: ['https://res.cloudinary.com/demo/clean-lapsed.png'],
      originalPublicIds: ['clean-lapsed-1'],
      watermarked: true,
    });

    const res = await performSurgicalEdit('u-lapsed', 't-lapsed-layered', {
      scope: 'text',
      text: 'NOW WATERMARKED',
    });

    expect(res.statusCode).toBe(200);
    expect(mockWatermark).toHaveBeenCalledTimes(1);
    const updateArg = mockUpdateMany.mock.calls[0]?.[0];
    expect(updateArg.data.imageUrl).toBe(
      'https://res.cloudinary.com/demo/wm-lapsed.png'
    );
    expect(updateArg.data.originalImageUrl).toBe(
      'https://res.cloudinary.com/demo/clean-lapsed.png'
    );
    expect(updateArg.data.originalPublicId).toBe('clean-lapsed-1');
    expect(updateArg.data.parameters.surgicalEditWatermarked).toBe(true);
    expect(updateArg.data.parameters.plateWatermarked).toBeUndefined();
  });

  it('does NOT double-watermark deterministic text edit when free layered thumbnail has plateWatermarked=true', async () => {
    mockGetCurrentSubscription.mockResolvedValueOnce({
      planType: 'free',
      status: 'active',
      periodEnd: FUTURE_PERIOD_END,
    });
    mockFindFirst.mockResolvedValue({
      id: 't-free-layered',
      title: 'Already Watermarked Plate',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      originalImageUrl: null,
      editCount: 0,
      parameters: {
        layered: true,
        plateWatermarked: true,
        canvasDocument: {
          schemaVersion: 1,
          canvas: { width: 1280, height: 720, backgroundColor: '#0F1117' },
          layers: [
            {
              id: 'bg-plate',
              type: 'image',
              opacity: 100,
              src: sampleUri,
              transform: {
                x: 0,
                y: 0,
                width: 1280,
                height: 720,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
              visible: true,
              locked: false,
              blendMode: 'normal',
              effects: [],
              name: 'BG',
              originalWidth: 1280,
              originalHeight: 720,
              filters: {
                brightness: 100,
                contrast: 100,
                saturation: 100,
                hue: 0,
                blur: 0,
                sharpen: 0,
              },
            },
          ],
          layerOrder: ['bg-plate'],
        },
      },
    });

    const res = await performSurgicalEdit('u-free', 't-free-layered', {
      scope: 'text',
      text: 'NO DOUBLE WM',
    });

    expect(res.statusCode).toBe(200);
    expect(mockWatermark).not.toHaveBeenCalled();
    const updateArg = mockUpdateMany.mock.calls[0]?.[0];
    expect(updateArg.data.parameters.surgicalEditWatermarked).toBe(true);
    expect(updateArg.data.parameters.plateWatermarked).toBe(true);
  });

  it('tracks plateWatermarked accurately on pixel-scope edits (sets true for free, clears for active paid)', async () => {
    // Free pixel edit sets plateWatermarked=true
    mockGetCurrentSubscription.mockResolvedValueOnce({
      planType: 'free',
      status: 'active',
      periodEnd: FUTURE_PERIOD_END,
    });
    mockFindFirst.mockResolvedValueOnce({
      id: 't-px-free',
      title: 'Free Pixel',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: { layered: true },
    });
    mockDeduct.mockResolvedValueOnce({
      transactionId: 'tx-px-f',
      subscriptionId: 'sub-1',
      amount: 10,
      planDeducted: 10,
      addonDeducted: 0,
      balanceBefore: 50,
      balanceAfter: 40,
    });
    mockWatermark
      .mockResolvedValueOnce({
        displayUrls: ['https://res.cloudinary.com/demo/wm-px-plate.png'],
        displayPublicIds: ['wm-px-plate'],
        originalUrls: [sampleUri],
        originalPublicIds: ['clean-px-plate'],
        watermarked: true,
      })
      .mockResolvedValueOnce({
        displayUrls: ['https://res.cloudinary.com/demo/wm-px-prev.png'],
        displayPublicIds: ['wm-px-prev'],
        originalUrls: ['https://res.cloudinary.com/demo/clean-px-prev.png'],
        originalPublicIds: ['clean-px-prev'],
        watermarked: true,
      });

    const freePx = await performSurgicalEdit(
      'u-free',
      't-px-free',
      { scope: 'bg', prompt: 'dark studio' },
      { editBasePlate: async () => sampleUri }
    );
    expect(freePx.statusCode).toBe(200);
    expect(
      mockUpdateMany.mock.calls[0]?.[0].data.parameters.plateWatermarked
    ).toBe(true);

    // Active paid pixel edit replaces previously watermarked plate and deletes plateWatermarked
    mockUpdateMany.mockClear();
    mockGetCurrentSubscription.mockResolvedValueOnce({
      planType: 'pro',
      status: 'active',
      periodEnd: FUTURE_PERIOD_END,
    });
    mockFindFirst.mockResolvedValueOnce({
      id: 't-px-paid',
      title: 'Paid Pixel',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 1,
      parameters: { layered: true, plateWatermarked: true },
    });
    mockDeduct.mockResolvedValueOnce({
      transactionId: 'tx-px-p',
      subscriptionId: 'sub-1',
      amount: 10,
      planDeducted: 10,
      addonDeducted: 0,
      balanceBefore: 50,
      balanceAfter: 40,
    });

    const paidPx = await performSurgicalEdit(
      'u-pro',
      't-px-paid',
      { scope: 'bg', prompt: 'clean bright studio' },
      { editBasePlate: async () => sampleUri }
    );
    expect(paidPx.statusCode).toBe(200);
    expect(
      mockUpdateMany.mock.calls[0]?.[0].data.parameters.plateWatermarked
    ).toBeUndefined();
  });

  it('watermarks deterministic edit when surgicalEditWatermarkedEditCount is stale or missing', async () => {
    mockGetCurrentSubscription.mockResolvedValueOnce({
      planType: 'free',
      status: 'active',
      periodEnd: FUTURE_PERIOD_END,
    });
    mockFindFirst.mockResolvedValueOnce({
      id: 't-stale-flag',
      title: 'Stale Surgical Flag',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      originalImageUrl: null,
      editCount: 2,
      parameters: {
        layered: true,
        surgicalEditWatermarked: true,
        surgicalEditWatermarkedEditCount: 1, // stale vs editCount=2
        canvasDocument: {
          schemaVersion: 1,
          canvas: { width: 1280, height: 720, backgroundColor: '#0F1117' },
          layers: [
            {
              id: 'bg-plate',
              type: 'image',
              opacity: 100,
              src: sampleUri,
              transform: {
                x: 0,
                y: 0,
                width: 1280,
                height: 720,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
              visible: true,
              locked: false,
              blendMode: 'normal',
              effects: [],
              name: 'BG',
              originalWidth: 1280,
              originalHeight: 720,
              filters: {
                brightness: 100,
                contrast: 100,
                saturation: 100,
                hue: 0,
                blur: 0,
                sharpen: 0,
              },
            },
          ],
          layerOrder: ['bg-plate'],
        },
      },
    });
    mockWatermark.mockResolvedValueOnce({
      displayUrls: ['https://res.cloudinary.com/demo/wm-stale-fixed.png'],
      displayPublicIds: ['wm-stale-1'],
      originalUrls: ['https://res.cloudinary.com/demo/clean-stale.png'],
      originalPublicIds: ['clean-stale-1'],
      watermarked: true,
    });

    const res = await performSurgicalEdit('u-free', 't-stale-flag', {
      scope: 'text',
      text: 'REWATERMARK',
    });

    expect(res.statusCode).toBe(200);
    expect(mockWatermark).toHaveBeenCalledTimes(1);
    const updateArg = mockUpdateMany.mock.calls[0]?.[0];
    expect(updateArg.data.parameters.surgicalEditWatermarked).toBe(true);
    expect(updateArg.data.parameters.surgicalEditWatermarkedEditCount).toBe(3);
  });

  it('passes skipCleanOriginalUpload: true when watermarking the replacement base plate on pixel surgical edits', async () => {
    mockGetCurrentSubscription.mockResolvedValueOnce({
      planType: 'free',
      status: 'active',
      periodEnd: FUTURE_PERIOD_END,
    });
    mockFindFirst.mockResolvedValueOnce({
      id: 't-px-skip',
      title: 'Skip Clean Plate Upload',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: { layered: true },
    });
    mockDeduct.mockResolvedValueOnce({
      transactionId: 'tx-px-skip',
      subscriptionId: 'sub-1',
      amount: 10,
      planDeducted: 10,
      addonDeducted: 0,
      balanceBefore: 50,
      balanceAfter: 40,
    });
    mockWatermark
      .mockResolvedValueOnce({
        displayUrls: ['https://res.cloudinary.com/demo/wm-plate-only.png'],
        displayPublicIds: ['wm-plate-only'],
        originalUrls: [''],
        originalPublicIds: [''],
        watermarked: true,
      })
      .mockResolvedValueOnce({
        displayUrls: ['https://res.cloudinary.com/demo/wm-prev-only.png'],
        displayPublicIds: ['wm-prev-only'],
        originalUrls: ['https://res.cloudinary.com/demo/clean-prev-only.png'],
        originalPublicIds: ['clean-prev-only'],
        watermarked: true,
      });

    const res = await performSurgicalEdit(
      'u-free',
      't-px-skip',
      { scope: 'bg', prompt: 'clean studio' },
      { editBasePlate: async () => sampleUri }
    );

    expect(res.statusCode).toBe(200);
    expect(mockWatermark).toHaveBeenNthCalledWith(1, 'u-free', [sampleUri], {
      skipCleanOriginalUpload: true,
    });
    expect(mockWatermark).toHaveBeenNthCalledWith(2, 'u-free', [
      expect.stringMatching(/^data:image\/png;base64,/),
    ]);
  });

  it('reflows screenshot-card when edit --scope text moves headline into right-third', async () => {
    mockFindFirst.mockResolvedValueOnce({
      id: 't-reflow',
      title: 'Reflow Test',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: {
        layered: true,
        generationManifest: {
          textLane: 'top-band',
          textPreset: 'beast',
          headline: 'OLD',
          faceBoxes: [{ x: 180, y: 120, width: 320, height: 380 }],
        },
        canvasDocument: {
          schemaVersion: 1,
          canvas: { width: 1280, height: 720, backgroundColor: '#0F1117' },
          layers: [
            {
              id: 'bg-plate',
              name: 'Background Plate',
              type: 'image',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              src: sampleUri,
              originalWidth: 1280,
              originalHeight: 720,
              transform: {
                x: 0,
                y: 0,
                width: 1280,
                height: 720,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
              effects: [],
              filters: {
                brightness: 100,
                contrast: 100,
                saturation: 100,
                hue: 0,
                blur: 0,
                sharpen: 0,
              },
            },
            {
              id: 'screenshot-card',
              name: 'UI Screenshot',
              type: 'image',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              src: sampleUri,
              originalWidth: 486,
              originalHeight: 162,
              transform: {
                x: 691,
                y: 245,
                width: 486,
                height: 162,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
              effects: [],
              filters: {
                brightness: 100,
                contrast: 100,
                saturation: 100,
                hue: 0,
                blur: 0,
                sharpen: 0,
              },
            },
          ],
          layerOrder: ['bg-plate', 'screenshot-card'],
        },
      },
    });

    const res = await performSurgicalEdit('u1', 't-reflow', {
      scope: 'text',
      text: 'REPLACED?',
      preset: 'beast',
      lane: 'right-third',
    });

    expect(res.statusCode).toBe(200);
    const doc = res.body.canvasDocument as {
      layers: Array<{
        id: string;
        transform: { x: number; y: number; width: number; height: number };
      }>;
    };
    const headline = doc.layers.find(l => l.id === 'headline-text')!.transform;
    const shotLayer = doc.layers.find(l => l.id === 'screenshot-card') as {
      originalWidth?: number;
      originalHeight?: number;
      transform: { x: number; y: number; width: number; height: number };
    };
    const shot = shotLayer.transform;
    expect(shotLayer.originalWidth).toBe(486);
    expect(shotLayer.originalHeight).toBe(162);
    const overlap =
      headline.x - 16 < shot.x + shot.width &&
      headline.x + headline.width + 16 > shot.x &&
      headline.y - 16 < shot.y + shot.height &&
      headline.y + headline.height + 16 > shot.y;
    expect(overlap).toBe(false);
    // Neither layer intrudes into YouTube bottom-right duration safe zone
    expect(
      headline.x + headline.width > 1060 && headline.y + headline.height > 620
    ).toBe(false);
    expect(shot.x + shot.width > 1060 && shot.y + shot.height > 620).toBe(
      false
    );
  });

  it('emits non-blocking warning when editing screenshot with ultra-wide (> 2.5:1) image', async () => {
    const wideBuf = await sharp({
      create: {
        width: 600,
        height: 150,
        channels: 4,
        background: { r: 20, g: 20, b: 30, alpha: 1 },
      },
    })
      .png()
      .toBuffer();
    const wideUri = `data:image/png;base64,${wideBuf.toString('base64')}`;

    mockFindFirst.mockResolvedValueOnce({
      id: 't-wide-shot',
      title: 'Wide Shot',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: { layered: true },
    });

    const res = await performSurgicalEdit('u1', 't-wide-shot', {
      scope: 'screenshot',
      asset: wideUri,
    });
    expect(res.statusCode).toBe(200);
    expect(Array.isArray(res.body.warnings)).toBe(true);
    expect((res.body.warnings as string[])[0]).toMatch(/2\.5:1/);
  });

  it('preserves manifest.faceBoxes on detector failure (ok: false), clears on clean empty (ok: true), and sniffs JPEG MIME', async () => {
    const existingFaces = [{ x: 300, y: 110, width: 280, height: 320 }];
    mockFindFirst.mockResolvedValueOnce({
      id: 't-keep-faces',
      title: 'Keep Faces',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: {
        layered: true,
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'beast',
          headline: 'HI',
          faceBoxes: existingFaces,
        },
      },
    });
    mockDeduct.mockResolvedValueOnce({
      transactionId: 'tx-keep-faces',
      subscriptionId: 'sub-1',
      amount: 10,
      planDeducted: 10,
      addonDeducted: 0,
      balanceBefore: 50,
      balanceAfter: 40,
    });

    const jpegBuf = await sharp({
      create: {
        width: 128,
        height: 72,
        channels: 3,
        background: { r: 20, g: 40, b: 80 },
      },
    })
      .jpeg()
      .toBuffer();
    const jpegUri = `data:image/jpeg;base64,${jpegBuf.toString('base64')}`;
    let seenDataUri = '';

    const resFail = await performSurgicalEdit(
      'u1',
      't-keep-faces',
      { scope: 'relight', prompt: 'warm rim light' },
      {
        editBasePlate: async () => jpegUri,
        detectFaces: async uri => {
          seenDataUri = uri;
          return { ok: false, faces: [] };
        },
      }
    );

    expect(resFail.statusCode).toBe(200);
    expect(seenDataUri.startsWith('data:image/jpeg;base64,')).toBe(true);
    const updateFail = mockUpdateMany.mock.calls[0]?.[0];
    expect(updateFail.data.parameters.generationManifest.faceBoxes).toEqual(
      existingFaces
    );

    // Clean empty detection ({ ok: true, faces: [] }) clears removed face boxes
    mockFindFirst.mockResolvedValueOnce({
      id: 't-clear-faces',
      title: 'Clear Faces',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: {
        layered: true,
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'beast',
          headline: 'HI',
          faceBoxes: existingFaces,
        },
      },
    });
    mockDeduct.mockResolvedValueOnce({
      transactionId: 'tx-clear-faces',
      subscriptionId: 'sub-1',
      amount: 10,
      planDeducted: 10,
      addonDeducted: 0,
      balanceBefore: 40,
      balanceAfter: 30,
    });
    const resClear = await performSurgicalEdit(
      'u1',
      't-clear-faces',
      { scope: 'bg', prompt: 'empty studio wall' },
      {
        editBasePlate: async () => sampleUri,
        detectFaces: async () => ({ ok: true, faces: [] }),
      }
    );
    expect(resClear.statusCode).toBe(200);
    const updateClear = mockUpdateMany.mock.calls[1]?.[0];
    expect(
      updateClear.data.parameters.generationManifest.faceBoxes
    ).toBeUndefined();
  });

  it('keeps untouched non-overlapping Studio-dragged screenshot-card pinned when editing logo', async () => {
    const customShotTransform = {
      x: 612,
      y: 290,
      width: 340,
      height: 210,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      skewX: 0,
      skewY: 0,
    };
    mockFindFirst.mockResolvedValueOnce({
      id: 't-stay-put',
      title: 'Stay Put',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: {
        layered: true,
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'beast',
          headline: 'HI',
        },
        canvasDocument: {
          schemaVersion: 1,
          canvas: { width: 1280, height: 720, backgroundColor: '#0F1117' },
          layers: [
            {
              id: 'bg-plate',
              name: 'Background Plate',
              type: 'image',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              src: sampleUri,
              originalWidth: 1280,
              originalHeight: 720,
              transform: {
                x: 0,
                y: 0,
                width: 1280,
                height: 720,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
              effects: [],
              filters: {
                brightness: 100,
                contrast: 100,
                saturation: 100,
                hue: 0,
                blur: 0,
                sharpen: 0,
              },
            },
            {
              id: 'headline-text',
              name: 'Headline Text',
              type: 'text',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              content: 'HI',
              transform: {
                x: 56,
                y: 120,
                width: 420,
                height: 220,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
              effects: [],
            },
            {
              id: 'screenshot-card',
              name: 'UI Screenshot',
              type: 'image',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              src: sampleUri,
              originalWidth: 340,
              originalHeight: 210,
              transform: customShotTransform,
              effects: [],
              filters: {
                brightness: 100,
                contrast: 100,
                saturation: 100,
                hue: 0,
                blur: 0,
                sharpen: 0,
              },
            },
          ],
          layerOrder: ['bg-plate', 'screenshot-card', 'headline-text'],
        },
      },
    });

    const logoRes = await performSurgicalEdit('u1', 't-stay-put', {
      scope: 'logo',
      asset: sampleUri,
    });
    expect(logoRes.statusCode).toBe(200);
    const doc = logoRes.body.canvasDocument as {
      layers: Array<{ id: string; transform: typeof customShotTransform }>;
    };
    const shotAfter = doc.layers.find(
      l => l.id === 'screenshot-card'
    )!.transform;
    expect(shotAfter).toEqual(customShotTransform);
  });

  it('forwards persisted manifest.assetSlot when replacing screenshot-card', async () => {
    const slot = { x: 0.04, y: 0.56, width: 0.34, height: 0.36 };
    mockFindFirst.mockResolvedValueOnce({
      id: 't-slot-keep',
      title: 'Slot Keep',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: {
        layered: true,
        generationManifest: {
          textLane: 'top-band',
          textPreset: 'beast',
          headline: 'TOP',
          assetSlot: slot,
        },
        canvasDocument: {
          schemaVersion: 1,
          canvas: { width: 1280, height: 720, backgroundColor: '#0F1117' },
          layers: [
            {
              id: 'bg-plate',
              name: 'Background Plate',
              type: 'image',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              src: sampleUri,
              originalWidth: 1280,
              originalHeight: 720,
              transform: {
                x: 0,
                y: 0,
                width: 1280,
                height: 720,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
              effects: [],
              filters: {
                brightness: 100,
                contrast: 100,
                saturation: 100,
                hue: 0,
                blur: 0,
                sharpen: 0,
              },
            },
            {
              id: 'headline-text',
              name: 'Headline Text',
              type: 'text',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              content: 'TOP',
              transform: {
                x: 80,
                y: 42,
                width: 1120,
                height: 210,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
              effects: [],
            },
          ],
          layerOrder: ['bg-plate', 'headline-text'],
        },
      },
    });

    const shotRes = await performSurgicalEdit('u1', 't-slot-keep', {
      scope: 'screenshot',
      asset: sampleUri,
    });
    expect(shotRes.statusCode).toBe(200);
    const doc = shotRes.body.canvasDocument as {
      layers: Array<{
        id: string;
        transform: { x: number; y: number; width: number; height: number };
      }>;
    };
    const shotRect = doc.layers.find(
      l => l.id === 'screenshot-card'
    )!.transform;
    expect(shotRect.x).toBe(Math.round(slot.x * 1280));
    expect(shotRect.y).toBe(Math.round(slot.y * 720));
  });

  it('preserves face avoidance on text-only edit without --lane and clears stale manifest flags on remove', async () => {
    const face = { x: 420, y: 190, width: 320, height: 320 };
    mockFindFirst.mockResolvedValueOnce({
      id: 't-tight-top',
      title: 'Tight Top',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: {
        layered: true,
        generationManifest: {
          textLane: 'top-band',
          textPreset: 'beast',
          headline: 'OLD',
          faceBoxes: [face],
          hasLogo: true,
          hasScreenshot: true,
        },
      },
    });

    const textOnly = await performSurgicalEdit('u1', 't-tight-top', {
      scope: 'text',
      text: 'UPDATED',
    });
    expect(textOnly.statusCode).toBe(200);
    const doc = textOnly.body.canvasDocument as {
      layers: Array<{
        id: string;
        transform: { x: number; y: number; width: number; height: number };
      }>;
    };
    const hl = doc.layers.find(l => l.id === 'headline-text')!.transform;
    const hitsFace =
      hl.x < face.x + face.width &&
      hl.x + hl.width > face.x &&
      hl.y < face.y + face.height &&
      hl.y + hl.height > face.y;
    expect(hitsFace).toBe(false);

    mockFindFirst.mockResolvedValueOnce({
      id: 't-rm-flags',
      title: 'Remove Flags',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: {
        layered: true,
        generationManifest: {
          textLane: 'left-third',
          headline: 'BYE',
          hasLogo: true,
          hasScreenshot: true,
        },
      },
    });
    const rmShot = await performSurgicalEdit('u1', 't-rm-flags', {
      scope: 'screenshot',
      remove: true,
    });
    expect(rmShot.statusCode).toBe(200);
    const shotUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    expect(shotUpdate.data.parameters.generationManifest.hasScreenshot).toBe(
      false
    );

    mockFindFirst.mockResolvedValueOnce({
      id: 't-rm-text',
      title: 'Remove Text',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: {
        layered: true,
        generationManifest: {
          textLane: 'left-third',
          headline: 'BYE',
          hasLogo: true,
        },
      },
    });
    const rmText = await performSurgicalEdit('u1', 't-rm-text', {
      scope: 'text',
      remove: true,
    });
    expect(rmText.statusCode).toBe(200);
    const textUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    expect(
      textUpdate.data.parameters.generationManifest.headline
    ).toBeUndefined();
  });
});
