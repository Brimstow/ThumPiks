import {
  buildFeatheredOvalMaskSvg,
  buildPostGenPassPrompt,
  computePaddedFaceCropRect,
  getCropMarginFactor,
  isFaceCropPass,
  resolveCropAspectRatio,
} from '../post-gen-polish.pure';

describe('post-gen-polish.pure', () => {
  it('classifies face-crop passes vs full-frame relight', () => {
    expect(isFaceCropPass('pore_restore')).toBe(true);
    expect(isFaceCropPass('glare_fix')).toBe(true);
    expect(isFaceCropPass('expression_swap')).toBe(true);
    expect(isFaceCropPass('relight')).toBe(false);
    expect(getCropMarginFactor('relight')).toBe(0);
    expect(getCropMarginFactor('pore_restore')).toBe(0.6);
    expect(getCropMarginFactor('expression_swap')).toBe(0.65);
  });

  it('builds fixed server-owned prompts with explicit positional mapping for expression_swap', () => {
    const swap = buildPostGenPassPrompt('expression_swap');
    expect(swap).toContain('Image 1');
    expect(swap).toContain('Image 2');
    expect(buildPostGenPassPrompt('pore_restore')).toMatch(/pores/i);
    expect(buildPostGenPassPrompt('glare_fix')).toMatch(/glare/i);
    expect(buildPostGenPassPrompt('relight')).toMatch(/lighting/i);
  });

  it('computes clamped padded face crop rects with 256px minimum and aspect bounds', () => {
    const rect = computePaddedFaceCropRect(
      { x: 0.4, y: 0.2, width: 0.15, height: 0.25 },
      1280,
      720,
      0.6
    );
    expect(rect.left).toBeGreaterThanOrEqual(0);
    expect(rect.top).toBeGreaterThanOrEqual(0);
    expect(rect.left + rect.width).toBeLessThanOrEqual(1280);
    expect(rect.top + rect.height).toBeLessThanOrEqual(720);
    expect(rect.width).toBeGreaterThanOrEqual(256);
    expect(rect.height).toBeGreaterThanOrEqual(256);
    const ratio = rect.width / rect.height;
    expect(ratio).toBeGreaterThanOrEqual(0.74);
    expect(ratio).toBeLessThanOrEqual(1.34);
  });

  it('clamps tiny face near bottom-right corner strictly inside image bounds', () => {
    const rect = computePaddedFaceCropRect(
      { x: 0.96, y: 0.94, width: 0.03, height: 0.04 },
      400,
      300,
      0.6
    );
    expect(rect.left + rect.width).toBe(400);
    expect(rect.top + rect.height).toBe(300);
    expect(rect.width).toBeGreaterThanOrEqual(256);
    expect(rect.height).toBeGreaterThanOrEqual(256);
  });

  it('clamps crop rect when image itself is smaller than 256px', () => {
    const rect = computePaddedFaceCropRect(
      { x: 0.2, y: 0.2, width: 0.5, height: 0.5 },
      180,
      150,
      0.6
    );
    expect(rect.left).toBe(0);
    expect(rect.top).toBe(0);
    expect(rect.width).toBe(180);
    expect(rect.height).toBe(150);
  });

  it('generates feathered radial-gradient oval mask SVG', () => {
    const svg = buildFeatheredOvalMaskSvg(400, 320);
    expect(svg).toContain('<svg');
    expect(svg).toContain('width="400" height="320"');
    expect(svg).toContain('<radialGradient');
    expect(svg).toContain('stop-opacity="0"');
    expect(svg).toContain('<ellipse');
  });

  it('selects closest supported OpenRouter aspect ratio', () => {
    expect(resolveCropAspectRatio(512, 512)).toBe('1:1');
    expect(resolveCropAspectRatio(800, 600)).toBe('4:3');
    expect(resolveCropAspectRatio(600, 800)).toBe('3:4');
    expect(resolveCropAspectRatio(1920, 1080)).toBe('16:9');
  });
});
