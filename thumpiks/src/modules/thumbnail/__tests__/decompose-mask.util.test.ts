import {
  computeTightAlphaBounds,
  hardenMask,
  dilateBinaryMask,
  erodeBinaryMask,
  buildEraserMask,
  isProtrudingMask,
  restoreSourceAlpha,
  extractConnectedComponents,
  computeMaskIoUAndContainment,
  applyExclusiveOwnership,
  sampleTextRegionColors,
  computeRoiBox,
} from '../decompose-mask.util';

function makeRgba(
  width: number,
  height: number,
  fill: [number, number, number, number] = [0, 0, 0, 0]
): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    buf[i * 4] = fill[0];
    buf[i * 4 + 1] = fill[1];
    buf[i * 4 + 2] = fill[2];
    buf[i * 4 + 3] = fill[3];
  }
  return buf;
}

function fillRect(
  rgba: Uint8Array,
  width: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  color: [number, number, number, number]
): void {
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

describe('decompose-mask.util', () => {
  describe('computeTightAlphaBounds', () => {
    it('ignores stray alpha=1 specks and pads tight bounding box', () => {
      const rgba = makeRgba(100, 100);
      // Stray speck
      rgba[(2 * 100 + 2) * 4 + 3] = 5;
      // Actual object at [20..40, 30..60]
      fillRect(rgba, 100, 20, 30, 40, 60, [255, 0, 0, 255]);

      const bounds = computeTightAlphaBounds(rgba, 100, 100, 24, 3);
      expect(bounds).toEqual({
        x: 17,
        y: 27,
        width: 26, // (40 - 20) + 6
        height: 36, // (60 - 30) + 6
      });
    });

    it('returns null when image is completely transparent', () => {
      const rgba = makeRgba(20, 20);
      expect(computeTightAlphaBounds(rgba, 20, 20)).toBeNull();
    });
  });

  describe('dilateBinaryMask & erodeBinaryMask', () => {
    it('expands WHITE (255) pixels outward — not black (sharp polarity fix)', () => {
      const mask = new Uint8Array(11 * 11);
      mask[5 * 11 + 5] = 255;

      const dilated = dilateBinaryMask(mask, 11, 11, 2);
      expect(dilated[5 * 11 + 5]).toBe(255);
      expect(dilated[3 * 11 + 3]).toBe(255);
      expect(dilated[7 * 11 + 7]).toBe(255);
      expect(dilated[2 * 11 + 5]).toBe(0);
    });

    it('shrinks WHITE (255) pixels inward on erodeBinaryMask', () => {
      const mask = new Uint8Array(11 * 11);
      for (let y = 3; y <= 7; y++) {
        for (let x = 3; x <= 7; x++) {
          mask[y * 11 + x] = 255;
        }
      }

      const eroded = erodeBinaryMask(mask, 11, 11, 1);
      expect(eroded[5 * 11 + 5]).toBe(255);
      expect(eroded[3 * 11 + 3]).toBe(0);
      expect(eroded[4 * 11 + 4]).toBe(255);
    });
  });

  describe('buildEraserMask', () => {
    it('hardens first then dilates and optionally intersects parent alpha', () => {
      const alpha = new Uint8Array(20 * 20);
      // Soft semi-transparent pixel above threshold (25)
      alpha[10 * 20 + 10] = 30;
      const parentAlpha = new Uint8Array(20 * 20);
      for (let y = 10; y < 20; y++) {
        for (let x = 0; x < 20; x++) {
          parentAlpha[y * 20 + x] = 255;
        }
      }

      const mask = buildEraserMask(alpha, 20, 20, {
        hardenThreshold: 20,
        dilatePx: 2,
        intersectAlpha: parentAlpha,
      });

      expect(mask[10 * 20 + 10]).toBe(255);
      expect(mask[12 * 20 + 12]).toBe(255);
      // Clamped out where parent alpha is 0 (y=9)
      expect(mask[9 * 20 + 10]).toBe(0);
    });

    it('supports extraBottomRightPx for drop shadow clearance', () => {
      const alpha = new Uint8Array(20 * 20);
      alpha[5 * 20 + 5] = 255;

      const mask = buildEraserMask(alpha, 20, 20, {
        hardenThreshold: 20,
        dilatePx: 1,
        extraBottomRightPx: 3,
      });

      expect(mask[9 * 20 + 9]).toBe(255); // 5 + 1 + 3
      expect(mask[2 * 20 + 2]).toBe(0);
    });
  });

  describe('isProtrudingMask & restoreSourceAlpha', () => {
    it('detects interior vs protruding sub-masks accurately', () => {
      const sourceAlpha = new Uint8Array(40 * 40);
      for (let y = 10; y < 30; y++) {
        for (let x = 10; x < 30; x++) {
          sourceAlpha[y * 40 + x] = 255;
        }
      }

      // Interior emblem [15..22, 15..22]
      const interior = new Uint8Array(40 * 40);
      for (let y = 15; y < 22; y++) {
        for (let x = 15; x < 22; x++) {
          interior[y * 40 + x] = 255;
        }
      }
      expect(isProtrudingMask(interior, sourceAlpha, 40, 40)).toBe(false);

      // Protruding gadget [25..38, 15..22]
      const protruding = new Uint8Array(40 * 40);
      for (let y = 15; y < 22; y++) {
        for (let x = 25; x < 38; x++) {
          protruding[y * 40 + x] = 255;
        }
      }
      expect(isProtrudingMask(protruding, sourceAlpha, 40, 40)).toBe(true);
    });

    it('restores original alpha and subtracts exterior protrusion pixels', () => {
      const erased = makeRgba(4, 1, [200, 100, 50, 255]);
      const sourceAlpha = new Uint8Array([0, 255, 255, 0]);
      const exteriorSub = new Uint8Array([0, 0, 255, 0]);

      const restored = restoreSourceAlpha(
        erased,
        sourceAlpha,
        4,
        1,
        exteriorSub
      );
      expect(restored[3]).toBe(0);
      expect(restored[7]).toBe(255);
      expect(restored[11]).toBe(0);
      expect(restored[15]).toBe(0);
    });
  });

  describe('extractConnectedComponents', () => {
    it('separates two disconnected subjects with soft alpha preserved and ignores tiny specks', () => {
      const rgba = makeRgba(100, 100);
      // Component 1: 20x20 = 400px (4%)
      fillRect(rgba, 100, 5, 10, 25, 30, [255, 0, 0, 200]);
      // Component 2: 15x15 = 225px (2.25%)
      fillRect(rgba, 100, 60, 50, 75, 65, [0, 255, 0, 180]);
      // Noise speck: 2x2 = 4px (< 0.4% = 40px)
      fillRect(rgba, 100, 90, 90, 92, 92, [0, 0, 255, 255]);

      const comps = extractConnectedComponents(rgba, 100, 100, {
        alphaThreshold: 30,
        minAreaFraction: 0.004,
        maxComponents: 8,
        pad: 2,
      });

      expect(comps).toHaveLength(2);
      expect(comps[0]!.bounds).toEqual({ x: 3, y: 8, width: 24, height: 24 });
      expect(comps[0]!.pixelCount).toBe(400);
      // Verify soft alpha value 200 preserved (not binarized to 255)
      expect(comps[0]!.rgbaCrop[(2 * 24 + 2) * 4 + 3]).toBe(200);
      expect(comps[1]!.bounds).toEqual({ x: 58, y: 48, width: 19, height: 19 });
    });
  });

  describe('computeMaskIoUAndContainment & applyExclusiveOwnership', () => {
    it('computes mask IoU and containment accurately', () => {
      const a = new Uint8Array([255, 255, 255, 255, 0, 0]);
      const b = new Uint8Array([255, 255, 0, 0, 0, 0]);

      const stats = computeMaskIoUAndContainment(a, b);
      expect(stats.iou).toBeCloseTo(0.5);
      expect(stats.containmentBInA).toBeCloseTo(1.0);
      expect(stats.containmentAInB).toBeCloseTo(0.5);
    });

    it('assigns exclusive ownership strictly front-to-back', () => {
      const front = new Uint8Array([0, 255, 255, 0]);
      const back = new Uint8Array([255, 255, 255, 255]);

      const owned = applyExclusiveOwnership(
        [
          { id: 'front', mask: front },
          { id: 'back', mask: back },
        ],
        4,
        1
      );

      expect(Array.from(owned[0]!.exclusiveMask)).toEqual([0, 255, 255, 0]);
      expect(Array.from(owned[1]!.exclusiveMask)).toEqual([255, 0, 0, 255]);
    });
  });

  describe('sampleTextRegionColors', () => {
    it('detects yellow fill and black outer stroke against a blue background', () => {
      const rgba = makeRgba(60, 40, [30, 60, 180, 255]);
      // Black outer stroke block
      fillRect(rgba, 60, 12, 10, 48, 30, [10, 10, 10, 255]);
      // Bright yellow inner fill
      fillRect(rgba, 60, 16, 14, 44, 26, [255, 230, 0, 255]);

      const sampled = sampleTextRegionColors(rgba, 60, 40, {
        x: 10,
        y: 8,
        width: 40,
        height: 24,
      });

      expect(sampled.fillHex).toBe('#ffe600');
      expect(sampled.strokeHex).toBe('#0a0a0a');
      expect(sampled.strokeWidth).toBeGreaterThanOrEqual(2);
    });
  });

  describe('computeRoiBox', () => {
    it('expands small box by 2x with minCrop=256 and clamps to image bounds', () => {
      const roi = computeRoiBox(
        { box: { x: 10, y: 10, width: 40, height: 40 } },
        1280,
        720,
        2.0,
        256
      );
      expect(roi).toEqual({ x: 0, y: 0, width: 256, height: 256 });
    });

    it('centers ROI on click point for tiny target', () => {
      const roi = computeRoiBox(
        { clicks: [{ x: 640, y: 360 }] },
        1280,
        720,
        2.0,
        256
      );
      expect(roi).toEqual({ x: 512, y: 232, width: 256, height: 256 });
    });
  });

  describe('hardenMask', () => {
    it('binarizes values strictly above threshold to 255', () => {
      expect(
        Array.from(hardenMask(new Uint8Array([0, 20, 21, 255]), 20))
      ).toEqual([0, 0, 255, 255]);
    });
  });
});
