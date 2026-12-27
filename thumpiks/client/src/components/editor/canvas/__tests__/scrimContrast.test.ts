import {
  contrastRatio,
  hexToRgb,
  relativeLuminance,
  solveScrimOpacityForContrast,
} from '../scrimContrast';

describe('scrimContrast (WCAG 2.2)', () => {
  it('computes exact black and white relative luminance', () => {
    expect(relativeLuminance({ r: 0, g: 0, b: 0 })).toBe(0);
    expect(relativeLuminance({ r: 255, g: 255, b: 255 })).toBeCloseTo(1, 5);
  });

  it('computes 21:1 contrast ratio between pure black and white', () => {
    expect(contrastRatio({ r: 255, g: 255, b: 255 }, { r: 0, g: 0, b: 0 })).toBeCloseTo(21, 5);
  });

  it('parses short hex, full hex, and rgb strings', () => {
    expect(hexToRgb('#fff')).toEqual({ r: 255, g: 255, b: 255 });
    expect(hexToRgb('#00ff00')).toEqual({ r: 0, g: 255, b: 0 });
    expect(hexToRgb('rgba(10, 20, 30, 0.5)')).toEqual({ r: 10, g: 20, b: 30 });
  });

  it('returns 0 opacity when background already meets 7:1 contrast', () => {
    expect(solveScrimOpacityForContrast({ r: 5, g: 5, b: 5 }, '#FFFFFF', '#000000', 7.0)).toBe(0);
  });

  it('solves minimum sRGB scrim opacity reaching >= 7:1 contrast over bright photo', () => {
    const bg = { r: 245, g: 245, b: 245 };
    const alpha = solveScrimOpacityForContrast(bg, '#FFFFFF', '#000000', 7.0);
    expect(alpha).toBeGreaterThan(0.5);
    expect(alpha).toBeLessThan(0.8);

    const effective = {
      r: (1 - alpha) * bg.r,
      g: (1 - alpha) * bg.g,
      b: (1 - alpha) * bg.b,
    };
    expect(contrastRatio({ r: 255, g: 255, b: 255 }, effective)).toBeGreaterThanOrEqual(7.0);
  });
});
