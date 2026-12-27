import sharp from 'sharp';

/**
 * Pure pixel-space mask, alpha, connected-component, and color-sampling engine
 * for 3-Tier Smart Decompose / Magic Grab / Grab Text.
 *
 * Avoids verified sharp@0.34.5 / libvips pitfalls:
 * - Never calls sharp.dilate()/erode() (inverted black-ink-on-white polarity).
 * - Never chains .blur().threshold() or .removeAlpha().joinChannel() in one pipeline.
 * - Never passes effort/quality/colours to .png() (forces lossy palette:true).
 * - Never uses sharp.trim() on RGBA cutouts (off-by-1 & stray alpha=1 speck bugs).
 */

export interface PixelBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ConnectedComponentResult {
  bounds: PixelBounds;
  rgbaCrop: Uint8Array;
  pixelCount: number;
  coverage: number;
}

export interface SampledTextColors {
  fillHex: string;
  strokeHex: string | null;
  strokeWidth: number;
  hasShadow: boolean;
}

/**
 * Compute tight bounding box of visible alpha pixels inside an RGBA buffer.
 * Ignores stray matting specks below `alphaThreshold` (default 24).
 */
export function computeTightAlphaBounds(
  rgba: Uint8Array,
  width: number,
  height: number,
  alphaThreshold = 24,
  pad = 3
): PixelBounds | null {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x++) {
      if ((rgba[rowOffset + x * 4 + 3] ?? 0) > alphaThreshold) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) {
    return null;
  }

  const safePad = Math.max(0, Math.round(pad));
  const x1 = Math.max(0, minX - safePad);
  const y1 = Math.max(0, minY - safePad);
  const x2 = Math.min(width, maxX + 1 + safePad);
  const y2 = Math.min(height, maxY + 1 + safePad);

  return {
    x: x1,
    y: y1,
    width: x2 - x1,
    height: y2 - y1,
  };
}

/**
 * Extract the 1-channel alpha plane from an RGBA buffer.
 */
export function extractAlphaChannel(
  rgba: Uint8Array,
  width: number,
  height: number
): Uint8Array {
  const total = width * height;
  const alpha = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    alpha[i] = rgba[i * 4 + 3] ?? 0;
  }
  return alpha;
}

/**
 * Check whether an RGBA image has meaningful transparency.
 */
export function hasMeaningfulAlpha(
  rgba: Uint8Array,
  width: number,
  height: number,
  threshold = 250
): boolean {
  const total = width * height;
  for (let i = 0; i < total; i++) {
    if ((rgba[i * 4 + 3] ?? 255) < threshold) {
      return true;
    }
  }
  return false;
}

/**
 * Binarize a grayscale/alpha mask to strict 0 (keep) / 255 (erase/foreground).
 */
export function hardenMask(
  grayOrAlpha: Uint8Array,
  threshold = 20
): Uint8Array {
  const out = new Uint8Array(grayOrAlpha.length);
  for (let i = 0; i < grayOrAlpha.length; i++) {
    out[i] = (grayOrAlpha[i] ?? 0) > threshold ? 255 : 0;
  }
  return out;
}

/**
 * Exact separable 1D horizontal + vertical morphological dilation on a binary mask.
 * Expands WHITE (255) pixels outward by `radiusPx`.
 */
