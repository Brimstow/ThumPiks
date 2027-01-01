import sharp from 'sharp';
import { sharedSharpSemaphore } from './sharp-semaphore.util';

const MIN_DIMENSION = 64;
const ROI_MIN_MARGIN_PX = 8;
const ROI_X_START = 0.15;
const ROI_X_END = 0.85;
const ROI_Y_START = 0.08;
const ROI_Y_END = 0.82;
const GRID_SIZE = 4;
const FLAT_TILE_STD_THRESHOLD = 12;
const LOW_KEY_GRAY_THRESHOLD = 70;
const LOW_KEY_THRESHOLD_SCALE = 0.7;
const LAPLACIAN_BLUR_THRESHOLD = 45;
const TENENGRAD_BLUR_THRESHOLD = 350;
const LAPLACIAN_CENTER_WEIGHT = 4;
const SOBEL_EDGE_WEIGHT = 2;
const TOP_QUARTILE_FRACTION = 0.25;
const ANALYSIS_MAX_DIMENSION = 512;
const MAX_INPUT_PIXELS = 64_000_000;

export interface PortraitSharpnessResult {
  isBlurry: boolean;
  topQuartileLaplacian: number;
  topQuartileTenengrad: number;
  nonFlatTileCount: number;
  meanTopTileGray: number;
  width: number;
  height: number;
}

interface TileSharpnessMetrics {
  stdGray: number;
  meanGray: number;
  lapVar: number;
  tenengrad: number;
}

interface PixelBounds {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

interface TileAccumulators {
  sumGray: number;
  sumGraySq: number;
  sumLap: number;
  sumLapSq: number;
  sumTen: number;
}

interface TileComputation {
  sumGray: number;
  tilePixels: number;
  metrics: TileSharpnessMetrics | null;
}

function pixelAt(grayData: Uint8Array, index: number): number {
  return grayData[index] ?? 0;
}

function resolvePortraitRoi(width: number, height: number): PixelBounds | null {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < MIN_DIMENSION ||
    height < MIN_DIMENSION
  ) {
    return null;
  }

  const x0 = Math.max(ROI_MIN_MARGIN_PX, Math.floor(width * ROI_X_START));
  const x1 = Math.min(width - ROI_MIN_MARGIN_PX, Math.floor(width * ROI_X_END));
  const y0 = Math.max(ROI_MIN_MARGIN_PX, Math.floor(height * ROI_Y_START));
  const y1 = Math.min(
    height - ROI_MIN_MARGIN_PX,
    Math.floor(height * ROI_Y_END)
  );

  if (x1 - x0 < GRID_SIZE || y1 - y0 < GRID_SIZE) {
    return null;
  }

  return { x0, x1, y0, y1 };
}

function accumulatePixelKernel(
  grayData: Uint8Array,
  width: number,
  x: number,
  y: number,
  acc: TileAccumulators
): void {
  const rowOffset = y * width;
  const prevRowOffset = (y - 1) * width;
  const nextRowOffset = (y + 1) * width;

  const center = pixelAt(grayData, rowOffset + x);
  const top = pixelAt(grayData, prevRowOffset + x);
  const bottom = pixelAt(grayData, nextRowOffset + x);
  const left = pixelAt(grayData, rowOffset + x - 1);
  const right = pixelAt(grayData, rowOffset + x + 1);
  const topLeft = pixelAt(grayData, prevRowOffset + x - 1);
  const topRight = pixelAt(grayData, prevRowOffset + x + 1);
  const bottomLeft = pixelAt(grayData, nextRowOffset + x - 1);
  const bottomRight = pixelAt(grayData, nextRowOffset + x + 1);

  acc.sumGray += center;
  acc.sumGraySq += center * center;

  const lap = top + bottom + left + right - LAPLACIAN_CENTER_WEIGHT * center;
  acc.sumLap += lap;
  acc.sumLapSq += lap * lap;

  const gx =
    -topLeft +
    topRight -
    SOBEL_EDGE_WEIGHT * left +
    SOBEL_EDGE_WEIGHT * right -
    bottomLeft +
    bottomRight;
  const gy =
    -topLeft -
    SOBEL_EDGE_WEIGHT * top -
    topRight +
    bottomLeft +
    SOBEL_EDGE_WEIGHT * bottom +
    bottomRight;
  acc.sumTen += gx * gx + gy * gy;
}

function computeTileMetrics(
  grayData: Uint8Array,
  width: number,
  bounds: PixelBounds
): TileComputation {
  const { x0, x1, y0, y1 } = bounds;
  const tilePixels = (x1 - x0) * (y1 - y0);
  if (tilePixels <= 0) {
    return { sumGray: 0, tilePixels: 0, metrics: null };
  }

  const acc: TileAccumulators = {
    sumGray: 0,
    sumGraySq: 0,
    sumLap: 0,
    sumLapSq: 0,
    sumTen: 0,
  };

  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      accumulatePixelKernel(grayData, width, x, y, acc);
    }
  }

  const meanGray = acc.sumGray / tilePixels;
  const stdGray = Math.sqrt(
    Math.max(0, acc.sumGraySq / tilePixels - meanGray * meanGray)
  );
  if (stdGray < FLAT_TILE_STD_THRESHOLD) {
    return { sumGray: acc.sumGray, tilePixels, metrics: null };
  }

  const meanLap = acc.sumLap / tilePixels;
  const lapVar = Math.max(0, acc.sumLapSq / tilePixels - meanLap * meanLap);
  return {
    sumGray: acc.sumGray,
    tilePixels,
    metrics: { stdGray, meanGray, lapVar, tenengrad: acc.sumTen / tilePixels },
  };
}

