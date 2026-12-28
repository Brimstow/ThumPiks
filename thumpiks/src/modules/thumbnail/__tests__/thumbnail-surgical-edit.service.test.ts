jest.mock('sharp', () => jest.requireActual('sharp'));

const mockFindFirst = jest.fn();
const mockUpdate = jest.fn();
const mockDeduct = jest.fn();
const mockRefund = jest.fn();
const mockGetBalance = jest.fn();
const mockStorageUpload = jest.fn();
const mockStorageDelete = jest.fn();
const mockStorageIsAvailable = jest.fn();
const mockWatermark = jest.fn();
const mockBumpCache = jest.fn().mockResolvedValue(2);
const mockSafeFetchBuffer = jest.fn();

jest.mock('../../../utils/safe-fetch.util', () => ({
  safeFetchBuffer: (...args: unknown[]) => mockSafeFetchBuffer(...args),
}));

jest.mock('../../../utils/prisma-factory', () => ({
  getPrisma: jest.fn(() => ({
    thumbnail: {
      findFirst: (...args: unknown[]) => mockFindFirst(...args),
      update: (...args: unknown[]) => mockUpdate(...args),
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

jest.mock('../../storage', () => ({
  getStorageService: jest.fn(() => ({
    isAvailable: (...args: unknown[]) => mockStorageIsAvailable(...args),
    uploadThumbnail: (...args: unknown[]) => mockStorageUpload(...args),
    delete: (...args: unknown[]) => mockStorageDelete(...args),
  })),
}));

jest.mock('../watermark.service', () => ({
  watermarkImageUrls: (...args: unknown[]) => mockWatermark(...args),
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
    mockUpdate.mockResolvedValue({});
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
    expect(mockUpdate).not.toHaveBeenCalled();
  });

  it('watermarks base plate for free users on pixel relight edit and preserves overlay layers', async () => {
    const wmPlateUrl = 'https://res.cloudinary.com/demo/wm-relight-plate.png';
    mockFindFirst.mockResolvedValue({
      id: 't1',
      title: 'Relight Me',
      projectId: 'p1',
      imageUrl: sampleUri,
      displayImageUrl: sampleUri,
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
        originalUrls: [sampleUri],
        originalPublicIds: ['clean-prev'],
        watermarked: true,
      });

    const editBasePlate = jest.fn(async () => sampleUri);
    const res = await performSurgicalEdit(
      'u-free',
      't1',
      { scope: 'relight', prompt: 'warm amber rim light', tier: 'standard' },
      { editBasePlate }
    );
    expect(res.statusCode).toBe(200);
    expect(editBasePlate).toHaveBeenCalledTimes(1);
    const doc = res.body.canvasDocument as {
      layers: Array<{ id: string; src?: string; content?: string }>;
    };
    expect(doc.layers.find(l => l.id === 'bg-plate')?.src).toBe(wmPlateUrl);
    expect(doc.layers.find(l => l.id === 'headline-text')?.content).toBe(
      'KEEP ME'
    );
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
  });
});