export function dilateBinaryMask(
  mask: Uint8Array,
  width: number,
  height: number,
  radiusPx: number
): Uint8Array {
  const r = Math.max(0, Math.round(radiusPx));
  if (r === 0) {
    return hardenMask(mask, 127);
  }

  const horiz = new Uint8Array(width * height);
  // Horizontal sliding window count of white pixels
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let count = 0;
    const initEnd = Math.min(width - 1, r);
    for (let x = 0; x <= initEnd; x++) {
      if ((mask[row + x] ?? 0) > 127) count++;
    }
    for (let x = 0; x < width; x++) {
      horiz[row + x] = count > 0 ? 255 : 0;
      const leave = x - r;
      if (leave >= 0 && (mask[row + leave] ?? 0) > 127) count--;
      const enter = x + r + 1;
      if (enter < width && (mask[row + enter] ?? 0) > 127) count++;
    }
  }

  const out = new Uint8Array(width * height);
  // Vertical sliding window count of white pixels
  for (let x = 0; x < width; x++) {
    let count = 0;
    const initEnd = Math.min(height - 1, r);
    for (let y = 0; y <= initEnd; y++) {
      if ((horiz[y * width + x] ?? 0) > 127) count++;
    }
    for (let y = 0; y < height; y++) {
      out[y * width + x] = count > 0 ? 255 : 0;
      const leave = y - r;
      if (leave >= 0 && (horiz[leave * width + x] ?? 0) > 127) count--;
      const enter = y + r + 1;
      if (enter < height && (horiz[enter * width + x] ?? 0) > 127) count++;
    }
  }

  return out;
}

/**
 * Exact separable morphological erosion on a binary mask (shrinks WHITE pixels by `radiusPx`).
 */
export function erodeBinaryMask(
  mask: Uint8Array,
  width: number,
  height: number,
  radiusPx: number
): Uint8Array {
  const r = Math.max(0, Math.round(radiusPx));
  if (r === 0) {
    return hardenMask(mask, 127);
  }

  const horiz = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let zeroCount = 0;
    const initEnd = Math.min(width - 1, r);
    for (let x = 0; x <= initEnd; x++) {
      if ((mask[row + x] ?? 0) <= 127) zeroCount++;
    }
    for (let x = 0; x < width; x++) {
      const hasEdgeZero = x - r < 0 || x + r >= width;
      horiz[row + x] = !hasEdgeZero && zeroCount === 0 ? 255 : 0;
      const leave = x - r;
      if (leave >= 0 && (mask[row + leave] ?? 0) <= 127) zeroCount--;
      const enter = x + r + 1;
      if (enter < width && (mask[row + enter] ?? 0) <= 127) zeroCount++;
    }
  }

  const out = new Uint8Array(width * height);
  for (let x = 0; x < width; x++) {
    let zeroCount = 0;
    const initEnd = Math.min(height - 1, r);
    for (let y = 0; y <= initEnd; y++) {
      if ((horiz[y * width + x] ?? 0) <= 127) zeroCount++;
    }
    for (let y = 0; y < height; y++) {
      const hasEdgeZero = y - r < 0 || y + r >= height;
      out[y * width + x] = !hasEdgeZero && zeroCount === 0 ? 255 : 0;
      const leave = y - r;
      if (leave >= 0 && (horiz[leave * width + x] ?? 0) <= 127) zeroCount--;
      const enter = y + r + 1;
      if (enter < height && (horiz[enter * width + x] ?? 0) <= 127) zeroCount++;
    }
  }

  return out;
}

/**
 * Shift-union a binary mask down and right by `extraPx` to cover cast drop shadows.
 */
function expandBottomRight(
  mask: Uint8Array,
  width: number,
  height: number,
  extraPx: number
): Uint8Array {
  const shift = Math.max(0, Math.round(extraPx));
  if (shift === 0) return mask;
  const out = new Uint8Array(mask);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if ((mask[row + x] ?? 0) > 127) {
        const yMax = Math.min(height - 1, y + shift);
        const xMax = Math.min(width - 1, x + shift);
        for (let dy = y; dy <= yMax; dy++) {
          const dstRow = dy * width;
          for (let dx = x; dx <= xMax; dx++) {
            out[dstRow + dx] = 255;
          }
        }
      }
    }
  }
  return out;
}

/**
 * Build a clean-plate eraser mask with WHITE (255) = erase, BLACK (0) = keep.
 * Enforces strict order: harden -> dilate (-> optional bottom-right shadow expand -> optional intersect).
 */
