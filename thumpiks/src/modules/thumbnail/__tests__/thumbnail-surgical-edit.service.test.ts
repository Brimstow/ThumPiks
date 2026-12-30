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

  it('applies Typography DNA overrides (--accent-word, --pill-color, --tilt, --italic, --lift-shadow) and preserves existing fill on text-only edits', async () => {
    mockFindFirst.mockResolvedValueOnce({
      id: 't-typo',
      title: 'Typo Edit',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: {
        layered: true,
        canvasDocument: {
          schemaVersion: 1,
          canvas: { width: 1280, height: 720, backgroundColor: '#0F1117' },
          layers: [
            {
              id: 'bg-plate',
              name: 'Background Plate',
              type: 'image',
              src: sampleUri,
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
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
            },
            {
              id: 'headline-text',
              name: 'Headline Text',
              type: 'text',
              content: 'NOT SO FAST',
              fill: '#38BDF8',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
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
            },
          ],
          layerOrder: ['bg-plate', 'headline-text'],
        },
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'clean',
          headline: 'NOT SO FAST',
        },
      },
    });

    const styled = await performSurgicalEdit('u1', 't-typo', {
      scope: 'text',
      accentWord: 'FAST',
      pillColor: '#E11D48',
      tilt: -4,
      italic: true,
      liftShadow: true,
    });
    expect(styled.statusCode).toBe(200);
    const styledUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const styledLayer = styledUpdate.data.parameters.canvasDocument.layers.find(
      (l: { id: string }) => l.id === 'headline-text'
    );
    expect(styledLayer.transform.rotation).toBe(-4);
    expect(styledLayer.fontStyle).toBe('italic');
    expect(styledLayer.liftShadow).toBe(true);
    expect(styledLayer.fill).toBe('#38BDF8');
    expect(styledLayer.styleRuns).toEqual([
      expect.objectContaining({
        start: 7,
        end: 11,
        highlightBg: '#E11D48',
        fill: '#FFFFFF',
      }),
    ]);

    // Text-only edit without preset preserves prior fill (#38BDF8)
    mockFindFirst.mockResolvedValueOnce({
      id: 't-preserve',
      title: 'Preserve Fill',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 1,
      parameters: {
        layered: true,
        canvasDocument: styledUpdate.data.parameters.canvasDocument,
        generationManifest: styledUpdate.data.parameters.generationManifest,
      },
    });
    const renamed = await performSurgicalEdit('u1', 't-preserve', {
      scope: 'text',
      text: 'NO WAY',
    });
    expect(renamed.statusCode).toBe(200);
    const renamedUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const renamedLayer =
      renamedUpdate.data.parameters.canvasDocument.layers.find(
        (l: { id: string }) => l.id === 'headline-text'
      );
    expect(renamedLayer.content).toBe('NO WAY');
    expect(renamedLayer.fill).toBe('#38BDF8');
  });

  it('supports pro tech-creator overrides (line-split, strokeWeight none, gold-gradient, subBadge) without 409 on sub-badge layer', async () => {
    mockFindFirst.mockResolvedValueOnce({
      id: 't-pro-typo',
      title: 'Pro Typo',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: {
        layered: true,
        canvasDocument: {
          schemaVersion: 1,
          canvas: { width: 1280, height: 720, backgroundColor: '#05070B' },
          layers: [
            {
              id: 'bg-plate',
              name: 'Background Plate',
              type: 'image',
              src: sampleUri,
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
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
            },
          ],
          layerOrder: ['bg-plate'],
        },
        generationManifest: {
          textLane: 'top-band',
          textPreset: 'clean',
          headline: 'LOCAL AI WINS',
        },
      },
    });

    const proRes = await performSurgicalEdit('u1', 't-pro-typo', {
      scope: 'text',
      text: 'LOCAL AI WINS',
      emphasisStrategy: 'line-split',
      strokeWeight: 'none',
      fillStyle: 'gold-gradient',
      subBadge: '3 DEVS · 1 BUG',
    });
    expect(proRes.statusCode).toBe(200);
    const proUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const proDoc = proUpdate.data.parameters.canvasDocument;
    const proHl = proDoc.layers.find(
      (l: { id: string }) => l.id === 'headline-text'
    );
    const proBadge = proDoc.layers.find(
      (l: { id: string }) => l.id === 'sub-badge'
    );
    expect(proHl.strokeWidth).toBe(0);
    expect(proHl.fontSize).toBeGreaterThanOrEqual(110);
    expect(proHl.styleRuns[0]?.fillGradient).toEqual({
      top: '#FFF380',
      bottom: '#F59E0B',
    });
    expect(proBadge?.content).toBe('3 DEVS · 1 BUG');

    // Subsequent edit on doc WITH sub-badge must succeed (never 409 UNSUPPORTED_LAYERS)
    // and subBadge: "" removes the sub-badge cleanly.
    mockFindFirst.mockResolvedValueOnce({
      id: 't-pro-clear',
      title: 'Clear Badge',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 1,
      parameters: {
        layered: true,
        canvasDocument: proDoc,
        generationManifest: proUpdate.data.parameters.generationManifest,
      },
    });
    const cleared = await performSurgicalEdit('u1', 't-pro-clear', {
      scope: 'text',
      subBadge: '',
    });
    expect(cleared.statusCode).toBe(200);
    const clearedUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const clearedBadge =
      clearedUpdate.data.parameters.canvasDocument.layers.find(
        (l: { id: string }) => l.id === 'sub-badge'
      );
    expect(clearedBadge).toBeUndefined();
    expect(
      clearedUpdate.data.parameters.generationManifest.subBadge
    ).toBeUndefined();
  });

  it('clears leftover fire hardShadow on clean zero-stroke edits and supports extrude-3d, white-sticker, and mixed case', async () => {
    // v3 Bug #3 regression: fire preset orange hardShadow must clear on --stroke-weight none
    mockFindFirst.mockResolvedValueOnce({
      id: 't-fire-clean',
      title: 'Fire Clean',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: {
        layered: true,
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'fire',
          headline: 'NOT SO FAST',
        },
      },
    });
    const cleanRes = await performSurgicalEdit('u1', 't-fire-clean', {
      scope: 'text',
      emphasisStrategy: 'line-split',
      strokeWeight: 'none',
      fillStyle: 'gold-gradient',
    });
    expect(cleanRes.statusCode).toBe(200);
    const cleanUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const cleanHl = cleanUpdate.data.parameters.canvasDocument.layers.find(
      (l: { id: string }) => l.id === 'headline-text'
    );
    expect(cleanHl.hardShadow).toBeNull();
    expect(cleanHl.liftShadow).toBe(true);
    expect(cleanHl.strokeWidth).toBe(0);

    // Wave 2A: extrude-3d + white-sticker + mixed case
    mockFindFirst.mockResolvedValueOnce({
      id: 't-wave2a',
      title: 'Wave 2A',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: {
        layered: true,
        generationManifest: {
          textLane: 'right-third',
          textPreset: 'beast',
          headline: 'Old Title',
        },
      },
    });
    const waveRes = await performSurgicalEdit('u1', 't-wave2a', {
      scope: 'text',
      text: 'A reset is coming',
      emphasisStrategy: 'weight-hierarchy',
      shadowStyle: 'extrude-3d',
      strokeStyle: 'white-sticker',
      caseStyle: 'mixed',
    });
    expect(waveRes.statusCode).toBe(200);
    const waveUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const waveHl = waveUpdate.data.parameters.canvasDocument.layers.find(
      (l: { id: string }) => l.id === 'headline-text'
    );
    expect(waveHl.content).toBe('A reset is coming');
    expect(waveHl.textTransform).toBe('none');
    expect(waveHl.fontFamily).toBe('Montserrat');
    expect(waveHl.stroke).toBe('#FFFFFF');
    expect(waveHl.extrude3d?.depth).toBe(18);
  });

  it('caches foreground matte per plateHash, reuses on text edits, preserves on front toggle, and invalidates on pixel edits', async () => {
    const fgSvg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720">` +
        `<rect x="520" y="90" width="240" height="630" rx="120" fill="#22c55e" />` +
        `</svg>`
    );
    const sharpMod = jest.requireActual<typeof import('sharp')>('sharp');
    const fgBuf = await sharpMod(fgSvg).png().toBuffer();
    const fgDataUri = `data:image/png;base64,${fgBuf.toString('base64')}`;

    const extractForegroundMatte = jest.fn(async () => ({
      cutoutBuffer: fgBuf,
      plateHash: 'deadbeef01234567',
      model: 'fal-ai/birefnet/v2',
      cached: false,
    }));
    mockSafeFetchBuffer.mockImplementation(async (url: string) =>
      typeof url === 'string' && url.includes('fg-matte-')
        ? fgBuf
        : Buffer.from(sampleUri.split(',')[1]!, 'base64')
    );

    // 1. First behind-subject edit extracts matte once, charges 0 credits, orders foreground-subject after headline-text
    mockFindFirst.mockResolvedValueOnce({
      id: 't-depth-1',
      title: 'Depth Test',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: {
        layered: true,
        generationManifest: {
          textLane: 'top-band',
          textPreset: 'beast',
          headline: 'AI BROKE IT',
        },
      },
    });
    const first = await performSurgicalEdit(
      'u1',
      't-depth-1',
      {
        scope: 'text',
        text: 'AI BROKE IT',
        lane: 'top-band',
        textDepth: 'behind-subject',
      },
      { extractForegroundMatte }
    );
    expect(first.statusCode).toBe(200);
    expect(first.body.creditsCharged).toBe(0);
    expect(extractForegroundMatte).toHaveBeenCalledTimes(1);

    const firstUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const firstParams = firstUpdate.data.parameters;
    const firstDoc = firstParams.canvasDocument;
    const firstManifest = firstParams.generationManifest;
    expect(firstManifest.foregroundMatteUrl).toBeTruthy();
    expect(firstManifest.foregroundMattePlateHash).toBeTruthy();
    const hlIdx = firstDoc.layerOrder.indexOf('headline-text');
    const fgIdx = firstDoc.layerOrder.indexOf('foreground-subject');
    expect(hlIdx).toBeGreaterThanOrEqual(0);
    expect(fgIdx).toBe(hlIdx + 1);
    const firstFg = firstDoc.layers.find(
      (l: { id: string }) => l.id === 'foreground-subject'
    );
    expect(firstFg.visible).toBe(true);

    // 2. Subsequent text edit on the SAME plate reuses cached matte (0 extra matte calls!)
    mockFindFirst.mockResolvedValueOnce({
      id: 't-depth-1',
      title: 'Depth Test',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 1,
      parameters: firstParams,
    });
    const second = await performSurgicalEdit(
      'u1',
      't-depth-1',
      { scope: 'text', text: 'REPLACED?' },
      { extractForegroundMatte }
    );
    expect(second.statusCode).toBe(200);
    expect(extractForegroundMatte).toHaveBeenCalledTimes(1);

    const secondUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const secondParams = secondUpdate.data.parameters;
    const secondHl = secondParams.canvasDocument.layers.find(
      (l: { id: string }) => l.id === 'headline-text'
    );
    expect(secondHl.textDepth).toBe('behind-subject');

    // 3. Toggle back to front keeps cached foregroundMatteUrl & src while hiding layer
    mockFindFirst.mockResolvedValueOnce({
      id: 't-depth-1',
      title: 'Depth Test',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 2,
      parameters: secondParams,
    });
    const toggledFront = await performSurgicalEdit(
      'u1',
      't-depth-1',
      { scope: 'text', textDepth: 'front' },
      { extractForegroundMatte }
    );
    expect(toggledFront.statusCode).toBe(200);
    expect(extractForegroundMatte).toHaveBeenCalledTimes(1);
    const frontUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const frontFg = frontUpdate.data.parameters.canvasDocument.layers.find(
      (l: { id: string }) => l.id === 'foreground-subject'
    );
    expect(frontFg.visible).toBe(false);
    expect(
      frontUpdate.data.parameters.generationManifest.foregroundMatteUrl
    ).toBeTruthy();

    // 4. Pixel scope edit (relight) invalidates stale matte cache and re-mattes when behind-subject is active
    mockDeduct.mockResolvedValueOnce({
      deducted: 3,
      remainingBalance: 97,
      receiptId: 'r-depth-relight',
    });
    mockFindFirst.mockResolvedValueOnce({
      id: 't-depth-1',
      title: 'Depth Test',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 2,
      parameters: secondParams,
    });
    const altPlateBuf = await sharpMod({
      create: {
        width: 1280,
        height: 720,
        channels: 4,
        background: { r: 24, g: 32, b: 48, alpha: 1 },
      },
    })
      .png()
      .toBuffer();
    const altPlateUri = `data:image/png;base64,${altPlateBuf.toString('base64')}`;
    const relit = await performSurgicalEdit(
      'u1',
      't-depth-1',
      { scope: 'relight', prompt: 'dramatic neon rim light' },
      {
        extractForegroundMatte,
        editBasePlate: jest.fn(async () => altPlateUri),
      }
    );
    expect(relit.statusCode).toBe(200);
    expect(extractForegroundMatte).toHaveBeenCalledTimes(2);
    expect(fgDataUri.length).toBeGreaterThan(100);
  });

  it('supports Wave 2B fontFamily, accentDecoration, subBadgeStyle, and frameStyle overrides without 409', async () => {
    mockFindFirst.mockResolvedValueOnce({
      id: 't-wave2b-1',
      title: 'Wave 2B Editorial',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: {
        layered: true,
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'clean',
          headline: 'STOP ERASING DEVS',
        },
      },
    });
    const editorial = await performSurgicalEdit('u1', 't-wave2b-1', {
      scope: 'text',
      text: 'STOP ERASING DEVS',
      fontFamily: 'Playfair Display',
      accentDecoration: 'brush-underline',
      accentColor: '#10B981',
      frameStyle: 'editorial-card',
      subBadge: 'FULL BREAKDOWN',
      subBadgeStyle: 'editorial-card',
    });
    expect(editorial.statusCode).toBe(200);
    expect(editorial.body.creditsCharged).toBe(0);
    const edUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const edParams = edUpdate.data.parameters;
    const edHl = edParams.canvasDocument.layers.find(
      (l: { id: string }) => l.id === 'headline-text'
    );
    expect(edHl.fontFamily).toBe('Playfair Display');
    expect(edHl.fontWeight).toBe(900);
    expect(edHl.accentDecoration).toBe('brush-underline');
    expect(edHl.backingCard).toBeTruthy();

    // Switch to outer-border (and ensure frame-border does not trigger 409 on subsequent edit!)
    mockFindFirst.mockResolvedValueOnce({
      id: 't-wave2b-1',
      title: 'Wave 2B Frame',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 1,
      parameters: edParams,
    });
    const bordered = await performSurgicalEdit('u1', 't-wave2b-1', {
      scope: 'text',
      fontFamily: 'Bangers',
      frameStyle: 'outer-border',
      frameColor: '#F97316',
      subBadgeStyle: 'jagged-brush',
    });
    expect(bordered.statusCode).toBe(200);
    const bUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const bDoc = bUpdate.data.parameters.canvasDocument;
    expect(bDoc.layerOrder[bDoc.layerOrder.length - 1]).toBe('frame-border');
    expect(
      bDoc.layers.find((l: { id: string }) => l.id === 'sub-badge')?.badgeStyle
    ).toBe('jagged-brush');

    // Switch to header-bar on top of existing frame-border (must NOT 409!)
    mockFindFirst.mockResolvedValueOnce({
      id: 't-wave2b-1',
      title: 'Wave 2B Header',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 2,
      parameters: bUpdate.data.parameters,
    });
    const headered = await performSurgicalEdit('u1', 't-wave2b-1', {
      scope: 'text',
      frameStyle: 'header-bar',
      frameColor: '#090D16',
    });
    expect(headered.statusCode).toBe(200);
    const hUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    expect(hUpdate.data.parameters.canvasDocument.layerOrder).toContain(
      'header-bar'
    );
    expect(hUpdate.data.parameters.canvasDocument.layerOrder).not.toContain(
      'frame-border'
    );
  });

  it('supports Wave 2C theme light/dark switching and resets editorial-card tilt to upright', async () => {
    mockFindFirst.mockResolvedValueOnce({
      id: 't-wave2c-1',
      title: 'Light Mode Test',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: {
        layered: true,
        canvasDocument: {
          schemaVersion: 1,
          canvas: { width: 1280, height: 720, backgroundColor: '#0F1117' },
          layers: [
            {
              id: 'bg-plate',
              name: 'Background Plate',
              type: 'image',
              src: sampleUri,
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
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
            },
            {
              id: 'adaptive-scrim',
              name: 'Contrast Scrim',
              type: 'shape',
              shapeType: 'rectangle',
              fill: '#05070B',
              stroke: 'transparent',
              strokeWidth: 0,
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              scrimConfig: {
                direction: 'left',
                color: '#05070B',
                opacity: 0.85,
                coverage: 0.62,
                targetContrast: 7,
              },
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
            },
          ],
          layerOrder: ['bg-plate', 'adaptive-scrim'],
        },
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'clean',
          headline: 'STOP ERASING DEVS',
        },
      },
    });
    const toLight = await performSurgicalEdit('u1', 't-wave2c-1', {
      scope: 'text',
      text: 'STOP ERASING DEVS',
      theme: 'light',
      frameStyle: 'editorial-card',
      accentColor: '#DC2626',
    });
    expect(toLight.statusCode).toBe(200);
    const lUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const lDoc = lUpdate.data.parameters.canvasDocument;
    expect(lDoc.canvas.backgroundColor).toBe('#FFFFFF');
    const lScrim = lDoc.layers.find(
      (l: { id: string }) => l.id === 'adaptive-scrim'
    );
    expect(lScrim.scrimConfig.color).toBe('#FFFFFF');
    const lHl = lDoc.layers.find(
      (l: { id: string }) => l.id === 'headline-text'
    );
    expect(lHl.theme).toBe('light');
    expect(lHl.fill).toBe('#0A0A0A');
    expect(lHl.transform.rotation).toBe(0);
    expect(lHl.backingCard.color).toBe('#FFFFFF');

    // Flip cleanly back to dark
    mockFindFirst.mockResolvedValueOnce({
      id: 't-wave2c-1',
      title: 'Dark Mode Restore',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 1,
      parameters: lUpdate.data.parameters,
    });
    const toDark = await performSurgicalEdit('u1', 't-wave2c-1', {
      scope: 'text',
      theme: 'dark',
    });
    expect(toDark.statusCode).toBe(200);
    const dUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const dDoc = dUpdate.data.parameters.canvasDocument;
    expect(dDoc.canvas.backgroundColor).toBe('#0F1117');
    expect(
      dDoc.layers.find((l: { id: string }) => l.id === 'adaptive-scrim')
        .scrimConfig.color
    ).toBe('#05070B');
  });

  it('preserves chosen headline font on text-only edits and applies standalone frameColor updates', async () => {
    mockFindFirst.mockResolvedValueOnce({
      id: 't-font-keep',
      title: 'Font Keep',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      editCount: 0,
      parameters: {
        layered: true,
        canvasDocument: {
          schemaVersion: 1,
          canvas: { width: 1280, height: 720, backgroundColor: '#0F1117' },
          layers: [
            {
              id: 'bg-plate',
              name: 'Background Plate',
              type: 'image',
              src: sampleUri,
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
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
            },
            {
              id: 'frame-border',
              name: 'Frame Border',
              type: 'shape',
              shapeType: 'rectangle',
              fill: '#F97316',
              stroke: 'transparent',
              strokeWidth: 0,
              visible: true,
              locked: true,
              opacity: 100,
              blendMode: 'normal',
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
              frameBorderConfig: {
                color: '#F97316',
                thickness: 18,
                radius: 20,
              },
            },
            {
              id: 'headline-text',
              name: 'Headline Text',
              type: 'text',
              content: 'BIG STORY',
              fontFamily: 'Playfair Display',
              fontWeight: 700,
              fill: '#FFFFFF',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              transform: {
                x: 56,
                y: 120,
                width: 500,
                height: 220,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
            },
          ],
          layerOrder: ['bg-plate', 'headline-text', 'frame-border'],
        },
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'beast',
          headline: 'BIG STORY',
        },
      },
    });

    const res = await performSurgicalEdit('u1', 't-font-keep', {
      scope: 'text',
      text: 'NEW STORY',
      frameColor: '#22C55E',
    });
    expect(res.statusCode).toBe(200);
    const update =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const doc = update.data.parameters.canvasDocument;
    const hl = doc.layers.find((l: { id: string }) => l.id === 'headline-text');
    const border = doc.layers.find(
      (l: { id: string }) => l.id === 'frame-border'
    );
    expect(hl.fontFamily).toBe('Playfair Display');
    expect(hl.fontWeight).toBe(700);
    expect(border.fill).toBe('#22C55E');
    expect(border.frameBorderConfig.color).toBe('#22C55E');
  });

  it('preserves fillGradient, styleRuns, and extrude3d across single-field edits (PR 53 Qodo #2)', async () => {
    const existingGradient = { top: '#FFE066', bottom: '#F59E0B' };
    const existingExtrude = { depth: 8, dx: 0.45, dy: 0.85, color: '#78350F' };
    const existingRuns = [
      { start: 0, end: 4, fill: '#FACC15', highlightBg: '#DC2626' },
    ];
    mockFindFirst.mockResolvedValue({
      id: 't-preserve-rich',
      userId: 'u1',
      imageUrl: 'https://res.cloudinary.com/demo/plate.png',
      displayImageUrl: 'https://res.cloudinary.com/demo/plate.png',
      parameters: {
        canvasDocument: {
          schemaVersion: 1,
          canvas: { width: 1280, height: 720, backgroundColor: '#05070B' },
          layers: [
            {
              id: 'bg-plate',
              name: 'Background Plate',
              type: 'image',
              src: 'https://res.cloudinary.com/demo/plate.png',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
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
            },
            {
              id: 'headline-text',
              name: 'Headline Text',
              type: 'text',
              content: 'GOLD RUSH!',
              fontFamily: 'Anton',
              fontWeight: 400,
              fill: '#FACC15',
              fillGradient: existingGradient,
              extrude3d: existingExtrude,
              styleRuns: existingRuns,
              stroke: '#0A0A0A',
              strokeWidth: 8,
              hardShadow: { offsetX: 6, offsetY: 6, color: '#000000' },
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              transform: {
                x: 56,
                y: 120,
                width: 500,
                height: 220,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
            },
          ],
          layerOrder: ['bg-plate', 'headline-text'],
        },
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'beast',
          headline: 'GOLD RUSH!',
        },
      },
    });

    for (const patch of [
      { scope: 'text', italic: true },
      { scope: 'text', tilt: -4 },
      { scope: 'text', frameColor: '#FF5500' },
      { scope: 'text', fontFamily: 'Bangers' },
    ]) {
      const res = await performSurgicalEdit('u1', 't-preserve-rich', patch);
      expect(res.statusCode).toBe(200);
      const update =
        mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
      const hl = update.data.parameters.canvasDocument.layers.find(
        (l: { id: string }) => l.id === 'headline-text'
      );
      expect(hl.fillGradient).toEqual(existingGradient);
      expect(hl.extrude3d).toEqual(existingExtrude);
      expect(hl.styleRuns).toEqual(existingRuns);
      expect(hl.stroke).toBe('#0A0A0A');
      expect(hl.strokeWidth).toBe(8);
    }
  });

  it('rejects unmatched accentWord with 400 INVALID_EDIT and accepts punctuation variant (PR 53 Qodo #7)', async () => {
    mockFindFirst.mockResolvedValue({
      id: 't-accent-val',
      userId: 'u1',
      imageUrl: 'https://res.cloudinary.com/demo/plate.png',
      displayImageUrl: 'https://res.cloudinary.com/demo/plate.png',
      parameters: {
        canvasDocument: {
          schemaVersion: 1,
          canvas: { width: 1280, height: 720, backgroundColor: '#05070B' },
          layers: [
            {
              id: 'bg-plate',
              name: 'Background Plate',
              type: 'image',
              src: 'https://res.cloudinary.com/demo/plate.png',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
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
            },
            {
              id: 'headline-text',
              name: 'Headline Text',
              type: 'text',
              content: 'STOP EVERYTHING!',
              fontFamily: 'Anton',
              fontWeight: 400,
              fill: '#FFFFFF',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              transform: {
                x: 56,
                y: 120,
                width: 500,
                height: 220,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
            },
          ],
          layerOrder: ['bg-plate', 'headline-text'],
        },
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'beast',
          headline: 'STOP EVERYTHING!',
        },
      },
    });

    const bad = await performSurgicalEdit('u1', 't-accent-val', {
      scope: 'text',
      accentWord: 'TYPO_MISSING',
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.body.code).toBe('INVALID_EDIT');

    const ok = await performSurgicalEdit('u1', 't-accent-val', {
      scope: 'text',
      accentWord: 'EVERYTHING',
    });
    expect(ok.statusCode).toBe(200);
  });

  it('supports Wave 3A fonts (expected weights) and arrow-curved / arrow-hand-drawn callout scopes', async () => {
    for (const [fontFamily, expectedWeight] of [
      ['Black Ops One', 400],
      ['Chakra Petch', 700],
      ['JetBrains Mono', 800],
      ['Permanent Marker', 400],
    ] as const) {
      mockFindFirst.mockResolvedValueOnce({
        id: `t-w3a-${fontFamily}`,
        userId: 'u1',
        imageUrl: sampleUri,
        displayImageUrl: sampleUri,
        parameters: {
          layered: true,
          canvasDocument: {
            schemaVersion: 1,
            canvas: { width: 1280, height: 720, backgroundColor: '#05070B' },
            layers: [
              {
                id: 'bg-plate',
                name: 'Background Plate',
                type: 'image',
                src: sampleUri,
                visible: true,
                locked: false,
                opacity: 100,
                blendMode: 'normal',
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
              },
              {
                id: 'headline-text',
                name: 'Headline Text',
                type: 'text',
                content: '00:47',
                fontFamily: 'Anton',
                fontWeight: 400,
                fill: '#FFFFFF',
                visible: true,
                locked: false,
                opacity: 100,
                blendMode: 'normal',
                transform: {
                  x: 56,
                  y: 120,
                  width: 500,
                  height: 220,
                  rotation: 0,
                  scaleX: 1,
                  scaleY: 1,
                  skewX: 0,
                  skewY: 0,
                },
              },
            ],
            layerOrder: ['bg-plate', 'headline-text'],
          },
          generationManifest: {
            textLane: 'left-third',
            textPreset: 'beast',
            headline: '00:47',
          },
        },
      });
      const res = await performSurgicalEdit('u1', `t-w3a-${fontFamily}`, {
        scope: 'text',
        fontFamily,
      });
      expect(res.statusCode).toBe(200);
      const update =
        mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
      const hl = update.data.parameters.canvasDocument.layers.find(
        (l: { id: string }) => l.id === 'headline-text'
      );
      expect(hl.fontFamily).toBe(fontFamily);
      expect(hl.fontWeight).toBe(expectedWeight);
    }

    for (const style of ['arrow-curved', 'arrow-hand-drawn'] as const) {
      mockFindFirst.mockResolvedValueOnce({
        id: `t-w3a-${style}`,
        userId: 'u1',
        imageUrl: sampleUri,
        displayImageUrl: sampleUri,
        parameters: {
          layered: true,
          canvasDocument: {
            schemaVersion: 1,
            canvas: { width: 1280, height: 720, backgroundColor: '#05070B' },
            layers: [
              {
                id: 'bg-plate',
                name: 'Background Plate',
                type: 'image',
                src: sampleUri,
                visible: true,
                locked: false,
                opacity: 100,
                blendMode: 'normal',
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
              },
            ],
            layerOrder: ['bg-plate'],
          },
          generationManifest: {
            textLane: 'left-third',
            textPreset: 'beast',
          },
        },
      });
      const calloutRes = await performSurgicalEdit('u1', `t-w3a-${style}`, {
        scope: 'callout',
        calloutStyle: style,
      });
      expect(calloutRes.statusCode).toBe(200);
      const update =
        mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
      const callout = update.data.parameters.canvasDocument.layers.find(
        (l: { id: string }) => l.id === 'callout-shape'
      );
      expect(callout.calloutStyle).toBe(style);
      expect(callout.shapeType).toBe('arrow');
      expect(callout.calloutDirection).toBe('left-to-right');
      expect(callout.stroke).toBe('#0A0A0A');
    }
  });

  it('supports Wave 3B social-card create/update/remove and textMode none', async () => {
    mockFindFirst.mockResolvedValueOnce({
      id: 't-w3b-card',
      userId: 'u1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      parameters: {
        layered: true,
        canvasDocument: {
          schemaVersion: 1,
          canvas: { width: 1280, height: 720, backgroundColor: '#05070B' },
          layers: [
            {
              id: 'bg-plate',
              name: 'Background Plate',
              type: 'image',
              src: sampleUri,
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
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
            },
          ],
          layerOrder: ['bg-plate'],
        },
        generationManifest: { textLane: 'left-third', textPreset: 'beast' },
      },
    });
    const created = await performSurgicalEdit('u1', 't-w3b-card', {
      scope: 'social-card',
      author: 'Jordan',
      handle: '@jordan',
      quote: 'Shipped it in one hour.',
      theme: 'light',
      badgeLabel: 'QUOTE',
      verified: true,
    });
    expect(created.statusCode).toBe(200);
    const createdUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const card = createdUpdate.data.parameters.canvasDocument.layers.find(
      (l: { id: string }) => l.id === 'social-card'
    );
    expect(card.socialCardConfig.quote).toBe('Shipped it in one hour.');
    expect(card.socialCardConfig.verified).toBe(true);

    mockFindFirst.mockResolvedValueOnce({
      id: 't-w3b-zero',
      userId: 'u1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
      parameters: {
        layered: true,
        canvasDocument: {
          schemaVersion: 1,
          canvas: { width: 1280, height: 720, backgroundColor: '#05070B' },
          layers: [
            {
              id: 'bg-plate',
              name: 'Background Plate',
              type: 'image',
              src: sampleUri,
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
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
            },
            {
              id: 'adaptive-scrim',
              name: 'Contrast Scrim',
              type: 'shape',
              shapeType: 'rectangle',
              fill: '#05070B',
              stroke: 'transparent',
              strokeWidth: 0,
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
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
            },
            {
              id: 'headline-text',
              name: 'Headline Text',
              type: 'text',
              content: 'OLD',
              fontFamily: 'Anton',
              fontWeight: 400,
              fill: '#FFFFFF',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              transform: {
                x: 56,
                y: 120,
                width: 500,
                height: 220,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
            },
          ],
          layerOrder: ['bg-plate', 'adaptive-scrim', 'headline-text'],
        },
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'beast',
          headline: 'OLD',
        },
      },
    });
    const zeroRes = await performSurgicalEdit('u1', 't-w3b-zero', {
      scope: 'text',
      textMode: 'none',
    });
    expect(zeroRes.statusCode).toBe(200);
    const zUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const zLayers = zUpdate.data.parameters.canvasDocument.layers;
    expect(
      zLayers.find((l: { id: string }) => l.id === 'headline-text')
    ).toBeUndefined();
    expect(
      zLayers.find((l: { id: string }) => l.id === 'adaptive-scrim')
    ).toBeUndefined();
    expect(zUpdate.data.parameters.generationManifest.headline).toBeUndefined();
  });

  it('places newly created social-card clear of a left-third headline when x/y are omitted', async () => {
    const headlineRect = { x: 56, y: 180, width: 480, height: 200 };
    mockFindFirst.mockResolvedValueOnce({
      id: 't-w3b-card-pos',
      userId: 'u1',
      imageUrl: 'https://res.cloudinary.com/demo/old.png',
      parameters: {
        canvasDocument: {
          width: 1280,
          height: 720,
          backgroundColor: '#000000',
          layers: [
            {
              id: 'bg-plate',
              name: 'Base Plate',
              type: 'image',
              src: 'https://res.cloudinary.com/demo/plate.png',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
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
            },
            {
              id: 'headline-text',
              name: 'Headline Text',
              type: 'text',
              content: 'LEFT HEADLINE',
              fontFamily: 'Black Ops One',
              fontSize: 80,
              fontWeight: 400,
              fill: '#FFFFFF',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              transform: {
                ...headlineRect,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
            },
          ],
          layerOrder: ['bg-plate', 'headline-text'],
        },
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'beast',
          headline: 'LEFT HEADLINE',
        },
      },
    });
    const res = await performSurgicalEdit('u1', 't-w3b-card-pos', {
      scope: 'social-card',
      author: 'Alex Rivera',
      handle: '@alexbuilds',
      quote: 'Zero overlap verified.',
      theme: 'light',
      badgeLabel: 'PROOF',
      verified: true,
    });
    expect(res.statusCode).toBe(200);
    const update =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const card = update.data.parameters.canvasDocument.layers.find(
      (l: { id: string }) => l.id === 'social-card'
    );
    expect(card).toBeDefined();
    const ct = card.transform;
    const overlapX = Math.max(
      0,
      Math.min(ct.x + ct.width, headlineRect.x + headlineRect.width) -
        Math.max(ct.x, headlineRect.x)
    );
    const overlapY = Math.max(
      0,
      Math.min(ct.y + ct.height, headlineRect.y + headlineRect.height) -
        Math.max(ct.y, headlineRect.y)
    );
    expect(overlapX * overlapY).toBe(0);
  });

  it('preserves arrow direction/bend on callout edit, allows clearing handle, and returns 400 on empty textMode headline or missing quote', async () => {
    // 1. Preserve right-to-left arrow direction & bend when editing color only
    mockFindFirst.mockResolvedValueOnce({
      id: 't-qodo-arrow',
      userId: 'u1',
      imageUrl: 'https://res.cloudinary.com/demo/old.png',
      parameters: {
        canvasDocument: {
          width: 1280,
          height: 720,
          backgroundColor: '#000000',
          layers: [
            {
              id: 'bg-plate',
              name: 'Base Plate',
              type: 'image',
              src: 'https://res.cloudinary.com/demo/plate.png',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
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
            },
            {
              id: 'callout-shape',
              name: 'Curved Arrow',
              type: 'shape',
              shapeType: 'arrow',
              calloutStyle: 'arrow-curved',
              calloutDirection: 'right-to-left',
              curveBend: -0.36,
              fill: '#FF2E2E',
              stroke: '#0A0A0A',
              strokeWidth: 4,
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              transform: {
                x: 610,
                y: 220,
                width: 240,
                height: 130,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
            },
          ],
          layerOrder: ['bg-plate', 'callout-shape'],
        },
        generationManifest: {
          textLane: 'right-third',
          textPreset: 'beast',
          headline: 'H',
        },
      },
    });
    const arrowRes = await performSurgicalEdit('u1', 't-qodo-arrow', {
      scope: 'callout',
      calloutStyle: 'arrow-hand-drawn',
      color: '#FFD600',
    });
    expect(arrowRes.statusCode).toBe(200);
    const aUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const updatedArrow = aUpdate.data.parameters.canvasDocument.layers.find(
      (l: { id: string }) => l.id === 'callout-shape'
    );
    expect(updatedArrow.calloutDirection).toBe('right-to-left');
    expect(updatedArrow.curveBend).toBe(-0.36);
    expect(updatedArrow.transform.x).toBe(610);

    // 2. Clearing handle with empty string "" removes handle from socialCardConfig
    mockFindFirst.mockResolvedValueOnce({
      id: 't-qodo-handle',
      userId: 'u1',
      imageUrl: 'https://res.cloudinary.com/demo/old.png',
      parameters: {
        canvasDocument: {
          width: 1280,
          height: 720,
          backgroundColor: '#000000',
          layers: [
            {
              id: 'bg-plate',
              name: 'Base Plate',
              type: 'image',
              src: 'https://res.cloudinary.com/demo/plate.png',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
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
            },
            {
              id: 'social-card',
              name: 'Social Quote Card',
              type: 'shape',
              shapeType: 'rectangle',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              transform: {
                x: 700,
                y: 64,
                width: 520,
                height: 230,
                rotation: -2,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
              socialCardConfig: {
                author: 'Alex',
                handle: '@alex',
                quote: 'Keep quote',
                theme: 'light',
                verified: true,
              },
            },
          ],
          layerOrder: ['bg-plate', 'social-card'],
        },
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'beast',
          headline: 'H',
        },
      },
    });
    const clearHandleRes = await performSurgicalEdit('u1', 't-qodo-handle', {
      scope: 'social-card',
      handle: '',
    });
    expect(clearHandleRes.statusCode).toBe(200);
    const hUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const updatedCard = hUpdate.data.parameters.canvasDocument.layers.find(
      (l: { id: string }) => l.id === 'social-card'
    );
    expect(updatedCard.socialCardConfig.handle).toBeUndefined();

    // 3. Creating social-card without quote returns 400
    mockFindFirst.mockResolvedValueOnce({
      id: 't-qodo-noquote',
      userId: 'u1',
      imageUrl: 'https://res.cloudinary.com/demo/old.png',
      parameters: {
        canvasDocument: {
          width: 1280,
          height: 720,
          backgroundColor: '#000000',
          layers: [],
          layerOrder: [],
        },
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'beast',
          headline: 'H',
        },
      },
    });
    const noQuoteRes = await performSurgicalEdit('u1', 't-qodo-noquote', {
      scope: 'social-card',
      author: 'No Quote Author',
    });
    expect(noQuoteRes.statusCode).toBe(400);

    // 4. Restoring textMode: 'headline' on a zero-text doc without text returns 400
    mockFindFirst.mockResolvedValueOnce({
      id: 't-qodo-empty-hl',
      userId: 'u1',
      imageUrl: 'https://res.cloudinary.com/demo/old.png',
      parameters: {
        canvasDocument: {
          width: 1280,
          height: 720,
          backgroundColor: '#000000',
          layers: [],
          layerOrder: [],
        },
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'beast',
          headline: '',
        },
      },
    });
    const emptyHlRes = await performSurgicalEdit('u1', 't-qodo-empty-hl', {
      scope: 'text',
      textMode: 'headline',
    });
    expect(emptyHlRes.statusCode).toBe(400);
  });

  it('handles geometry-only social-card moves, zero-text removes social-card & persists textMode, blocks title resurrection, and recreates adaptive-scrim on restore', async () => {
    // 1. Geometry-only social-card move succeeds and keeps existing quote
    mockFindFirst.mockResolvedValueOnce({
      id: 't-pr54-geom',
      userId: 'u1',
      imageUrl: 'https://res.cloudinary.com/demo/old.png',
      parameters: {
        canvasDocument: {
          width: 1280,
          height: 720,
          backgroundColor: '#000000',
          layers: [
            {
              id: 'bg-plate',
              name: 'Base Plate',
              type: 'image',
              src: 'https://res.cloudinary.com/demo/plate.png',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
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
            },
            {
              id: 'social-card',
              name: 'Social Quote Card',
              type: 'shape',
              shapeType: 'rectangle',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              transform: {
                x: 700,
                y: 64,
                width: 520,
                height: 230,
                rotation: -2,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
              socialCardConfig: {
                author: 'Alex',
                quote: 'Keep me here.',
                theme: 'light',
                verified: true,
              },
            },
          ],
          layerOrder: ['bg-plate', 'social-card'],
        },
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'beast',
          headline: 'H',
        },
      },
    });
    const geomRes = await performSurgicalEdit('u1', 't-pr54-geom', {
      scope: 'social-card',
      x: 0.1,
      y: 0.2,
    });
    expect(geomRes.statusCode).toBe(200);
    const geomUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    const movedCard = geomUpdate.data.parameters.canvasDocument.layers.find(
      (l: { id: string }) => l.id === 'social-card'
    );
    expect(movedCard.transform.x).toBe(Math.round(0.1 * 1280));
    expect(movedCard.socialCardConfig.quote).toBe('Keep me here.');

    // 2. textMode: 'none' removes social-card (including duplicates) and persists manifest.textMode = 'none'
    mockFindFirst.mockResolvedValueOnce({
      id: 't-pr54-zerotext',
      userId: 'u1',
      title: 'DO NOT RESURRECT',
      imageUrl: 'https://res.cloudinary.com/demo/old.png',
      parameters: {
        canvasDocument: {
          width: 1280,
          height: 720,
          backgroundColor: '#000000',
          layers: [
            {
              id: 'bg-plate',
              name: 'Base Plate',
              type: 'image',
              src: 'https://res.cloudinary.com/demo/plate.png',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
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
            },
            {
              id: 'adaptive-scrim',
              name: 'Contrast Scrim',
              type: 'shape',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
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
            },
            {
              id: 'social-card',
              name: 'Social Quote Card',
              type: 'shape',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              transform: {
                x: 600,
                y: 64,
                width: 520,
                height: 230,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
              socialCardConfig: { author: 'A', quote: 'Gone', theme: 'light' },
            },
            {
              id: 'social-card-copy-1',
              name: 'Social Quote Card Copy',
              type: 'shape',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
              transform: {
                x: 600,
                y: 320,
                width: 520,
                height: 230,
                rotation: 0,
                scaleX: 1,
                scaleY: 1,
                skewX: 0,
                skewY: 0,
              },
              socialCardConfig: {
                author: 'B',
                quote: 'Also gone',
                theme: 'dark',
              },
            },
          ],
          layerOrder: [
            'bg-plate',
            'adaptive-scrim',
            'social-card',
            'social-card-copy-1',
          ],
        },
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'beast',
          headline: 'OLD',
        },
      },
    });
    const zeroRes = await performSurgicalEdit('u1', 't-pr54-zerotext', {
      scope: 'text',
      textMode: 'none',
    });
    expect(zeroRes.statusCode).toBe(200);
    const zUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    expect(zUpdate.data.parameters.generationManifest.textMode).toBe('none');
    expect(zUpdate.data.parameters.canvasDocument.layerOrder).toEqual([
      'bg-plate',
    ]);

    // 3. Subsequent typography-only edit on zero-text doc does NOT resurrect thumbnail.title
    mockFindFirst.mockResolvedValueOnce({
      id: 't-pr54-no-resurrect',
      userId: 'u1',
      title: 'DO NOT RESURRECT',
      imageUrl: 'https://res.cloudinary.com/demo/old.png',
      parameters: {
        canvasDocument: {
          width: 1280,
          height: 720,
          backgroundColor: '#000000',
          layers: [],
          layerOrder: [],
        },
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'beast',
          textMode: 'none',
        },
      },
    });
    const noResurrect = await performSurgicalEdit('u1', 't-pr54-no-resurrect', {
      scope: 'text',
      fontFamily: 'Anton',
    });
    expect(noResurrect.statusCode).toBe(400);

    // 4. Explicit text restore recreates adaptive-scrim right after bg-plate and sets textMode = 'headline'
    mockFindFirst.mockResolvedValueOnce({
      id: 't-pr54-restore-scrim',
      userId: 'u1',
      title: 'DO NOT RESURRECT',
      imageUrl: 'https://res.cloudinary.com/demo/old.png',
      parameters: {
        canvasDocument: {
          width: 1280,
          height: 720,
          backgroundColor: '#000000',
          layers: [
            {
              id: 'bg-plate',
              name: 'Base Plate',
              type: 'image',
              src: 'https://res.cloudinary.com/demo/plate.png',
              visible: true,
              locked: false,
              opacity: 100,
              blendMode: 'normal',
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
            },
          ],
          layerOrder: ['bg-plate'],
        },
        generationManifest: {
          textLane: 'left-third',
          textPreset: 'beast',
          textMode: 'none',
        },
      },
    });
    const restoreRes = await performSurgicalEdit('u1', 't-pr54-restore-scrim', {
      scope: 'text',
      textMode: 'headline',
      text: 'BACK AGAIN',
    });
    expect(restoreRes.statusCode).toBe(200);
    const rUpdate =
      mockUpdateMany.mock.calls[mockUpdateMany.mock.calls.length - 1]?.[0];
    expect(rUpdate.data.parameters.generationManifest.textMode).toBe(
      'headline'
    );
    expect(
      rUpdate.data.parameters.canvasDocument.layers.find(
        (l: { id: string }) => l.id === 'adaptive-scrim'
      )
    ).toBeDefined();
    expect(rUpdate.data.parameters.canvasDocument.layerOrder[1]).toBe(
      'adaptive-scrim'
    );
  });
});
