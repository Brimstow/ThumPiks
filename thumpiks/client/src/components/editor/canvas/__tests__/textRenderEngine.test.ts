import {
  applyTextTransform,
  computeCenteredCurvedLayout,
  computeCurvedGlyphLayout,
  fitTextLayerTransform,
  hitTestCurvedText,
  isEmojiGrapheme,
  isRtlText,
  layoutFlatTextLines,
  measureTextLayerBounds,
  renderEnhancedTextLayer,
  segmentGraphemes,
} from '../textRenderEngine';
import type { TextLayer } from '../../types/editor.types';

function createMockCtx() {
  const calls: string[] = [];
  const ctx = {
    font: '',
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 0,
    lineJoin: 'miter',
    lineCap: 'butt',
    miterLimit: 10,
    textAlign: 'left',
    textBaseline: 'top',
    direction: 'inherit',
    shadowColor: 'transparent',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    globalAlpha: 1,
    save: jest.fn(() => calls.push('save')),
    restore: jest.fn(() => calls.push('restore')),
    translate: jest.fn(),
    rotate: jest.fn(),
    scale: jest.fn(),
    beginPath: jest.fn(),
    closePath: jest.fn(),
    moveTo: jest.fn(),
    lineTo: jest.fn(),
    quadraticCurveTo: jest.fn(),
    arc: jest.fn(),
    roundRect: jest.fn(),
    fill: jest.fn(() => calls.push('fill')),
    stroke: jest.fn(() => calls.push('stroke')),
    fillText: jest.fn((t: string) => calls.push(`fillText:${t}`)),
    strokeText: jest.fn((t: string) => calls.push(`strokeText:${t}`)),
    measureText: jest.fn((t: string) => ({ width: t.length * 20 })),
    createLinearGradient: jest.fn(() => ({
      addColorStop: jest.fn(),
    })),
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, calls };
}