export function buildEraserMask(
  alphaOrMask: Uint8Array,
  width: number,
  height: number,
  options: {
    hardenThreshold?: number;
    dilatePx?: number;
    intersectAlpha?: Uint8Array;
    extraBottomRightPx?: number;
  } = {}
): Uint8Array {
  const hardenThreshold = options.hardenThreshold ?? 20;
  const dilatePx = options.dilatePx ?? 12;

  const hardened = hardenMask(alphaOrMask, hardenThreshold);
  let dilated = dilateBinaryMask(hardened, width, height, dilatePx);

  if (options.extraBottomRightPx && options.extraBottomRightPx > 0) {
    dilated = expandBottomRight(
      dilated,
      width,
      height,
      options.extraBottomRightPx
    );
  }

  if (options.intersectAlpha) {
    const alpha = options.intersectAlpha;
    for (let i = 0; i < dilated.length; i++) {
      if ((alpha[i] ?? 0) === 0) {
        dilated[i] = 0;
      }
    }
  }

  return dilated;
}

/**
 * Union any number of same-size masks (binary output: 0 or 255).
 */
export function unionMasks(masks: Uint8Array[], length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (const m of masks) {
    for (let i = 0; i < length; i++) {
      if ((m[i] ?? 0) > 127) out[i] = 255;
    }
  }
  return out;
}

/**
 * Detect whether a grabbed sub-object mask protrudes beyond the parent cutout's alpha boundary.
 * Checks what fraction of `subMask > 128` perimeter pixels touch `sourceAlpha <= 15`.
 */
export function isProtrudingMask(
  subMask: Uint8Array,
  sourceAlpha: Uint8Array,
  width: number,
  height: number,
  thresholdRatio = 0.2
): boolean {
  let perimeterPixels = 0;
  let touchingTransparent = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if ((subMask[idx] ?? 0) <= 128) continue;

      const leftSub = x > 0 ? (subMask[idx - 1] ?? 0) > 128 : false;
      const rightSub = x < width - 1 ? (subMask[idx + 1] ?? 0) > 128 : false;
      const upSub = y > 0 ? (subMask[idx - width] ?? 0) > 128 : false;
      const downSub =
        y < height - 1 ? (subMask[idx + width] ?? 0) > 128 : false;

      if (leftSub && rightSub && upSub && downSub) continue; // interior pixel
      perimeterPixels++;

      const touchesVoid =
        (x > 0 && (sourceAlpha[idx - 1] ?? 0) <= 15) ||
        (x < width - 1 && (sourceAlpha[idx + 1] ?? 0) <= 15) ||
        (y > 0 && (sourceAlpha[idx - width] ?? 0) <= 15) ||
        (y < height - 1 && (sourceAlpha[idx + width] ?? 0) <= 15) ||
        x === 0 ||
        x === width - 1 ||
        y === 0 ||
        y === height - 1;

      if (touchesVoid) {
        touchingTransparent++;
      }
    }
  }

  if (perimeterPixels === 0) return false;
  return touchingTransparent / perimeterPixels > thresholdRatio;
}

/**
 * Re-apply a parent layer's alpha channel to an erased RGBA buffer so transparent
 * areas never turn opaque after eraser inference. When `exteriorSubtractMask` is
 * supplied (protruding sub-grab), pixels marked in that mask outside the body stay transparent.
 */
export function restoreSourceAlpha(
  erasedRgba: Uint8Array,
  sourceAlpha: Uint8Array,
  width: number,
  height: number,
  exteriorSubtractMask?: Uint8Array
): Uint8Array {
  const out = new Uint8Array(erasedRgba);
  const total = width * height;
  for (let i = 0; i < total; i++) {
    let a = sourceAlpha[i] ?? 0;
    if (exteriorSubtractMask && (exteriorSubtractMask[i] ?? 0) > 128) {
      a = 0;
    }
    out[i * 4 + 3] = a;
  }
  return out;
}

/**
 * Extract 8-connected foreground components from a soft-alpha RGBA cutout.
 * Preserves original 8-bit soft alpha values inside each tight-cropped RGBA buffer
 * while excluding pixels that belong to other components.
 */
