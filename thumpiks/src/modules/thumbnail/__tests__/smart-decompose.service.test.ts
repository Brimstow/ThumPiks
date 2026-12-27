jest.unmock('sharp');
import sharp from 'sharp';
import {
  SmartDecomposeService,
  ImageInputError,
  MAX_DECOMPOSE_BASE64_BYTES,
} from '../smart-decompose.service';
import type { FalAIService } from '../fal-ai.service';
import type { ReplicateAIService } from '../replicate-ai.service';
import type { OpenRouterAIService } from '../openrouter-ai.service';

async function makeTestPng(
  width: number,
  height: number,
  draw?: (rgba: Buffer) => void
): Promise<{ buffer: Buffer; dataUrl: string }> {
  const rgba = Buffer.alloc(width * height * 4);
  if (draw) {
    draw(rgba);
  } else {
    for (let i = 0; i < width * height; i++) {
      rgba[i * 4] = 30;
      rgba[i * 4 + 1] = 60;
      rgba[i * 4 + 2] = 120;
      rgba[i * 4 + 3] = 255;
    }
  }
  const buffer = await sharp(rgba, { raw: { width, height, channels: 4 } })
    .png({ palette: false })
    .toBuffer();
  return {
    buffer,
    dataUrl: `data:image/png;base64,${buffer.toString('base64')}`,
  };
}

function fillRect(
  rgba: Buffer,
  width: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  color: [number, number, number, number]
) {
  for (let y = y1; y < y2; y++) {
    for (let x = x1; x < x2; x++) {
      const idx = (y * width + x) * 4;
      rgba[idx] = color[0];
      rgba[idx + 1] = color[1];
      rgba[idx + 2] = color[2];
      rgba[idx + 3] = color[3];
    }
  }
}