function makeTextLayer(overrides: Partial<TextLayer> = {}): TextLayer {
  return {
    id: 't1',
    name: 'Title',
    type: 'text',
    visible: true,
    locked: false,
    opacity: 100,
    blendMode: 'normal',
    transform: { x: 0, y: 0, width: 400, height: 120, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
    effects: [],
    content: 'HELLO',
    fontFamily: "'Anton', sans-serif",
    fontSize: 64,
    fontWeight: 900,
    fontStyle: 'normal',
    textAlign: 'center',
    verticalAlign: 'top',
    fill: '#FFFFFF',
    stroke: '#000000',
    strokeWidth: 8,
    letterSpacing: 0,
    lineHeight: 0.95,
    textDecoration: 'none',
    textTransform: 'uppercase',
    outerStroke: true,
    ...overrides,
  };
}

describe('textRenderEngine', () => {
  it('applies text transforms correctly', () => {
    expect(applyTextTransform('hello world', 'uppercase')).toBe('HELLO WORLD');
    expect(applyTextTransform('HELLO', 'lowercase')).toBe('hello');
    expect(applyTextTransform('hello world', 'capitalize')).toBe('Hello World');
    expect(applyTextTransform('HeLLo', 'none')).toBe('HeLLo');
  });

  it('detects emoji graphemes and RTL text', () => {
    expect(isEmojiGrapheme('🔥')).toBe(true);
    expect(isEmojiGrapheme('A')).toBe(false);
    expect(isRtlText('مرحبا بالعالم')).toBe(true);
    expect(isRtlText('HELLO WORLD')).toBe(false);
  });

  it('segments graphemes without splitting emoji', () => {
    const segs = segmentGraphemes('A🔥B');
    expect(segs).toEqual(['A', '🔥', 'B']);
  });

  it('computes scale-invariant curved arc layout and accurate polar hit-testing', () => {
    const { ctx } = createMockCtx();
    const layout = computeCurvedGlyphLayout(ctx, 'YOUTUBE', 48, 50, 0, 200, 100);
    expect(layout.glyphs).toHaveLength(7);
    expect(Number.isFinite(layout.radius)).toBe(true);
    expect(layout.turn).toBeGreaterThan(0);

    // Clicking on the apex glyph should hit
    const mid = layout.glyphs[3];
    expect(hitTestCurvedText(mid.x, mid.y, layout, 48)).toBe(true);

    // Clicking deep inside the hollow circle center should miss
    const centerY = layout.apexY + layout.sign * layout.radius;
    expect(hitTestCurvedText(layout.apexX, centerY, layout, 48)).toBe(false);
  });

  it('runs global multi-pass order on curved text: ALL strokeText before ANY fillText', () => {
    const { ctx, calls } = createMockCtx();
    renderEnhancedTextLayer(ctx, makeTextLayer({ content: 'ABC', curve: 45, strokeWidth: 8 }));

    const strokeIndices = calls
      .map((c, idx) => (c.startsWith('strokeText:') ? idx : -1))
      .filter((i) => i >= 0);
    const fillIndices = calls
      .map((c, idx) => (c.startsWith('fillText:') ? idx : -1))
      .filter((i) => i >= 0);

    expect(strokeIndices).toHaveLength(3);
    expect(fillIndices).toHaveLength(3);
    expect(Math.max(...strokeIndices)).toBeLessThan(Math.min(...fillIndices));
    expect((ctx as unknown as { lineWidth: number }).lineWidth).toBe(16); // doubled for outer-only
    expect((ctx as unknown as { miterLimit: number }).miterLimit).toBe(2);
  });

  it('skips strokeText on emoji graphemes to avoid broken color emoji halos', () => {
    const { ctx, calls } = createMockCtx();
    renderEnhancedTextLayer(ctx, makeTextLayer({ content: 'A🔥', curve: 30, strokeWidth: 6 }));

    expect(calls.filter((c) => c === 'strokeText:A')).toHaveLength(1);
    expect(calls.filter((c) => c === 'strokeText:🔥')).toHaveLength(0);
    expect(calls.filter((c) => c === 'fillText:🔥')).toHaveLength(1);
  });

  it('centers curved layout inside measured bounds including outer stroke pad', () => {
    const { ctx } = createMockCtx();
    const layer = makeTextLayer({ content: 'STOP CODING', curve: 48, strokeWidth: 10 });
    const bounds = measureTextLayerBounds(ctx, layer);
    const { layout } = computeCenteredCurvedLayout(ctx, layer, bounds.width, bounds.height);

    expect(layout.bounds.minX).toBeGreaterThanOrEqual(0);
    expect(layout.bounds.minY).toBeGreaterThanOrEqual(0);
    expect(layout.bounds.maxX).toBeLessThanOrEqual(bounds.width);
    expect(layout.bounds.maxY).toBeLessThanOrEqual(bounds.height);
  });

  it('auto-grows Point Text width while preserving textAlign anchor', () => {
    const { ctx } = createMockCtx();
    const centerLayer = makeTextLayer({
      content: 'LONG THUMBNAIL HEADLINE TEXT',
      autoWidth: true,
      textAlign: 'center',
      transform: { x: 100, y: 100, width: 200, height: 80, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
    });
    const centerFitted = fitTextLayerTransform(centerLayer, ctx);
    expect(centerFitted.width).toBeGreaterThan(200);
    expect(Math.abs(centerFitted.x + centerFitted.width / 2 - 200)).toBeLessThanOrEqual(0.5);

    const leftLayer = makeTextLayer({
      content: 'LONG THUMBNAIL HEADLINE TEXT',
      autoWidth: true,
      textAlign: 'left',
      transform: { x: 100, y: 100, width: 200, height: 80, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
    });
    const leftFitted = fitTextLayerTransform(leftLayer, ctx);
    expect(leftFitted.x).toBe(100);
    expect(leftFitted.width).toBeGreaterThan(200);
  });

  it('wraps Area Text words and long unbroken strings strictly within maxInnerWidth and grows height', () => {
    const { ctx } = createMockCtx();
    const areaLayer = makeTextLayer({
      content: 'STOP CODING SUPERCALIFRAGILISTIC',
      autoWidth: false,
      strokeWidth: 4,
      transform: { x: 50, y: 50, width: 220, height: 90, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
    });
    const lines = layoutFlatTextLines(ctx, areaLayer, 140);
    expect(lines.length).toBeGreaterThanOrEqual(3);
    lines.forEach((l) => {
      expect(l.width).toBeLessThanOrEqual(140);
    });
    const fitted = fitTextLayerTransform(areaLayer, ctx);
    expect(fitted.width).toBe(220);
    expect(fitted.height).toBeGreaterThan(90);
  });

  it('expands height for slice warps (arch, wave, bulge, perspective)', () => {
    const { ctx } = createMockCtx();
    const flat = measureTextLayerBounds(ctx, makeTextLayer({ warpType: 'none' }));
    for (const warpType of ['arch', 'wave', 'bulge', 'perspective'] as const) {
      const warped = measureTextLayerBounds(
        ctx,
        makeTextLayer({ warpType, warpIntensity: 70 })
      );
      expect(warped.height).toBeGreaterThan(flat.height);
    }
  });

  it('wraps flat text inside a forced narrow boxWidth even when autoWidth is true', () => {
    const { ctx, calls } = createMockCtx();
    renderEnhancedTextLayer(
      ctx,
      makeTextLayer({
        content: 'WAIT WHAT?',
        autoWidth: true,
        strokeWidth: 4,
        transform: {
          x: 0,
          y: 0,
          width: 180,
          height: 200,
          rotation: 0,
          scaleX: 1,
          scaleY: 1,
          skewX: 0,
          skewY: 0,
        },
      })
    );
    const fillCalls = calls.filter((c) => c.startsWith('fillText:'));
    expect(fillCalls.length).toBeGreaterThanOrEqual(2);
  });

  it('expands measured bounds when a later styled run uses larger fontScale', () => {
    const { ctx } = createMockCtx();
    const base = makeTextLayer({ content: 'BIG WORD', fontSize: 48, styleRuns: undefined });
    const boosted = makeTextLayer({
      content: 'BIG WORD',
      fontSize: 48,
      styleRuns: [{ start: 4, end: 8, fontScale: 1.8 }],
    });
    const baseBounds = measureTextLayerBounds(ctx, base);
    const boostedBounds = measureTextLayerBounds(ctx, boosted);
    expect(boostedBounds.height).toBeGreaterThan(baseBounds.height);
  });

  it('respects verticalAlign top, middle, and bottom in flat text rendering', () => {
    const captureFirstY = (verticalAlign: 'top' | 'middle' | 'bottom') => {
      const ys: number[] = [];
      const { ctx } = createMockCtx();
      (ctx as unknown as { fillText: jest.Mock }).fillText = jest.fn((_t: string, _x: number, y: number) => {
        ys.push(y);
      });
      renderEnhancedTextLayer(
        ctx,
        makeTextLayer({
          content: 'HI',
          verticalAlign,
          strokeWidth: 0,
          transform: { x: 0, y: 0, width: 300, height: 300, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
        })
      );
      return ys[0];
    };

    const yTop = captureFirstY('top');
    const yMid = captureFirstY('middle');
    const yBot = captureFirstY('bottom');
    expect(yTop).toBeLessThan(yMid);
    expect(yMid).toBeLessThan(yBot);
  });

  it('distributes extra spacing on non-final justified lines and skips final line', () => {
    const placements: Array<{ text: string; x: number; y: number }> = [];
    const { ctx } = createMockCtx();
    (ctx as unknown as { fillText: jest.Mock }).fillText = jest.fn((t: string, x: number, y: number) => {
      placements.push({ text: t, x, y });
    });
    renderEnhancedTextLayer(
      ctx,
      makeTextLayer({
        content: 'ONE TWO THREE FOUR',
        autoWidth: false,
        textAlign: 'justify',
        strokeWidth: 0,
        fontSize: 48,
        transform: { x: 0, y: 0, width: 280, height: 220, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
      })
    );
    const firstLineY = placements[0]?.y;
    const firstLine = placements.filter((p) => p.y === firstLineY && p.text.trim().length > 0);
    expect(firstLine.length).toBeGreaterThanOrEqual(2);
    // Justified line spreads the last word past its natural un-justified width
    const lastWord = firstLine[firstLine.length - 1];
    expect(lastWord.x).toBeGreaterThan(16);
  });

  it('wraps multi-word lines without splitting an overlong word when breakWords is false', () => {
    const { ctx } = createMockCtx();
    const layer = makeTextLayer({
      content: 'MY CAMERA',
      autoWidth: true,
      strokeWidth: 0,
    });
    // Each character is 20px in createMockCtx; CAMERA is 120px (> 100px maxInnerWidth)
    const lines = layoutFlatTextLines(ctx, layer, 100, false);
    expect(lines.map((l) => l.text.trim())).toEqual(['MY', 'CAMERA']);
  });

  it('safely falls back to base fill when createPattern is unavailable on textured text', () => {
    const { ctx, calls } = createMockCtx();
    renderEnhancedTextLayer(
      ctx,
      makeTextLayer({
        content: 'GOLD',
        fillTexture: { kind: 'builtin', presetId: 'gold-foil', scale: 1.2 },
      })
    );
    const fillCalls = calls.filter((c) => c.startsWith('fillText:'));
    expect(fillCalls.length).toBeGreaterThanOrEqual(1);
    expect(fillCalls.map((c) => c.slice('fillText:'.length)).join('')).toBe('GOLD');
  });

  it('renders single-pass opaque built-in texture fill without double-alpha and guards unknown presets', () => {
    const origCreateElement = document.createElement.bind(document);
    const fakePattern = { setTransform: jest.fn() };
    const { ctx, calls } = createMockCtx();
    (ctx as unknown as { createPattern: jest.Mock }).createPattern = jest.fn(
      () => fakePattern
    );
    const spy = jest.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      if (tag === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext: () => ({
            createImageData: (w: number, h: number) => ({
              data: new Uint8ClampedArray(w * h * 4),
            }),
            putImageData: jest.fn(),
          }),
        } as unknown as HTMLCanvasElement;
      }
      return origCreateElement(tag);
    });
    try {
      renderEnhancedTextLayer(
        ctx,
        makeTextLayer({
          content: 'GOLD',
          fillTexture: { kind: 'builtin', presetId: 'gold-foil', scale: 1.2 },
        })
      );
      expect((ctx as unknown as { createPattern: jest.Mock }).createPattern).toHaveBeenCalled();
      const fillCalls = calls.filter((c) => c.startsWith('fillText:'));
      expect(fillCalls.length).toBe(4); // single pass for opaque built-in tile

      // Unknown preset must fall back cleanly without throwing
      expect(() =>
        renderEnhancedTextLayer(
          ctx,
          makeTextLayer({
            content: 'SAFE',
            fillTexture: {
              kind: 'builtin',
              presetId: 'unknown-preset' as never,
            },
          })
        )
      ).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
});