export function extractConnectedComponents(
  rgba: Uint8Array,
  width: number,
  height: number,
  options: {
    alphaThreshold?: number;
    minAreaFraction?: number;
    maxComponents?: number;
    pad?: number;
  } = {}
): ConnectedComponentResult[] {
  const alphaThreshold = options.alphaThreshold ?? 30;
  const minAreaFraction = options.minAreaFraction ?? 0.004;
  const maxComponents = options.maxComponents ?? 8;
  const pad = Math.max(0, Math.round(options.pad ?? 3));
  const total = width * height;
  const minPixels = Math.max(1, Math.floor(total * minAreaFraction));

  const labels = new Int32Array(total);
  const stack = new Int32Array(total);
  const components: Array<{
    id: number;
    pixelCount: number;
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
  }> = [];

  let nextLabel = 1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const startIdx = y * width + x;
      if (labels[startIdx] !== 0) continue;
      if ((rgba[startIdx * 4 + 3] ?? 0) <= alphaThreshold) continue;

      const labelId = nextLabel++;
      let sp = 0;
      stack[sp++] = startIdx;
      labels[startIdx] = labelId;

      let pixelCount = 0;
      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;

      while (sp > 0) {
        const idx = stack[--sp]!;
        const cy = Math.floor(idx / width);
        const cx = idx - cy * width;
        pixelCount++;

        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        const y0 = Math.max(0, cy - 1);
        const y1 = Math.min(height - 1, cy + 1);
        const x0 = Math.max(0, cx - 1);
        const x1 = Math.min(width - 1, cx + 1);

        for (let ny = y0; ny <= y1; ny++) {
          const nRow = ny * width;
          for (let nx = x0; nx <= x1; nx++) {
            const nIdx = nRow + nx;
            if (labels[nIdx] !== 0) continue;
            if ((rgba[nIdx * 4 + 3] ?? 0) <= alphaThreshold) continue;
            labels[nIdx] = labelId;
            stack[sp++] = nIdx;
          }
        }
      }

      if (pixelCount >= minPixels) {
        components.push({ id: labelId, pixelCount, minX, minY, maxX, maxY });
      }
    }
  }

  components.sort((a, b) => b.pixelCount - a.pixelCount);
  const selected = components.slice(0, maxComponents);

  return selected.map(comp => {
    const x1 = Math.max(0, comp.minX - pad);
    const y1 = Math.max(0, comp.minY - pad);
    const x2 = Math.min(width, comp.maxX + 1 + pad);
    const y2 = Math.min(height, comp.maxY + 1 + pad);
    const cropW = x2 - x1;
    const cropH = y2 - y1;

    const rgbaCrop = new Uint8Array(cropW * cropH * 4);
    for (let cy = 0; cy < cropH; cy++) {
      const sy = y1 + cy;
      for (let cx = 0; cx < cropW; cx++) {
        const sx = x1 + cx;
        const srcPixel = sy * width + sx;
        const dstIdx = (cy * cropW + cx) * 4;
        const srcIdx = srcPixel * 4;
        const lbl = labels[srcPixel] ?? 0;

        // Include exact component pixels OR soft-alpha fringe pixels not claimed by another component
        if (lbl === comp.id || (lbl === 0 && (rgba[srcIdx + 3] ?? 0) > 0)) {
          rgbaCrop[dstIdx] = rgba[srcIdx] ?? 0;
          rgbaCrop[dstIdx + 1] = rgba[srcIdx + 1] ?? 0;
          rgbaCrop[dstIdx + 2] = rgba[srcIdx + 2] ?? 0;
          rgbaCrop[dstIdx + 3] = rgba[srcIdx + 3] ?? 0;
        }
      }
    }

    return {
      bounds: { x: x1, y: y1, width: cropW, height: cropH },
      rgbaCrop,
      pixelCount: comp.pixelCount,
      coverage: comp.pixelCount / total,
    };
  });
}

/**
 * Compute pixel-level mask IoU and bidirectional containment ratios.
 */