describe('SmartDecomposeService', () => {
  const makeMocks = () => {
    const falService = {
      isConfigured: jest.fn(() => true),
      isFiboEraser: jest.fn(() => true),
      removeBackground: jest.fn(),
      segmentInteractive: jest.fn(),
      eraseRegion: jest.fn(),
    } as unknown as jest.Mocked<FalAIService>;

    const replicateService = {
      isConfigured: jest.fn(() => true),
      getModelForTool: jest.fn((t: string) => `rep:${t}`),
      removeBackground: jest.fn(),
      eraseRegion: jest.fn(),
      segment: jest.fn(),
      segmentWithGroundedSam: jest.fn(),
    } as unknown as jest.Mocked<ReplicateAIService>;

    const openRouterService = {
      isConfigured: jest.fn(() => true),
      detectForegroundSubjects: jest.fn(),
      extractTextBlocks: jest.fn(),
    } as unknown as jest.Mocked<OpenRouterAIService>;

    const uploadBuffer = jest.fn(
      async (_buf: Buffer, tag: string) => `https://cdn.example.com/${tag}.png`
    );
    const uploadEphemeralUrl = jest.fn(async (s: string) =>
      s.startsWith('http') ? s : 'https://cdn.example.com/eph.png'
    );
    const fetchImageBuffer = jest.fn<Promise<Buffer>, [string]>();

    return {
      falService,
      replicateService,
      openRouterService,
      uploadBuffer,
      uploadEphemeralUrl,
      fetchImageBuffer,
    };
  };

  it('Tier 1 quick decompose uses fal.ai when configured and returns tight-cropped cutouts + clean plate', async () => {
    const mocks = makeMocks();
    const source = await makeTestPng(100, 100);
    const matted = await makeTestPng(100, 100, rgba => {
      fillRect(rgba, 100, 20, 25, 45, 65, [255, 0, 0, 255]);
    });
    const cleanBg = await makeTestPng(100, 100);

    mocks.falService.removeBackground.mockResolvedValue({
      imageUrl: 'https://fal.media/matted.png',
      model: 'fal-ai/birefnet/v2',
    });
    mocks.falService.eraseRegion.mockResolvedValue({
      imageUrl: 'https://fal.media/clean.png',
      model: 'bria/fibo-edit-1.5/eraser',
    });
    mocks.fetchImageBuffer.mockImplementation(async url =>
      url.includes('matted') ? matted.buffer : cleanBg.buffer
    );

    const svc = new SmartDecomposeService(mocks);
    const result = await svc.quickDecompose(source.dataUrl, {
      mode: 'quick',
      userId: 'u1',
    });

    expect(result.provider).toBe('fal');
    expect(result.background.cleanPlateStatus).toBe('clean');
    expect(result.layers).toHaveLength(1);
    expect(result.layers[0]!.bounds).toEqual({
      x: 17,
      y: 22,
      width: 31, // 25 + 6 pad
      height: 46, // 40 + 6 pad
    });
    expect(result.layers[0]!.imageUrl).toContain(
      'https://cdn.example.com/cutout_u1_'
    );
    expect(mocks.replicateService.removeBackground).not.toHaveBeenCalled();
  });

  it('falls back seamlessly to Replicate and returns cleanPlateStatus=fallback when eraser fails', async () => {
    const mocks = makeMocks();
    mocks.falService.isConfigured.mockReturnValue(false);

    const source = await makeTestPng(100, 100);
    const matted = await makeTestPng(100, 100, rgba => {
      fillRect(rgba, 100, 10, 10, 40, 40, [0, 255, 0, 220]);
    });

    mocks.replicateService.removeBackground.mockResolvedValue(
      'https://replicate.delivery/matted.png'
    );
    mocks.replicateService.eraseRegion.mockRejectedValue(
      new Error('Bria eraser temporarily unavailable')
    );
    mocks.fetchImageBuffer.mockResolvedValue(matted.buffer);

    const svc = new SmartDecomposeService(mocks);
    const result = await svc.quickDecompose(source.dataUrl, {
      mode: 'quick',
      userId: 'u2',
    });

    expect(result.provider).toBe('replicate');
    expect(result.background.cleanPlateStatus).toBe('fallback');
    expect(result.background.warning).toBeDefined();
    expect(result.layers).toHaveLength(1);
    expect(result.layers[0]!.bounds).toEqual({
      x: 7,
      y: 7,
      width: 36,
      height: 36,
    });
  });

  it('Tier 1+ multi-object pass enforces exclusive pixel ownership and shares 1 eraser call with Grab Text', async () => {
    const mocks = makeMocks();
    const source = await makeTestPng(100, 100);
    const matted = await makeTestPng(100, 100, rgba => {
      fillRect(rgba, 100, 10, 10, 80, 80, [200, 100, 50, 255]);
    });
    const maskFront = await makeTestPng(100, 100, rgba => {
      fillRect(rgba, 100, 20, 20, 45, 45, [255, 255, 255, 255]);
    });
    const maskBack = await makeTestPng(100, 100, rgba => {
      fillRect(rgba, 100, 15, 15, 75, 75, [255, 255, 255, 255]);
    });
    const cleanBg = await makeTestPng(100, 100);

    mocks.openRouterService.detectForegroundSubjects.mockResolvedValue([
      {
        label: 'Microphone',
        confidence: 0.95,
        zOrder: 1,
        box2d: [200, 200, 450, 450],
      },
      {
        label: 'Creator',
        confidence: 0.92,
        zOrder: 2,
        box2d: [150, 150, 750, 750],
      },
    ]);
    mocks.openRouterService.extractTextBlocks.mockResolvedValue([
      {
        text: 'STOP',
        box2d: [50, 50, 250, 450],
        fontFamily: 'Anton',
        fontWeight: 900,
        fontStyle: 'normal',
        textAlign: 'left',
        isUppercase: true,
        rotationDeg: 0,
        hasOutline: true,
        hasShadow: true,
        confidence: 0.96,
      },
    ]);
    mocks.falService.removeBackground.mockResolvedValue({
      imageUrl: 'https://fal.media/matted.png',
      model: 'fal-ai/birefnet/v2',
    });
    mocks.falService.segmentInteractive.mockResolvedValue({
      masks: [
        { url: 'https://fal.media/mask-front.png', score: 0.98 },
        { url: 'https://fal.media/mask-back.png', score: 0.95 },
      ],
      model: 'fal-ai/sam-3/image',
    });
    mocks.falService.eraseRegion.mockResolvedValue({
      imageUrl: 'https://fal.media/clean.png',
      model: 'bria/fibo-edit-1.5/eraser',
    });
    mocks.fetchImageBuffer.mockImplementation(async url => {
      if (url.includes('matted')) return matted.buffer;
      if (url.includes('mask-front')) return maskFront.buffer;
      if (url.includes('mask-back')) return maskBack.buffer;
      return cleanBg.buffer;
    });

    const svc = new SmartDecomposeService(mocks);
    const result = await svc.quickDecompose(source.dataUrl, {
      mode: 'multi-object',
      includeText: true,
      userId: 'u3',
    });

    expect(result.mode).toBe('multi-object');
    expect(result.layers).toHaveLength(2);
    expect(result.layers.map(l => l.name)).toEqual(['Microphone', 'Creator']);
    expect(result.textBlocks).toHaveLength(1);
    expect(result.textBlocks![0]!.text).toBe('STOP');
    // Crucial COGS optimization: exactly ONE clean-plate eraser call for both subjects + text!
    expect(mocks.falService.eraseRegion).toHaveBeenCalledTimes(1);
  });

  it('Tier 2 magicGrab handles recursive interior grab while preserving parent alpha', async () => {
    const mocks = makeMocks();
    // Transparent cutout parent (subject in [20..80, 20..80], alpha=0 outside)
    const parent = await makeTestPng(100, 100, rgba => {
      fillRect(rgba, 100, 20, 20, 80, 80, [40, 120, 220, 255]);
    });
    // ROI mask covers interior emblem inside parent
    const emblemMask = await makeTestPng(100, 100, rgba => {
      fillRect(rgba, 100, 40, 40, 60, 60, [255, 255, 255, 255]);
    });
    // Simulate Bria eraser returning opaque pixels everywhere (alpha=255)
    const erasedOpaque = await makeTestPng(100, 100, rgba => {
      fillRect(rgba, 100, 0, 0, 100, 100, [40, 120, 220, 255]);
    });

    mocks.falService.segmentInteractive.mockResolvedValue({
      masks: [{ url: 'https://fal.media/emblem-mask.png', score: 0.99 }],
      model: 'fal-ai/sam-3/image',
    });
    mocks.falService.eraseRegion.mockResolvedValue({
      imageUrl: 'https://fal.media/erased.png',
      model: 'bria/fibo-edit-1.5/eraser',
    });
    mocks.fetchImageBuffer.mockImplementation(async url =>
      url.includes('emblem-mask') ? emblemMask.buffer : erasedOpaque.buffer
    );

    const svc = new SmartDecomposeService(mocks);
    const result = await svc.magicGrab(parent.dataUrl, {
      clicks: [{ x: 50, y: 50, label: 1 }],
      eraseFromSource: true,
      userId: 'u4',
    });

    expect(result.cleanPlateStatus).toBe('clean');
    expect(result.grabbedLayer.bounds).toEqual({
      x: 37,
      y: 37,
      width: 26,
      height: 26,
    });
    expect(mocks.falService.eraseRegion).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ preserveAlpha: true })
    );

    // Inspect uploaded updated source buffer to ensure corner (0,0) stayed transparent (alpha=0)
    const srcCall = mocks.uploadBuffer.mock.calls.find(c =>
      c[1].startsWith('grab_src_')
    );
    expect(srcCall).toBeDefined();
    const { data } = await sharp(srcCall![0])
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(data[3]).toBe(0); // Top-left transparent air preserved!
  });

  it('Tier 3 grabText samples pixel fill/stroke colors and skips eraser when eraseFromSource=false', async () => {
    const mocks = makeMocks();
    const source = await makeTestPng(100, 60, rgba => {
      fillRect(rgba, 100, 0, 0, 100, 60, [20, 40, 140, 255]);
      // Black stroke box
      fillRect(rgba, 100, 15, 12, 85, 48, [5, 5, 5, 255]);
      // Yellow text core
      fillRect(rgba, 100, 21, 18, 79, 42, [255, 230, 0, 255]);
    });

    mocks.openRouterService.extractTextBlocks.mockResolvedValue([
      {
        text: 'EPIC',
        box2d: [150, 120, 850, 880],
        fontFamily: 'Anton',
        fontWeight: 900,
        fontStyle: 'normal',
        textAlign: 'center',
        isUppercase: true,
        rotationDeg: 0,
        hasOutline: true,
        hasShadow: false,
        confidence: 0.99,
      },
    ]);

    const svc = new SmartDecomposeService(mocks);
    const result = await svc.grabText(source.dataUrl, {
      eraseFromSource: false,
      userId: 'u5',
    });

    expect(result.cleanPlateStatus).toBe('skipped');
    expect(result.textBlocks).toHaveLength(1);
    expect(result.textBlocks[0]!.fill).toBe('#ffe600');
    expect(result.textBlocks[0]!.stroke).toBe('#050505');
    expect(mocks.falService.eraseRegion).not.toHaveBeenCalled();
  });

  it('rejects oversized base64 payloads with 413 ImageInputError before decoding', async () => {
    const mocks = makeMocks();
    const svc = new SmartDecomposeService(mocks);
    const hugeBase64 = `data:image/png;base64,${'A'.repeat(Math.ceil((MAX_DECOMPOSE_BASE64_BYTES * 4) / 3) + 100)}`;

    await expect(
      svc.quickDecompose(hugeBase64, { mode: 'quick', userId: 'u6' })
    ).rejects.toMatchObject({ name: 'ImageInputError', statusCode: 413 });
  });

  it('rejects decompression-bomb PNG exceeding 16MP limit with 400 ImageInputError', async () => {
    const mocks = makeMocks();
    // Tiny solid-color 4200x4200 PNG (> 16,777,216 pixels)
    const bombBuf = await sharp({
      create: {
        width: 4200,
        height: 4200,
        channels: 3,
        background: { r: 0, g: 0, b: 0 },
      },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();
    const bombUrl = `data:image/png;base64,${bombBuf.toString('base64')}`;

    const svc = new SmartDecomposeService(mocks);
    await expect(
      svc.quickDecompose(bombUrl, { mode: 'quick', userId: 'u7' })
    ).rejects.toBeInstanceOf(ImageInputError);
  });

  it('safely resizes downscaled eraser output back to source dimensions', async () => {
    const mocks = makeMocks();
    const source = await makeTestPng(100, 100);
    const matted = await makeTestPng(100, 100, rgba => {
      fillRect(rgba, 100, 20, 20, 50, 50, [255, 0, 0, 255]);
    });
    // Provider returns 50x50 instead of 100x100
    const resizedClean = await makeTestPng(50, 50);

    mocks.falService.removeBackground.mockResolvedValue({
      imageUrl: 'https://fal.media/matted.png',
      model: 'fal-ai/birefnet/v2',
    });
    mocks.falService.eraseRegion.mockResolvedValue({
      imageUrl: 'https://fal.media/clean-50.png',
      model: 'bria/fibo-edit-1.5/eraser',
    });
    mocks.fetchImageBuffer.mockImplementation(async url =>
      url.includes('matted') ? matted.buffer : resizedClean.buffer
    );

    const svc = new SmartDecomposeService(mocks);
    const result = await svc.quickDecompose(source.dataUrl, {
      mode: 'quick',
      userId: 'u8',
    });

    expect(result.background.cleanPlateStatus).toBe('clean');
    const bgUpload = mocks.uploadBuffer.mock.calls.find(c =>
      c[1].startsWith('bg_')
    );
    expect(bgUpload).toBeDefined();
    const meta = await sharp(bgUpload![0]).metadata();
    expect(meta.width).toBe(100);
    expect(meta.height).toBe(100);
  });

  it('isolates transient OCR failures during includeText so matting still succeeds', async () => {
    const mocks = makeMocks();
    const source = await makeTestPng(100, 100);
    const matted = await makeTestPng(100, 100, rgba => {
      fillRect(rgba, 100, 20, 20, 50, 50, [255, 0, 0, 255]);
    });
    const cleanBg = await makeTestPng(100, 100);

    mocks.falService.removeBackground.mockResolvedValue({
      imageUrl: 'https://fal.media/matted.png',
      model: 'fal-ai/birefnet/v2',
    });
    mocks.falService.eraseRegion.mockResolvedValue({
      imageUrl: 'https://fal.media/clean.png',
      model: 'bria/fibo-edit-1.5/eraser',
    });
    mocks.openRouterService.extractTextBlocks.mockRejectedValue(
      new Error('OpenRouter 504')
    );
    mocks.fetchImageBuffer.mockImplementation(async url =>
      url.includes('matted') ? matted.buffer : cleanBg.buffer
    );

    const svc = new SmartDecomposeService(mocks);
    const result = await svc.quickDecompose(source.dataUrl, {
      mode: 'quick',
      includeText: true,
      userId: 'u9',
    });

    expect(result.layers).toHaveLength(1);
    expect(result.textStatus).toBe('failed');
    expect(result.textBlocks).toEqual([]);
    expect(result.textWarning).toBeDefined();
  });
});