function collectRoiTiles(
  grayData: Uint8Array,
  width: number,
  roi: PixelBounds
): {
  nonFlatTiles: TileSharpnessMetrics[];
  roiMeanGray: number;
} {
  const roiWidth = roi.x1 - roi.x0;
  const roiHeight = roi.y1 - roi.y0;
  const nonFlatTiles: TileSharpnessMetrics[] = [];
  let roiSumGray = 0;
  let roiPixelCount = 0;

  for (let row = 0; row < GRID_SIZE; row += 1) {
    const y0 = roi.y0 + Math.floor((roiHeight * row) / GRID_SIZE);
    const y1 = roi.y0 + Math.floor((roiHeight * (row + 1)) / GRID_SIZE);

    for (let col = 0; col < GRID_SIZE; col += 1) {
      const x0 = roi.x0 + Math.floor((roiWidth * col) / GRID_SIZE);
      const x1 = roi.x0 + Math.floor((roiWidth * (col + 1)) / GRID_SIZE);
      const tile = computeTileMetrics(grayData, width, { x0, x1, y0, y1 });
      roiSumGray += tile.sumGray;
      roiPixelCount += tile.tilePixels;
      if (tile.metrics) {
        nonFlatTiles.push(tile.metrics);
      }
    }
  }

  return {
    nonFlatTiles,
    roiMeanGray: roiPixelCount > 0 ? roiSumGray / roiPixelCount : 0,
  };
}

function summarizeTopQuartile(nonFlatTiles: TileSharpnessMetrics[]): {
  topQuartileLaplacian: number;
  topQuartileTenengrad: number;
  meanTopTileGray: number;
} {
  const sorted = [...nonFlatTiles].sort((a, b) => b.lapVar - a.lapVar);
  const topCount = Math.max(
    1,
    Math.min(GRID_SIZE, Math.ceil(sorted.length * TOP_QUARTILE_FRACTION))
  );
  const topTiles = sorted.slice(0, topCount);

  let sumTopLap = 0;
  let sumTopTen = 0;
  let sumTopGray = 0;
  for (const tile of topTiles) {
    sumTopLap += tile.lapVar;
    sumTopTen += tile.tenengrad;
    sumTopGray += tile.meanGray;
  }

  return {
    topQuartileLaplacian: sumTopLap / topTiles.length,
    topQuartileTenengrad: sumTopTen / topTiles.length,
    meanTopTileGray: sumTopGray / topTiles.length,
  };
}

/**
 * Pure Functional Core helper: evaluate portrait focus on a single-channel
 * 8-bit grayscale buffer using a 4x4 tiled center-upper portrait ROI.
 *
 * Drops flat background tiles (`stdGray < 12`) so studio walls and creamy bokeh
 * never dilute subject sharpness, then evaluates the top quartile of active
 * tiles with both unclipped 3x3 Laplacian variance and 3x3 Sobel Tenengrad.
 */
export function computePortraitSharpnessMetrics(
  grayData: Uint8Array,
  width: number,
  height: number
): PortraitSharpnessResult | null {
  const roi = resolvePortraitRoi(width, height);
  if (!roi || grayData.length < width * height) {
    return null;
  }

  const { nonFlatTiles, roiMeanGray } = collectRoiTiles(grayData, width, roi);

  if (nonFlatTiles.length === 0) {
    return {
      isBlurry: true,
      topQuartileLaplacian: 0,
      topQuartileTenengrad: 0,
      nonFlatTileCount: 0,
      meanTopTileGray: roiMeanGray,
      width,
      height,
    };
  }

  const { topQuartileLaplacian, topQuartileTenengrad, meanTopTileGray } =
    summarizeTopQuartile(nonFlatTiles);
  const scale =
    meanTopTileGray < LOW_KEY_GRAY_THRESHOLD ? LOW_KEY_THRESHOLD_SCALE : 1;
  const isBlurry =
    topQuartileLaplacian < LAPLACIAN_BLUR_THRESHOLD * scale &&
    topQuartileTenengrad < TENENGRAD_BLUR_THRESHOLD * scale;

  return {
    isBlurry,
    topQuartileLaplacian,
    topQuartileTenengrad,
    nonFlatTileCount: nonFlatTiles.length,
    meanTopTileGray,
    width,
    height,
  };
}

/**
 * Decode an image buffer in a single bounded Sharp pass (auto-oriented, resized
 * to max 512px, 8-bit grayscale raw) and evaluate portrait-ROI sharpness.
 * Returns `null` on decode errors or tiny (< 64px) inputs so callers can safely
 * fall back to upstream quality metrics without failing the upload.
 */
export async function analyzeImageSharpness(
  buffer: Buffer
): Promise<PortraitSharpnessResult | null> {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return null;
  }

  try {
    const { data, info } = await sharedSharpSemaphore.run(() =>
      sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS })
        .rotate()
        .resize(ANALYSIS_MAX_DIMENSION, ANALYSIS_MAX_DIMENSION, {
          fit: 'inside',
          withoutEnlargement: true,
        })
        .greyscale()
        .raw()
        .toBuffer({ resolveWithObject: true })
    );

    return computePortraitSharpnessMetrics(data, info.width, info.height);
  } catch {
    return null;
  }
}