export function computeMaskIoUAndContainment(
  maskA: Uint8Array,
  maskB: Uint8Array
): { iou: number; containmentAInB: number; containmentBInA: number } {
  const len = Math.min(maskA.length, maskB.length);
  let areaA = 0;
  let areaB = 0;
  let intersection = 0;

  for (let i = 0; i < len; i++) {
    const a = (maskA[i] ?? 0) > 127;
    const b = (maskB[i] ?? 0) > 127;
    if (a) areaA++;
    if (b) areaB++;
    if (a && b) intersection++;
  }

  const union = areaA + areaB - intersection;
  return {
    iou: union > 0 ? intersection / union : 0,
    containmentAInB: areaA > 0 ? intersection / areaA : 0,
    containmentBInA: areaB > 0 ? intersection / areaB : 0,
  };
}

/**
 * Assign exclusive pixel ownership iterating strictly front-to-back.
 * Prevents overlapping subjects from double-claiming pixels or leaving double halos.
 */
export function applyExclusiveOwnership(
  masksFrontToBack: Array<{ id: string; mask: Uint8Array }>,
  width: number,
  height: number
): Array<{ id: string; exclusiveMask: Uint8Array; pixelCount: number }> {
  const total = width * height;
  const claimed = new Uint8Array(total);
  const results: Array<{
    id: string;
    exclusiveMask: Uint8Array;
    pixelCount: number;
  }> = [];

  for (const item of masksFrontToBack) {
    const exclusiveMask = new Uint8Array(total);
    let pixelCount = 0;
    for (let i = 0; i < total; i++) {
      const mVal = item.mask[i] ?? 0;
      if (mVal > 20 && (claimed[i] ?? 0) === 0) {
        exclusiveMask[i] = mVal;
        if (mVal > 127) {
          claimed[i] = 1;
        }
        pixelCount++;
      }
    }
    results.push({ id: item.id, exclusiveMask, pixelCount });
  }

  return results;
}

function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
  return (
    '#' +
    [clamp(r), clamp(g), clamp(b)]
      .map(v => v.toString(16).padStart(2, '0'))
      .join('')
  );
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
    : (sorted[mid] ?? 0);
}

function computeOtsuThreshold(distances: Uint8Array): number {
  const hist = new Int32Array(256);
  for (let i = 0; i < distances.length; i++) {
    hist[distances[i] ?? 0] = (hist[distances[i] ?? 0] ?? 0) + 1;
  }

  const total = distances.length;
  let sumAll = 0;
  for (let i = 0; i < 256; i++) sumAll += i * (hist[i] ?? 0);

  let sumBg = 0;
  let wBg = 0;
  let maxVar = -1;
  let bestT = 40;

  for (let t = 0; t < 256; t++) {
    wBg += hist[t] ?? 0;
    if (wBg === 0) continue;
    const wFg = total - wBg;
    if (wFg === 0) break;

    sumBg += t * (hist[t] ?? 0);
    const meanBg = sumBg / wBg;
    const meanFg = (sumAll - sumBg) / wFg;
    const variance = wBg * wFg * (meanBg - meanFg) * (meanBg - meanFg);
    if (variance > maxVar) {
      maxVar = variance;
      bestT = t;
    }
  }

  return Math.max(25, Math.min(200, bestT));
}

function colorDistRgb(
  r1: number,
  g1: number,
  b1: number,
  r2: number,
  g2: number,
  b2: number
): number {
  return Math.sqrt((r1 - r2) ** 2 + (g1 - g2) ** 2 + (b1 - b2) ** 2);
}

/**
 * Deterministically sample fill hex, outer stroke hex/width, and drop-shadow presence
 * from pixels inside a text bounding box (avoids VLM hex hallucinations).
 */
