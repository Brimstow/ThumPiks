jest.unmock('sharp');

import sharp from 'sharp';
import {
  analyzeImageSharpness,
  computePortraitSharpnessMetrics,
} from '../image-sharpness.util';

/**
 * Build a synthetic grayscale PNG with a uniform flat background and a crisp
 * checkerboard subject patch placed inside the center-upper portrait ROI.
 */
async function createPortraitTestPng(options: {
  width: number;
  height: number;
  bgGray: number;
  patchDark: number;
  patchLight: number;
  cellSize?: number;
}): Promise<Buffer> {
  const {
    width,
    height,
    bgGray,
    patchDark,
    patchLight,
    cellSize = 4,
  } = options;
  const raw = Buffer.alloc(width * height, bgGray);

  // Subject occupies ~10% of the total frame inside the center-upper portrait ROI
  // (>85% of the frame remains a flat studio wall).
  const px0 = Math.floor(width * 0.35);
  const px1 = Math.floor(width * 0.65);
  const py0 = Math.floor(height * 0.22);
  const py1 = Math.floor(height * 0.56);

  for (let y = py0; y < py1; y += 1) {
    for (let x = px0; x < px1; x += 1) {
      const cx = Math.floor((x - px0) / cellSize);
      const cy = Math.floor((y - py0) / cellSize);
      raw[y * width + x] = (cx + cy) % 2 === 0 ? patchLight : patchDark;
    }
  }

  return sharp(raw, {
    raw: { width, height, channels: 1 },
  })
    .png()
    .toBuffer();
}

describe('image-sharpness.util', () => {
  it('classifies a sharp subject centered on a huge smooth flat background as sharp (isBlurry: false)', async () => {
    const sharpPortrait = await createPortraitTestPng({
      width: 512,
      height: 512,
      bgGray: 215,
      patchDark: 45,
      patchLight: 220,
    });

    const result = await analyzeImageSharpness(sharpPortrait);

    expect(result).not.toBeNull();
    expect(result!.isBlurry).toBe(false);
    expect(result!.nonFlatTileCount).toBeGreaterThan(0);
    expect(result!.topQuartileLaplacian).toBeGreaterThanOrEqual(45);
    expect(result!.topQuartileTenengrad).toBeGreaterThanOrEqual(350);
    expect(result!.width).toBe(512);
    expect(result!.height).toBe(512);
  });

  it('classifies the same portrait after heavy blur(6) as blurry (isBlurry: true)', async () => {
    const sharpPortrait = await createPortraitTestPng({
      width: 512,
      height: 512,
      bgGray: 215,
      patchDark: 45,
      patchLight: 220,
    });
    const blurredPortrait = await sharp(sharpPortrait).blur(6).png().toBuffer();

    const result = await analyzeImageSharpness(blurredPortrait);

    expect(result).not.toBeNull();
    expect(result!.isBlurry).toBe(true);
  });

  it('classifies a completely uniform solid 256x256 image as blurry with nonFlatTileCount: 0', async () => {
    const solidPng = await sharp({
      create: {
        width: 256,
        height: 256,
        channels: 3,
        background: { r: 160, g: 160, b: 160 },
      },
    })
      .png()
      .toBuffer();

    const result = await analyzeImageSharpness(solidPng);

    expect(result).not.toBeNull();
    expect(result!.isBlurry).toBe(true);
    expect(result!.nonFlatTileCount).toBe(0);
    expect(result!.topQuartileLaplacian).toBe(0);
    expect(result!.topQuartileTenengrad).toBe(0);
    expect(result!.width).toBe(256);
    expect(result!.height).toBe(256);
  });

  it('classifies a low-key dark sharp portrait (meanTopTileGray < 70) as sharp (isBlurry: false)', async () => {
    const darkSharpPortrait = await createPortraitTestPng({
      width: 512,
      height: 512,
      bgGray: 18,
      patchDark: 20,
      patchLight: 54,
      cellSize: 4,
    });

    const result = await analyzeImageSharpness(darkSharpPortrait);

    expect(result).not.toBeNull();
    expect(result!.meanTopTileGray).toBeLessThan(70);
    expect(result!.nonFlatTileCount).toBeGreaterThan(0);
    expect(result!.isBlurry).toBe(false);
  });

  it('returns null for tiny (< 64x64) images and degenerate/short raw buffers', async () => {
    const tinyPng = await sharp({
      create: {
        width: 32,
        height: 32,
        channels: 3,
        background: { r: 120, g: 120, b: 120 },
      },
    })
      .png()
      .toBuffer();

    expect(await analyzeImageSharpness(tinyPng)).toBeNull();
    expect(
      computePortraitSharpnessMetrics(new Uint8Array(63 * 64), 63, 64)
    ).toBeNull();
    expect(
      computePortraitSharpnessMetrics(new Uint8Array(64 * 63), 64, 63)
    ).toBeNull();
    expect(
      computePortraitSharpnessMetrics(new Uint8Array(100), 64, 64)
    ).toBeNull();
  });

  it('returns null without throwing for invalid or corrupt buffers', async () => {
    await expect(
      analyzeImageSharpness(Buffer.from('not-a-valid-image-buffer'))
    ).resolves.toBeNull();
    await expect(analyzeImageSharpness(Buffer.alloc(0))).resolves.toBeNull();
  });
});