export function sampleTextRegionColors(
  rgba: Uint8Array,
  width: number,
  height: number,
  bbox: PixelBounds
): SampledTextColors {
  const x1 = Math.max(0, Math.floor(bbox.x));
  const y1 = Math.max(0, Math.floor(bbox.y));
  const x2 = Math.min(width, Math.ceil(bbox.x + bbox.width));
  const y2 = Math.min(height, Math.ceil(bbox.y + bbox.height));
  const bw = x2 - x1;
  const bh = y2 - y1;

  if (bw < 4 || bh < 4) {
    return {
      fillHex: '#ffffff',
      strokeHex: null,
      strokeWidth: 0,
      hasShadow: false,
    };
  }

  // 1. Sample 3px outer ring for background median RGB
  const ring = 3;
  const bgR: number[] = [];
  const bgG: number[] = [];
  const bgB: number[] = [];

  for (let y = Math.max(0, y1 - ring); y < Math.min(height, y2 + ring); y++) {
    for (let x = Math.max(0, x1 - ring); x < Math.min(width, x2 + ring); x++) {
      if (x >= x1 && x < x2 && y >= y1 && y < y2) continue;
      const idx = (y * width + x) * 4;
      if ((rgba[idx + 3] ?? 255) < 128) continue;
      bgR.push(rgba[idx] ?? 0);
      bgG.push(rgba[idx + 1] ?? 0);
      bgB.push(rgba[idx + 2] ?? 0);
    }
  }

  // Fallback to bbox perimeter corners if outer ring was empty/transparent
  if (bgR.length === 0) {
    const corners: Array<[number, number]> = [
      [x1, y1],
      [x2 - 1, y1],
      [x1, y2 - 1],
      [x2 - 1, y2 - 1],
    ];
    for (const [cx, cy] of corners) {
      const idx = (cy * width + cx) * 4;
      bgR.push(rgba[idx] ?? 0);
      bgG.push(rgba[idx + 1] ?? 0);
      bgB.push(rgba[idx + 2] ?? 0);
    }
  }

  const refR = medianOf(bgR);
  const refG = medianOf(bgG);
  const refB = medianOf(bgB);

  // 2. Compute L1 distance from background inside bbox -> Otsu threshold -> inkMask
  const total = bw * bh;
  const distances = new Uint8Array(total);
  for (let ly = 0; ly < bh; ly++) {
    const sy = y1 + ly;
    for (let lx = 0; lx < bw; lx++) {
      const sx = x1 + lx;
      const idx = (sy * width + sx) * 4;
      const l1 =
        (Math.abs((rgba[idx] ?? 0) - refR) +
          Math.abs((rgba[idx + 1] ?? 0) - refG) +
          Math.abs((rgba[idx + 2] ?? 0) - refB)) /
        3;
      distances[ly * bw + lx] = Math.min(255, Math.round(l1));
    }
  }

  const otsuT = computeOtsuThreshold(distances);
  const inkMask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    inkMask[i] = (distances[i] ?? 0) >= otsuT ? 255 : 0;
  }

  // 3. Erode ink mask to isolate inner glyph core (fill) from outer rim (stroke)
  const rimPx = Math.max(1, Math.min(8, Math.round(0.06 * bh)));
  const coreMask = erodeBinaryMask(inkMask, bw, bh, rimPx);

  const coreR: number[] = [];
  const coreG: number[] = [];
  const coreB: number[] = [];
  const rimR: number[] = [];
  const rimG: number[] = [];
  const rimB: number[] = [];

  for (let ly = 0; ly < bh; ly++) {
    const sy = y1 + ly;
    for (let lx = 0; lx < bw; lx++) {
      const p = ly * bw + lx;
      if ((inkMask[p] ?? 0) === 0) continue;
      const idx = (sy * width + (x1 + lx)) * 4;
      if ((coreMask[p] ?? 0) > 127) {
        coreR.push(rgba[idx] ?? 0);
        coreG.push(rgba[idx + 1] ?? 0);
        coreB.push(rgba[idx + 2] ?? 0);
      } else {
        rimR.push(rgba[idx] ?? 0);
        rimG.push(rgba[idx + 1] ?? 0);
        rimB.push(rgba[idx + 2] ?? 0);
      }
    }
  }

  // If core is too thin (very small/thin text), sample all ink pixels for fill
  const fillSourceR = coreR.length >= 4 ? coreR : [...coreR, ...rimR];
  const fillSourceG = coreG.length >= 4 ? coreG : [...coreG, ...rimG];
  const fillSourceB = coreB.length >= 4 ? coreB : [...coreB, ...rimB];

  const fillR = fillSourceR.length > 0 ? medianOf(fillSourceR) : 255;
  const fillG = fillSourceG.length > 0 ? medianOf(fillSourceG) : 255;
  const fillB = fillSourceB.length > 0 ? medianOf(fillSourceB) : 255;
  const fillHex = rgbToHex(fillR, fillG, fillB);

  // 4. Detect outer stroke from rim band
  let strokeHex: string | null = null;
  let strokeWidth = 0;

  if (coreR.length >= 4 && rimR.length >= 12) {
    const medRimR = medianOf(rimR);
    const medRimG = medianOf(rimG);
    const medRimB = medianOf(rimB);

    const distToFill = colorDistRgb(
      medRimR,
      medRimG,
      medRimB,
      fillR,
      fillG,
      fillB
    );
    const distToBg = colorDistRgb(medRimR, medRimG, medRimB, refR, refG, refB);

    if (distToFill > 45 && distToBg > 45) {
      let tightCount = 0;
      for (let i = 0; i < rimR.length; i++) {
        if (
          colorDistRgb(
            rimR[i] ?? 0,
            rimG[i] ?? 0,
            rimB[i] ?? 0,
            medRimR,
            medRimG,
            medRimB
          ) < 55
        ) {
          tightCount++;
        }
      }
      if (tightCount / rimR.length >= 0.55) {
        strokeHex = rgbToHex(medRimR, medRimG, medRimB);
        strokeWidth = Math.max(2, Math.min(18, Math.round(rimPx * 1.4)));
      }
    }
  }

  // 5. Simple dark lower-right shadow check outside ink mask
  let shadowHits = 0;
  let shadowChecked = 0;
  const shOff = Math.max(2, Math.min(8, Math.round(bh * 0.08)));
  for (let ly = shOff; ly < bh; ly++) {
    for (let lx = shOff; lx < bw; lx++) {
      const p = ly * bw + lx;
      if ((inkMask[p] ?? 0) > 127) continue;
      if ((inkMask[(ly - shOff) * bw + (lx - shOff)] ?? 0) <= 127) continue;
      shadowChecked++;
      const idx = ((y1 + ly) * width + (x1 + lx)) * 4;
      const lum =
        0.2126 * (rgba[idx] ?? 0) +
        0.7152 * (rgba[idx + 1] ?? 0) +
        0.0722 * (rgba[idx + 2] ?? 0);
      const bgLum = 0.2126 * refR + 0.7152 * refG + 0.0722 * refB;
      if (lum < bgLum - 30) {
        shadowHits++;
      }
    }
  }
  const hasShadow = shadowChecked >= 8 && shadowHits / shadowChecked >= 0.45;

  return { fillHex, strokeHex, strokeWidth, hasShadow };
}

/**
 * Compute padded square ROI box around clicks or a target bbox (k0=2.0 expansion, min 256px)
 * so small sub-objects don't collapse under SAM's 16x ViT downsampling.
 */
export function computeRoiBox(
  target: { clicks?: Array<{ x: number; y: number }>; box?: PixelBounds },
  imgW: number,
  imgH: number,
  expansionFactor = 2.0,
  minCrop = 256
): PixelBounds {
  let bx1: number;
  let by1: number;
  let bx2: number;
  let by2: number;

  if (target.box && target.box.width > 0 && target.box.height > 0) {
    bx1 = target.box.x;
    by1 = target.box.y;
    bx2 = target.box.x + target.box.width;
    by2 = target.box.y + target.box.height;
  } else if (target.clicks && target.clicks.length > 0) {
    bx1 = Math.min(...target.clicks.map(c => c.x));
    by1 = Math.min(...target.clicks.map(c => c.y));
    bx2 = Math.max(...target.clicks.map(c => c.x));
    by2 = Math.max(...target.clicks.map(c => c.y));
  } else {
    return { x: 0, y: 0, width: imgW, height: imgH };
  }

  const cx = (bx1 + bx2) / 2;
  const cy = (by1 + by2) / 2;
  const baseSide = Math.max(bx2 - bx1, by2 - by1);
  const side = Math.min(
    Math.max(imgW, imgH),
    Math.max(minCrop, Math.round(baseSide * expansionFactor))
  );

  const half = side / 2;
  const cropW = Math.min(imgW, side);
  const cropH = Math.min(imgH, side);
  let x = Math.round(cx - cropW / 2);
  let y = Math.round(cy - cropH / 2);

  if (x < 0) x = 0;
  if (y < 0) y = 0;
  if (x + cropW > imgW) x = Math.max(0, imgW - cropW);
  if (y + cropH > imgH) y = Math.max(0, imgH - cropH);

  // If image is smaller than minCrop, clamp cleanly
  const finalW = Math.min(imgW - x, Math.max(1, cropW || Math.round(half * 2)));
  const finalH = Math.min(imgH - y, Math.max(1, cropH || Math.round(half * 2)));

  return { x, y, width: finalW, height: finalH };
}

/**
 * Slice a sub-region from an RGBA buffer and encode as lossless PNG (palette: false).
 */
export async function cropRgbaToPngBuffer(
  rgba: Uint8Array,
  width: number,
  height: number,
  bounds: PixelBounds
): Promise<Buffer> {
  const x1 = Math.max(0, Math.floor(bounds.x));
  const y1 = Math.max(0, Math.floor(bounds.y));
  const x2 = Math.min(width, Math.ceil(bounds.x + bounds.width));
  const y2 = Math.min(height, Math.ceil(bounds.y + bounds.height));
  const cropW = Math.max(1, x2 - x1);
  const cropH = Math.max(1, y2 - y1);

  const crop = Buffer.allocUnsafe(cropW * cropH * 4);
  for (let cy = 0; cy < cropH; cy++) {
    const srcStart = ((y1 + cy) * width + x1) * 4;
    const dstStart = cy * cropW * 4;
    crop.set(rgba.subarray(srcStart, srcStart + cropW * 4), dstStart);
  }

  return sharp(crop, { raw: { width: cropW, height: cropH, channels: 4 } })
    .png({ compressionLevel: 9, palette: false, adaptiveFiltering: true })
    .toBuffer();
}

/**
 * Encode an already-cropped RGBA buffer as lossless PNG (palette: false).
 */
export async function encodeRgbaPngBuffer(
  rgba: Uint8Array,
  width: number,
  height: number
): Promise<Buffer> {
  return sharp(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), {
    raw: { width, height, channels: 4 },
  })
    .png({ compressionLevel: 9, palette: false, adaptiveFiltering: true })
    .toBuffer();
}

/**
 * Encode an opaque RGBA buffer as high-quality JPEG for compact clean-plate storage.
 */
export async function encodeOpaqueJpegBuffer(
  rgba: Uint8Array,
  width: number,
  height: number,
  quality = 92
): Promise<Buffer> {
  return sharp(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), {
    raw: { width, height, channels: 4 },
  })
    .flatten({ background: { r: 0, g: 0, b: 0 } })
    .jpeg({ quality, mozjpeg: true })
    .toBuffer();
}

/**
 * Encode a 1-channel binary mask (white=255 erase, black=0 keep) as lossless PNG.
 * NEVER encode masks as JPEG (compression noise on black pixels triggers false erasure).
 */
export async function encodeBinaryMaskPng(
  mask: Uint8Array,
  width: number,
  height: number
): Promise<Buffer> {
  return sharp(Buffer.from(mask.buffer, mask.byteOffset, mask.byteLength), {
    raw: { width, height, channels: 1 },
  })
    .png({ compressionLevel: 6, palette: false })
    .toBuffer();
}
