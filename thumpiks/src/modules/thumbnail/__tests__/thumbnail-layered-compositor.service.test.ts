jest.mock('sharp', () => jest.requireActual('sharp'));

import fs from 'fs';
import sharp from 'sharp';
import { Resvg } from '@resvg/resvg-js';
import {
  buildHeadlineTypographySpec,
  buildLayeredCanvasDocument,
  buildLayeredOverlaySvg,
  buildHeadlineOnlySvg,
  buildPostSubjectOverlaySvg,
  buildSubBadgeLayer,
  BUNDLED_FONT_FILES,
  computeDefaultSocialCardRect,
  darkenHexColor,
  escapeXml,
  extrudeStepColor,
  hexContrastRatio,
  hexRelativeLuminance,
  measureBundledTextWidth,
  measureHeadlineSubjectOcclusion,
  MIN_SIBLING_GAP,
  padFaceBox,
  rectsOverlap,
  renderLayeredPreviewPng,
  resolveHighContrastHeadlineFill,
  resolveHeadlineScaleFactor,
  resolveOverlayLayout,
  resolveSafeScrimColor,
  SAFE_ZONE_DURATION_X,
  SAFE_ZONE_DURATION_Y,
  scrimOpacityAtHeadlineFarEdge,
  scrimSpecForLane,
  subtleSurfaceGradient,
  TEXT_PRESET_STYLES,
  textBoxForLane,
} from '../thumbnail-layered-compositor.service';
import { CanvasDocumentSchema } from '../types';

describe('thumbnail-layered-compositor.service', () => {
  const sampleBet = {
    textLane: 'bottom-band' as const,
    archetype: 'proof-closeup' as const,
    headline: 'Q&A <10X> "FAST"',
    textPreset: 'beast' as const,
    palette: { primary: '#FACC15', accent: '#EF4444', scrimColor: '#090B10' },
    scenePrompt: 'Close-up dark studio scene. No text, no watermark.',
  };

  it('builds a schema-valid editable CanvasDocument clear of YouTube bottom-right 12:34 corner', () => {
    const doc = buildLayeredCanvasDocument({
      bet: sampleBet,
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
      screenshotUrl: 'https://res.cloudinary.com/demo/shot.png',
      logoUrl: 'https://res.cloudinary.com/demo/logo.png',
    });

    expect(CanvasDocumentSchema.safeParse(doc).success).toBe(true);
    expect(doc.layerOrder).toEqual([
      'bg-plate',
      'adaptive-scrim',
      'screenshot-card',
      'brand-logo',
      'headline-text',
    ]);

    const headlineLayer = doc.layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as { transform: { x: number; y: number; width: number; height: number } };
    const overlapsDuration =
      headlineLayer.transform.x + headlineLayer.transform.width >
        SAFE_ZONE_DURATION_X &&
      headlineLayer.transform.y + headlineLayer.transform.height >
        SAFE_ZONE_DURATION_Y;
    expect(overlapsDuration).toBe(false);
  });

  it('escapes XML entities and uses stacked double-<text> outer stroke without paint-order', () => {
    expect(escapeXml(`Q&A <1> "2" '3'`)).toBe(
      'Q&amp;A &lt;1&gt; &quot;2&quot; &#39;3&#39;'
    );
    const doc = buildLayeredCanvasDocument({
      bet: sampleBet,
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    const svg = buildLayeredOverlaySvg(doc);
    expect(svg).toContain('Q&amp;A');
    expect(svg).toContain('&lt;10X&gt;');
    expect(svg).not.toContain('paint-order');
    expect(svg).toContain('stroke-linejoin="round"');
  });

  it('rasterizes a real 1280x720 preview PNG with bundled OFL fonts via @resvg/resvg-js + Sharp', async () => {
    const basePlate = await sharp({
      create: {
        width: 1280,
        height: 720,
        channels: 3,
        background: { r: 28, g: 38, b: 64 },
      },
    })
      .png()
      .toBuffer();

    const shot = await sharp({
      create: {
        width: 480,
        height: 300,
        channels: 3,
        background: { r: 22, g: 163, b: 74 },
      },
    })
      .png()
      .toBuffer();

    const logo = await sharp({
      create: {
        width: 128,
        height: 128,
        channels: 4,
        background: { r: 250, g: 204, b: 21, alpha: 1 },
      },
    })
      .png()
      .toBuffer();

    const doc = buildLayeredCanvasDocument({
      bet: {
        ...sampleBet,
        textLane: 'left-third',
        textPreset: 'clean',
        headline: 'BUILD FAST',
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
      screenshotUrl: 'https://res.cloudinary.com/demo/shot.png',
      logoUrl: 'https://res.cloudinary.com/demo/logo.png',
    });

    const outPng = await renderLayeredPreviewPng({
      basePlateBuffer: basePlate,
      doc,
      screenshotBuffer: shot,
      logoBuffer: logo,
    });

    const meta = await sharp(outPng).metadata();
    expect(meta.format).toBe('png');
    expect(meta.width).toBe(1280);
    expect(meta.height).toBe(720);
    expect(outPng.length).toBeGreaterThan(5000);
  });

  it('uses Studio percentage opacity (100), matches lineHeight 0.88, and avoids logo/headline/screenshot overlap', () => {
    const rectsOverlap = (
      a: { x: number; y: number; width: number; height: number },
      b: { x: number; y: number; width: number; height: number }
    ) =>
      a.x < b.x + b.width &&
      a.x + a.width > b.x &&
      a.y < b.y + b.height &&
      a.y + a.height > b.y;

    for (const lane of [
      'left-third',
      'right-third',
      'top-band',
      'bottom-band',
    ] as const) {
      const doc = buildLayeredCanvasDocument({
        bet: { ...sampleBet, textLane: lane },
        basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
        screenshotUrl: 'https://res.cloudinary.com/demo/shot.png',
        logoUrl: 'https://res.cloudinary.com/demo/logo.png',
      });

      // Every generated layer uses Studio's 0..100 opacity percentage scale
      for (const layer of doc.layers) {
        expect((layer as { opacity?: number }).opacity).toBe(100);
      }

      const headline = doc.layers.find(
        l => (l as { id?: string }).id === 'headline-text'
      ) as {
        lineHeight: number;
        transform: { x: number; y: number; width: number; height: number };
      };
      const logo = doc.layers.find(
        l => (l as { id?: string }).id === 'brand-logo'
      ) as {
        transform: { x: number; y: number; width: number; height: number };
      };
      const shot = doc.layers.find(
        l => (l as { id?: string }).id === 'screenshot-card'
      ) as {
        transform: { x: number; y: number; width: number; height: number };
      };

      expect(headline.lineHeight).toBe(0.88);
      expect(rectsOverlap(logo.transform, headline.transform)).toBe(false);
      if (lane === 'right-third') {
        expect(rectsOverlap(logo.transform, shot.transform)).toBe(false);
      }
    }
  });

  it('skips callout SVG rendering when saved transform contains non-numeric injection payloads', () => {
    const doc = buildLayeredCanvasDocument({
      bet: sampleBet,
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    doc.layers.push({
      id: 'callout-shape',
      type: 'shape',
      opacity: 100,
      calloutStyle: 'arrow-bold',
      stroke: '#EF4444',
      fill: '#EF4444',
      transform: {
        x: '10" onload="alert(1)',
        y: 100,
        width: 200,
        height: 120,
      },
    } as unknown as (typeof doc.layers)[number]);

    const svg = buildLayeredOverlaySvg(doc);
    expect(svg).not.toContain('onload');
    expect(svg).not.toContain('<polygon');
    expect(svg).not.toContain('<line ');
  });

  it('prevents pairwise overlap between headline, screenshot, and logo across all 4 lanes with >= 16px gap', () => {
    for (const lane of [
      'left-third',
      'right-third',
      'top-band',
      'bottom-band',
    ] as const) {
      const doc = buildLayeredCanvasDocument({
        bet: {
          ...sampleBet,
          textLane: lane,
          assetSlot:
            lane === 'left-third'
              ? { x: 0.044, y: 0.48, width: 0.37, height: 0.42 }
              : lane === 'right-third'
                ? { x: 0.585, y: 0.46, width: 0.37, height: 0.36 }
                : lane === 'top-band'
                  ? { x: 0.04, y: 0.56, width: 0.34, height: 0.36 }
                  : { x: 0.62, y: 0.05, width: 0.33, height: 0.36 },
        },
        basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
        screenshotUrl: 'https://res.cloudinary.com/demo/shot.png',
        screenshotAspectRatio: 3.0,
        logoUrl: 'https://res.cloudinary.com/demo/logo.png',
      });

      const headline = doc.layers.find(
        l => (l as { id?: string }).id === 'headline-text'
      ) as {
        transform: { x: number; y: number; width: number; height: number };
      };
      const shot = doc.layers.find(
        l => (l as { id?: string }).id === 'screenshot-card'
      ) as {
        transform: { x: number; y: number; width: number; height: number };
      };
      const logo = doc.layers.find(
        l => (l as { id?: string }).id === 'brand-logo'
      ) as {
        transform: { x: number; y: number; width: number; height: number };
      };

      expect(
        rectsOverlap(headline.transform, shot.transform, MIN_SIBLING_GAP)
      ).toBe(false);
      expect(
        rectsOverlap(headline.transform, logo.transform, MIN_SIBLING_GAP)
      ).toBe(false);
      expect(
        rectsOverlap(shot.transform, logo.transform, MIN_SIBLING_GAP)
      ).toBe(false);

      for (const box of [headline.transform, shot.transform, logo.transform]) {
        const hitsDuration =
          box.x + box.width > SAFE_ZONE_DURATION_X &&
          box.y + box.height > SAFE_ZONE_DURATION_Y;
        expect(hitsDuration).toBe(false);
      }
    }
  });

  it('downgrades top-band to a side lane when a close-up face fills the upper band', () => {
    const face = { x: 420, y: 80, width: 320, height: 360 };
    const padded = padFaceBox(face);
    const layout = resolveOverlayLayout({
      lane: 'top-band',
      hasHeadline: true,
      hasScreenshot: true,
      screenshotAspectRatio: 16 / 10,
      hasLogo: true,
      faceBoxes: [face],
    });

    expect(['left-third', 'right-third']).toContain(layout.effectiveLane);
    expect(rectsOverlap(layout.headlineRect!, face)).toBe(false);
    expect(rectsOverlap(layout.screenshotRect!, face)).toBe(false);
    expect(
      rectsOverlap(
        layout.headlineRect!,
        layout.screenshotRect!,
        MIN_SIBLING_GAP
      )
    ).toBe(false);
    expect(
      rectsOverlap(layout.logoRect!, layout.headlineRect!, MIN_SIBLING_GAP)
    ).toBe(false);
    expect(
      rectsOverlap(layout.logoRect!, layout.screenshotRect!, MIN_SIBLING_GAP)
    ).toBe(false);
    expect(padded.y).toBeLessThan(face.y);
  });

  it('fits tall/narrow screenshots (0.4:1) cleanly on right-third without distorting aspect or hitting face', () => {
    const face = { x: 754, y: 320, width: 300, height: 260 };
    const layout = resolveOverlayLayout({
      lane: 'right-third',
      hasHeadline: true,
      hasScreenshot: true,
      screenshotAspectRatio: 0.4,
      hasLogo: false,
      faceBoxes: [face],
    });
    const shot = layout.screenshotRect!;
    expect(rectsOverlap(shot, face)).toBe(false);
    expect(rectsOverlap(shot, layout.headlineRect!, MIN_SIBLING_GAP)).toBe(
      false
    );
    const actualAspect = shot.width / shot.height;
    expect(actualAspect).toBeGreaterThanOrEqual(0.35);
    expect(actualAspect).toBeLessThanOrEqual(0.45);
  });

  it('uses dynamic face-free strips when close-up/multi-face boxes intersect all 4 default lanes', () => {
    const faces = [
      { x: 240, y: 170, width: 280, height: 320 },
      { x: 560, y: 170, width: 280, height: 320 },
    ];
    const layout = resolveOverlayLayout({
      lane: 'top-band',
      hasHeadline: true,
      hasScreenshot: true,
      screenshotAspectRatio: 16 / 10,
      hasLogo: true,
      faceBoxes: faces,
    });
    for (const face of faces) {
      expect(rectsOverlap(layout.headlineRect!, face)).toBe(false);
      expect(rectsOverlap(layout.screenshotRect!, face)).toBe(false);
      expect(rectsOverlap(layout.logoRect!, face)).toBe(false);
    }
    expect(
      rectsOverlap(
        layout.headlineRect!,
        layout.screenshotRect!,
        MIN_SIBLING_GAP
      )
    ).toBe(false);
    expect(
      rectsOverlap(layout.logoRect!, layout.headlineRect!, MIN_SIBLING_GAP)
    ).toBe(false);
    expect(
      rectsOverlap(layout.logoRect!, layout.screenshotRect!, MIN_SIBLING_GAP)
    ).toBe(false);
  });

  it('bundles static non-variable TTF fonts with strictly increasing Montserrat weights (400 < 700 < 900)', () => {
    expect(BUNDLED_FONT_FILES).toHaveLength(12);
    for (const fontPath of BUNDLED_FONT_FILES) {
      const buf = fs.readFileSync(fontPath);
      const numTables = buf.readUInt16BE(4);
      const tags: string[] = [];
      for (let i = 0; i < numTables; i += 1) {
        tags.push(buf.slice(12 + i * 16, 16 + i * 16).toString('ascii'));
      }
      expect(tags).not.toContain('fvar');
      expect(tags).not.toContain('gvar');
    }

    const measureInk = (weight: number): number => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="120"><rect width="800" height="120" fill="#000000"/><text x="20" y="85" font-family="Montserrat" font-size="64" font-weight="${weight}" fill="#FFFFFF">YOUTUBE TEST</text></svg>`;
      const rendered = new Resvg(svg, {
        fitTo: { mode: 'width', value: 800 },
        font: {
          fontFiles: BUNDLED_FONT_FILES,
          loadSystemFonts: false,
          defaultFontFamily: 'Montserrat',
        },
      }).render();
      const pixels = rendered.pixels;
      let ink = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if ((pixels[i] ?? 0) > 128) ink += 1;
      }
      return ink;
    };

    const ink400 = measureInk(400);
    const ink700 = measureInk(700);
    const ink900 = measureInk(900);
    expect(ink700).toBeGreaterThan(ink400 * 1.15);
    expect(ink900).toBeGreaterThan(ink700 * 1.15);
  });

  it('computes W3C WCAG 2.1/2.2 relative luminance and contrast ratios accurately', () => {
    expect(hexRelativeLuminance('#000000')).toBeCloseTo(0, 6);
    expect(hexRelativeLuminance('#FFFFFF')).toBeCloseTo(1, 6);
    expect(hexContrastRatio('#FFFFFF', '#000000')).toBeCloseTo(21, 4);
    expect(hexContrastRatio('#121212', '#000000')).toBeLessThan(1.2);
    expect(hexRelativeLuminance('not-a-hex')).toBeNaN();
    expect(hexContrastRatio('bad', '#FFFFFF')).toBe(0);
  });

  it('rejects dark LLM palette.primary values from live staging repros and enforces >= 4.5:1 contrast', () => {
    // Variant 1 live staging repro: marker pill (#E11D48) + dark primary #121212 + #FFD700 accent
    const v1Doc = buildLayeredCanvasDocument({
      bet: {
        ...sampleBet,
        headline: 'NOT SO FAST',
        textPreset: 'marker',
        palette: {
          primary: '#121212',
          accent: '#FFD700',
          scrimColor: '#000000',
        },
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    const v1Text = v1Doc.layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as { fill: string; stroke: string; backgroundColor?: string };
    expect(v1Text.fill).toBe('#FFFFFF');
    expect(hexContrastRatio(v1Text.fill, v1Text.stroke)).toBeGreaterThanOrEqual(
      4.5
    );
    expect(hexContrastRatio(v1Text.fill, '#000000')).toBeGreaterThanOrEqual(
      4.5
    );
    expect(
      hexContrastRatio(v1Text.fill, v1Text.backgroundColor!)
    ).toBeGreaterThanOrEqual(4.5);

    // Variant 2 live staging repro: clean preset + dark primary #0D0D0D + #FF4500 accent + #1A1A1A scrim
    const v2Doc = buildLayeredCanvasDocument({
      bet: {
        ...sampleBet,
        headline: 'CAUGHT IT',
        textPreset: 'clean',
        palette: {
          primary: '#0D0D0D',
          accent: '#FF4500',
          scrimColor: '#1A1A1A',
        },
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    const v2Text = v2Doc.layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as { fill: string; stroke: string };
    // #0D0D0D fails solid contrast; #FF4500 fails worst-case bright-image blended scrim (< 3.0:1)
    expect(v2Text.fill).toBe(TEXT_PRESET_STYLES.clean.fill);
    expect(hexContrastRatio(v2Text.fill, v2Text.stroke)).toBeGreaterThanOrEqual(
      4.5
    );
    expect(hexContrastRatio(v2Text.fill, '#1A1A1A')).toBeGreaterThanOrEqual(
      4.5
    );

    // Variant 3 live staging repro: dark primary #1C1C1C + #FF0000 accent + #2F2F2F scrim
    const v3Fill = resolveHighContrastHeadlineFill({
      candidatePrimary: '#1C1C1C',
      candidateAccent: '#FF0000',
      presetFill: TEXT_PRESET_STYLES.beast.fill,
      strokeColor: TEXT_PRESET_STYLES.beast.stroke,
      scrimColor: '#2F2F2F',
    });
    expect(v3Fill).toBe(TEXT_PRESET_STYLES.beast.fill);
    expect(hexContrastRatio(v3Fill, '#2F2F2F')).toBeGreaterThanOrEqual(4.5);
  });

  it('clamps light/pastel scrimColor to dark fallback and guards dark brandContext primaryColor', () => {
    expect(resolveSafeScrimColor('#F8FAFC')).toBe('#090B10');
    expect(resolveSafeScrimColor('#FACC15')).toBe('#090B10');
    expect(resolveSafeScrimColor('#0F172A')).toBe('#0F172A');
    expect(resolveSafeScrimColor('invalid')).toBe('#090B10');

    const scrim = scrimSpecForLane({
      ...sampleBet,
      palette: {
        primary: '#FACC15',
        accent: '#EF4444',
        scrimColor: '#FFFFFF',
      },
    });
    expect(scrim.color).toBe('#05070B');

    // Valid bright palette.primary is preserved untouched
    const brightDoc = buildLayeredCanvasDocument({
      bet: {
        ...sampleBet,
        textPreset: 'clean',
        palette: {
          primary: '#38BDF8',
          accent: '#A3E635',
          scrimColor: '#070B12',
        },
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    const brightText = brightDoc.layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as { fill: string };
    expect(brightText.fill).toBe('#38BDF8');

    // Dark brand navy cannot produce dark-on-dark headline fill
    const brandDoc = buildLayeredCanvasDocument({
      bet: {
        ...sampleBet,
        textPreset: 'beast',
        palette: {
          primary: '#1E1B4B',
          accent: '#312E81',
          scrimColor: '#090B10',
        },
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    const brandText = brandDoc.layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as { fill: string };
    expect(brandText.fill).toBe('#FACC15');
  });

  it('preserves explicit headline-text.fill when building overlay SVG directly for manual Studio edits', () => {
    const doc = buildLayeredCanvasDocument({
      bet: sampleBet,
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    const textLayer = doc.layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as { fill: string };
    textLayer.fill = '#121212';

    const svg = buildLayeredOverlaySvg(doc);
    expect(svg).toContain('fill="#121212"');
  });

  it('keeps headline far edges inside high-opacity scrim plateau across all 4 lanes and expands coverage when shifted', () => {
    for (const lane of [
      'left-third',
      'right-third',
      'top-band',
      'bottom-band',
    ] as const) {
      const scrim = scrimSpecForLane({ ...sampleBet, textLane: lane });
      const { rect } = textBoxForLane(lane);
      const alphaEdge = scrimOpacityAtHeadlineFarEdge(scrim, rect);
      expect(alphaEdge).toBeGreaterThanOrEqual(0.66);
    }

    const leftScrim = scrimSpecForLane({
      ...sampleBet,
      textLane: 'left-third',
    });
    expect(
      scrimOpacityAtHeadlineFarEdge(leftScrim, {
        x: 700,
        y: 120,
        width: 400,
        height: 200,
      })
    ).toBe(0);

    // Face on the left forces headline right/farther out -> scrim expands to keep >= 0.65 opacity
    const shiftedDoc = buildLayeredCanvasDocument({
      bet: { ...sampleBet, textLane: 'left-third' },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
      faceBoxes: [{ x: 40, y: 80, width: 420, height: 500 }],
    });
    const scrimLayer = shiftedDoc.layers.find(
      l => (l as { id?: string }).id === 'adaptive-scrim'
    ) as {
      scrimConfig: {
        direction: 'left' | 'right' | 'top' | 'bottom';
        color: string;
        opacity: number;
        coverage: number;
        targetContrast: number;
      };
    };
    const headlineLayer = shiftedDoc.layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as { transform: { x: number; y: number; width: number; height: number } };
    expect(
      scrimOpacityAtHeadlineFarEdge(
        scrimLayer.scrimConfig,
        headlineLayer.transform
      )
    ).toBeGreaterThanOrEqual(0.65);
  });

  it('rejects fills passing only at peak scrim opacity when fading-edge opacity is low, and renders 3-stop scrim + opaque marker pill', () => {
    // At peak opacity 0.85, #38BDF8 passes >= 3.0:1 against blended white scrim,
    // but at low fading-edge opacity 0.25 it fails and must fall back to #FFFFFF.
    const peakAccepted = resolveHighContrastHeadlineFill({
      candidatePrimary: '#38BDF8',
      candidateAccent: '#FFFFFF',
      presetFill: '#FACC15',
      strokeColor: '#0F172A',
      scrimColor: '#090B10',
      scrimOpacity: 0.85,
    });
    expect(peakAccepted).toBe('#38BDF8');

    const fadedRejected = resolveHighContrastHeadlineFill({
      candidatePrimary: '#38BDF8',
      candidateAccent: '#FACC15',
      presetFill: '#FFFFFF',
      strokeColor: '#0F172A',
      scrimColor: '#090B10',
      scrimOpacity: 0.25,
    });
    expect(fadedRejected).toBe('#FFFFFF');

    const markerDoc = buildLayeredCanvasDocument({
      bet: {
        ...sampleBet,
        textPreset: 'marker',
        palette: {
          primary: '#FFFFFF',
          accent: '#E11D48',
          scrimColor: '#090B10',
        },
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    const svg = buildLayeredOverlaySvg(markerDoc);
    // 11-stop eased directional scrim gradient with monotonically decreasing alpha ending at 0
    const scrimMatch = svg.match(
      /<linearGradient id="scrim"[^>]*>([\s\S]*?)<\/linearGradient>/
    );
    const stopMatches = scrimMatch?.[1]?.match(/<stop\s/g) ?? [];
    expect(stopMatches).toHaveLength(11);
    const stopOpacities = Array.from(
      (scrimMatch?.[1] ?? '').matchAll(/stop-opacity="([^"]+)"/g),
      m => Number(m[1])
    );
    expect(stopOpacities).toHaveLength(11);
    expect(stopOpacities[stopOpacities.length - 1]).toBe(0);
    for (let i = 1; i < stopOpacities.length; i += 1) {
      expect(stopOpacities[i]!).toBeLessThanOrEqual(stopOpacities[i - 1]!);
    }
    expect(svg).toContain('fill="#E11D48" fill-opacity="1"');
    expect(svg).not.toContain('fill-opacity="0.92"');
  });

  it('measures real bundled TTF glyph advances accurately (W > I) for tight word pills', () => {
    const wWidth = measureBundledTextWidth('WWW', 'Montserrat', 900, 80, 0);
    const iWidth = measureBundledTextWidth('III', 'Montserrat', 900, 80, 0);
    expect(wWidth).toBeGreaterThan(iWidth * 2);

    const antonW = measureBundledTextWidth('M', 'Anton', 400, 90, 0);
    const antonI = measureBundledTextWidth('I', 'Anton', 400, 90, 0);
    expect(antonW).toBeGreaterThan(antonI * 1.5);
  });

  it('maps TypographyDna to native TextStyleRun[], rotation, skewX italic, liftShadow, tight word pills, and rasterizes cleanly via resvg', async () => {
    const spec = buildHeadlineTypographySpec({
      headline: 'NOT SO FAST',
      preset: TEXT_PRESET_STYLES.clean,
      dna: {
        emphasisStrategy: 'accent-word-pill',
        emphasisWord: 'FAST',
        scaleBoost: 'punch-boost',
        tilt: 'subtle-ccw',
        shadowStyle: 'dual',
        strokeWeight: 'heavy',
        italic: true,
      },
      palettePrimary: '#FFFFFF',
      paletteAccent: '#E11D48',
      scrimColor: '#090B10',
      scrimOpacity: 0.67,
    });
    expect(spec.rotation).toBe(-3);
    expect(spec.fontStyle).toBe('italic');
    expect(spec.liftShadow).toBe(true);
    expect(spec.hardShadow).not.toBeNull();
    expect(spec.backgroundColor).toBeUndefined();
    expect(spec.styleRuns).toHaveLength(1);
    expect(spec.styleRuns[0]).toMatchObject({
      start: 7,
      end: 11,
      highlightBg: '#E11D48',
      fill: '#FFFFFF',
    });

    const doc = buildLayeredCanvasDocument({
      bet: {
        ...sampleBet,
        headline: 'NOT SO FAST',
        textPreset: 'clean',
        textLane: 'left-third',
        typographyDna: {
          emphasisStrategy: 'accent-word-pill',
          emphasisWord: 'FAST',
          scaleBoost: 'punch-boost',
          tilt: 'subtle-ccw',
          shadowStyle: 'dual',
          strokeWeight: 'heavy',
          italic: true,
        },
        palette: {
          primary: '#FFFFFF',
          accent: '#E11D48',
          scrimColor: '#090B10',
        },
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });

    const svg = buildLayeredOverlaySvg(doc);
    expect(svg).toContain('rotate(-3 ');
    expect(svg).toContain('skewX(-8)');
    expect(svg).toContain('filter="url(#lift-shadow)"');
    expect(svg).toContain('filterUnits="userSpaceOnUse"');
    expect(svg).toContain('fill="#E11D48" fill-opacity="1"');

    const basePlate = await sharp({
      create: {
        width: 1280,
        height: 720,
        channels: 3,
        background: { r: 16, g: 24, b: 40 },
      },
    })
      .png()
      .toBuffer();

    const png = await renderLayeredPreviewPng({
      basePlateBuffer: basePlate,
      doc,
    });
    expect(png.length).toBeGreaterThan(5000);
    const meta = await sharp(png).metadata();
    expect(meta.width).toBe(1280);
    expect(meta.height).toBe(720);
  });

  it('supports giant line-fitted scale, strokeWidth 0, line-split two-tone runs, vertical linearGradient, and proof sub-badge via real resvg', async () => {
    // Top-band 1-line giant headline with single-line phrase half-split + gold vertical gradient
    const topDoc = buildLayeredCanvasDocument({
      bet: {
        ...sampleBet,
        textLane: 'top-band',
        textPreset: 'beast',
        headline: "LOCAL AI DOESN'T SUCK.",
        subBadge: '3 DEVS · 1 AI BUG',
        typographyDna: {
          emphasisStrategy: 'line-split',
          emphasisWord: '',
          scaleBoost: 'uniform',
          tilt: 'none',
          shadowStyle: 'soft-lift',
          strokeWeight: 'none',
          italic: false,
          fillStyle: 'gold-gradient',
        },
        palette: {
          primary: '#FFFFFF',
          accent: '#FACC15',
          scrimColor: '#05070B',
        },
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });

    const topHl = topDoc.layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as {
      fontSize: number;
      strokeWidth: number;
      fill: string;
      styleRuns?: Array<{
        start: number;
        end: number;
        fillGradient?: { top: string; bottom: string };
      }>;
    };
    const topBadge = topDoc.layers.find(
      l => (l as { id?: string }).id === 'sub-badge'
    ) as
      | { content: string; transform: { y: number; height: number } }
      | undefined;

    expect(topHl.fontSize).toBeGreaterThanOrEqual(110);
    expect(topHl.strokeWidth).toBe(0);
    expect(topHl.fill).toBe('#FFFFFF');
    expect(topHl.styleRuns).toHaveLength(1);
    expect(topHl.styleRuns![0]?.fillGradient).toEqual({
      top: '#FFF380',
      bottom: '#F59E0B',
    });
    expect(topBadge?.content).toBe('3 DEVS · 1 AI BUG');

    const topSvg = buildLayeredOverlaySvg(topDoc);
    expect(topSvg).toContain('<linearGradient id="tg-');
    expect(topSvg).toContain('gradientUnits="userSpaceOnUse"');
    expect(topSvg).toContain('stop-color="#FFF380"');
    expect(topSvg).toContain('stop-color="#F59E0B"');
    // Zero-stroke omits Pass 2 fill="none" stroke outline
    expect(topSvg).not.toContain('fill="none" stroke=');
    expect(topSvg).toContain('3 DEVS · 1 AI BUG');

    const basePlate = await sharp({
      create: {
        width: 1280,
        height: 720,
        channels: 3,
        background: { r: 5, g: 7, b: 11 },
      },
    })
      .png()
      .toBuffer();

    const topPng = await renderLayeredPreviewPng({
      basePlateBuffer: basePlate,
      doc: topDoc,
    });
    expect(topPng.length).toBeGreaterThan(5000);
    const meta = await sharp(topPng).metadata();
    expect(meta.width).toBe(1280);
    expect(meta.height).toBe(720);

    // Side-lane 2-line split ("CLAUDE IS" white / "WATCHING?!" fire-gradient)
    const sideDoc = buildLayeredCanvasDocument({
      bet: {
        ...sampleBet,
        textLane: 'left-third',
        textPreset: 'beast',
        headline: 'CLAUDE IS WATCHING?!',
        typographyDna: {
          emphasisStrategy: 'line-split',
          emphasisWord: '',
          scaleBoost: 'uniform',
          tilt: 'none',
          shadowStyle: 'soft-lift',
          strokeWeight: 'hairline',
          italic: false,
          fillStyle: 'fire-gradient',
        },
        palette: {
          primary: '#FFFFFF',
          accent: '#FF2E2E',
          scrimColor: '#05070B',
        },
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    const sideHl = sideDoc.layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as {
      fontSize: number;
      strokeWidth: number;
      styleRuns?: Array<{ start: number; end: number }>;
    };
    expect(sideHl.fontSize).toBeGreaterThanOrEqual(98);
    expect(sideHl.strokeWidth).toBe(2);
    expect(sideHl.styleRuns).toHaveLength(1);
    expect(sideHl.styleRuns![0]?.start).toBe('CLAUDE IS '.length);
    const sidePng = await renderLayeredPreviewPng({
      basePlateBuffer: basePlate,
      doc: sideDoc,
    });
    expect(sidePng.length).toBeGreaterThan(5000);
  });

  it('composites screenshot-card ABOVE adaptive-scrim so UI proof stays bright and crisp', async () => {
    const basePlate = await sharp({
      create: {
        width: 1280,
        height: 720,
        channels: 3,
        background: { r: 10, g: 12, b: 18 },
      },
    })
      .png()
      .toBuffer();

    const brightGreenShot = await sharp({
      create: {
        width: 470,
        height: 220,
        channels: 3,
        background: { r: 20, g: 220, b: 90 },
      },
    })
      .png()
      .toBuffer();

    const doc = buildLayeredCanvasDocument({
      bet: {
        ...sampleBet,
        textLane: 'left-third',
        textPreset: 'clean',
        headline: 'CRISP UI',
        palette: {
          primary: '#FFFFFF',
          accent: '#F43F5E',
          scrimColor: '#05070B',
        },
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
      screenshotUrl: 'https://res.cloudinary.com/demo/shot.png',
    });

    const shotLayer = doc.layers.find(
      l => (l as { id?: string }).id === 'screenshot-card'
    ) as { transform: { x: number; y: number; width: number; height: number } };
    const png = await renderLayeredPreviewPng({
      basePlateBuffer: basePlate,
      doc,
      screenshotBuffer: brightGreenShot,
    });
    const raw = await sharp(png).raw().toBuffer({ resolveWithObject: true });
    const sx = Math.round(
      shotLayer.transform.x + shotLayer.transform.width / 2
    );
    const sy = Math.round(
      shotLayer.transform.y + shotLayer.transform.height / 2
    );
    const idx = (sy * raw.info.width + sx) * raw.info.channels;
    const gChannel = raw.data[idx + 1] ?? 0;
    // Previously darkened by 85% black scrim (~g < 60); now stays vivid green (> 180)
    expect(gChannel).toBeGreaterThan(180);
  });

  it('uses crisp #FFFFFF ink on coral #F43F5E pills and #0A0A0A ink on yellow #FACC15 pills', () => {
    const coralDoc = buildLayeredCanvasDocument({
      bet: {
        ...sampleBet,
        textLane: 'left-third',
        textPreset: 'clean',
        headline: 'AI BUG',
        subBadge: '3 DEVS · 1 BUG',
        typographyDna: {
          emphasisStrategy: 'accent-word-pill',
          emphasisWord: 'BUG',
          scaleBoost: 'uniform',
          tilt: 'none',
          shadowStyle: 'soft-lift',
          strokeWeight: 'none',
          italic: false,
          fillStyle: 'solid',
          strokeStyle: 'dark',
          caseStyle: 'uppercase',
        },
        palette: {
          primary: '#FFFFFF',
          accent: '#F43F5E',
          scrimColor: '#05070B',
        },
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    const coralHl = coralDoc.layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as { styleRuns?: Array<{ fill?: string }> };
    const coralBadge = coralDoc.layers.find(
      l => (l as { id?: string }).id === 'sub-badge'
    ) as { fill?: string };
    expect(coralHl.styleRuns?.[0]?.fill).toBe('#FFFFFF');
    expect(coralBadge?.fill).toBe('#FFFFFF');

    const yellowDoc = buildLayeredCanvasDocument({
      bet: {
        ...sampleBet,
        textLane: 'left-third',
        textPreset: 'clean',
        headline: 'AI BUG',
        subBadge: '3 DEVS · 1 BUG',
        palette: {
          primary: '#FFFFFF',
          accent: '#FACC15',
          scrimColor: '#05070B',
        },
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    const yellowBadge = yellowDoc.layers.find(
      l => (l as { id?: string }).id === 'sub-badge'
    ) as { fill?: string };
    expect(yellowBadge?.fill).toBe('#0A0A0A');
  });

  it('supports Wave 2A extrude-3d, white-sticker stroke, mixed-case weight-hierarchy, and multi-line-rhythm via real resvg', async () => {
    const basePlate = await sharp({
      create: {
        width: 1280,
        height: 720,
        channels: 3,
        background: { r: 5, g: 7, b: 11 },
      },
    })
      .png()
      .toBuffer();

    // 1. 3D extrusion + multi-line-rhythm
    const extrudeDoc = buildLayeredCanvasDocument({
      bet: {
        ...sampleBet,
        textLane: 'right-third',
        textPreset: 'beast',
        headline: 'WE BROKE THE BENCH',
        typographyDna: {
          emphasisStrategy: 'multi-line-rhythm',
          emphasisWord: '',
          scaleBoost: 'uniform',
          tilt: 'none',
          shadowStyle: 'extrude-3d',
          strokeWeight: 'thin',
          italic: false,
          fillStyle: 'solid',
          strokeStyle: 'dark',
          caseStyle: 'uppercase',
        },
        palette: {
          primary: '#FFFFFF',
          accent: '#FF2E2E',
          scrimColor: '#05070B',
        },
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    const extHl = extrudeDoc.layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as {
      extrude3d?: { depth: number; dx: number; dy: number };
      strokeWidth: number;
      styleRuns?: unknown[];
    };
    expect(extHl.extrude3d?.depth).toBe(18);
    expect(extHl.strokeWidth).toBe(0);
    expect(extHl.styleRuns?.length).toBeGreaterThanOrEqual(2);
    const extSvg = buildLayeredOverlaySvg(extrudeDoc);
    expect(extSvg).toContain('id="text-bloom"');
    const extPng = await renderLayeredPreviewPng({
      basePlateBuffer: basePlate,
      doc: extrudeDoc,
    });
    expect(extPng.length).toBeGreaterThan(5000);

    // Verify warm bronze/amber hue-shift on yellow shadows (NOT olive-green mud)
    const shadedYellow = darkenHexColor('#FACC15', 0.5);
    const sr = parseInt(shadedYellow.slice(1, 3), 16);
    const sg = parseInt(shadedYellow.slice(3, 5), 16);
    expect(sr).toBeGreaterThan(sg * 1.15);
    expect(
      hexRelativeLuminance(extrudeStepColor('#FACC15', 1, 18))
    ).toBeGreaterThan(
      hexRelativeLuminance(extrudeStepColor('#FACC15', 18, 18))
    );
    expect(subtleSurfaceGradient('#121212')).toBeNull();
    expect(subtleSurfaceGradient('#FFFFFF')).toEqual({
      top: '#FFFFFF',
      bottom: '#E2E8F0',
    });

    // Per-line slab-fit + lane-aware 3D pull + condensed Anton upgrade + bevel-surface filter
    const rightSlabDoc = buildLayeredCanvasDocument({
      bet: {
        ...sampleBet,
        textLane: 'right-third',
        textPreset: 'clean',
        headline: 'AI BROKE MY CODE',
        typographyDna: {
          emphasisStrategy: 'multi-line-rhythm',
          emphasisWord: '',
          scaleBoost: 'uniform',
          tilt: 'none',
          shadowStyle: 'extrude-3d',
          strokeWeight: 'thin',
          italic: false,
          fillStyle: 'solid',
          strokeStyle: 'dark',
          caseStyle: 'uppercase',
        },
        palette: {
          primary: '#FFFFFF',
          accent: '#FF2E2E',
          scrimColor: '#05070B',
        },
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    const slabHl = rightSlabDoc.layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as {
      fontFamily: string;
      slabFit?: boolean;
      extrude3d?: { dx: number; dy: number; depth: number };
      transform: { rotation: number };
    };
    expect(slabHl.fontFamily).toBe('Anton');
    expect(slabHl.slabFit).toBe(true);
    expect(slabHl.extrude3d?.dx).toBeLessThan(0);
    expect(slabHl.transform.rotation).toBe(-3);

    const slabSvg = buildLayeredOverlaySvg(rightSlabDoc);
    expect(slabSvg).toContain('id="bevel-surface"');
    const aiMatch = slabSvg.match(
      /font-size="(\d+(?:\.\d+)?)"[^>]*>AI<\/text>/
    );
    const codeMatch = slabSvg.match(
      /font-size="(\d+(?:\.\d+)?)"[^>]*>CODE<\/text>/
    );
    expect(Number(codeMatch?.[1] ?? 0)).toBeGreaterThan(
      Number(aiMatch?.[1] ?? 999)
    );

    // Left-third pulls down-right (dx > 0)
    const leftSpec = buildHeadlineTypographySpec({
      headline: 'AI BROKE MY CODE',
      preset: TEXT_PRESET_STYLES.clean,
      wrappedLines: ['AI BROKE MY', 'CODE'],
      textAlign: 'left',
      dna: {
        emphasisStrategy: 'multi-line-rhythm',
        emphasisWord: '',
        scaleBoost: 'uniform',
        tilt: 'none',
        shadowStyle: 'extrude-3d',
        strokeWeight: 'thin',
        italic: false,
        fillStyle: 'solid',
        strokeStyle: 'dark',
        caseStyle: 'uppercase',
      },
      palettePrimary: '#FFFFFF',
      paletteAccent: '#FF2E2E',
      scrimColor: '#05070B',
      scrimOpacity: 0.85,
    });
    expect(leftSpec.extrude3d?.dx).toBeGreaterThan(0);

    // Edge-placed screenshot card shadow must clamp cleanly without Sharp error
    const edgeShot = await sharp({
      create: {
        width: 240,
        height: 120,
        channels: 3,
        background: { r: 20, g: 220, b: 90 },
      },
    })
      .png()
      .toBuffer();
    const edgeDoc = structuredClone(extrudeDoc) as typeof extrudeDoc;
    edgeDoc.layers.push({
      id: 'screenshot-card',
      type: 'image',
      visible: true,
      opacity: 100,
      transform: { x: 8, y: 8, width: 240, height: 120 },
    } as unknown as (typeof edgeDoc.layers)[number]);
    const edgePng = await renderLayeredPreviewPng({
      basePlateBuffer: basePlate,
      doc: edgeDoc,
      screenshotBuffer: edgeShot,
    });
    const edgeRaw = await sharp(edgePng)
      .raw()
      .toBuffer({ resolveWithObject: true });
    const eIdx = (68 * edgeRaw.info.width + 128) * edgeRaw.info.channels;
    expect(edgeRaw.data[eIdx + 1] ?? 0).toBeGreaterThan(180);

    // 2. Inverted white-sticker outline
    const stickerDoc = buildLayeredCanvasDocument({
      bet: {
        ...sampleBet,
        textLane: 'top-band',
        textPreset: 'beast',
        headline: 'WE WARNED YOU',
        typographyDna: {
          emphasisStrategy: 'clean-impact',
          emphasisWord: '',
          scaleBoost: 'uniform',
          tilt: 'none',
          shadowStyle: 'soft-lift',
          strokeWeight: 'bold',
          italic: false,
          fillStyle: 'solid',
          strokeStyle: 'white-sticker',
          caseStyle: 'uppercase',
        },
        palette: {
          primary: '#FFFFFF',
          accent: '#DC2626',
          scrimColor: '#05070B',
        },
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    const stHl = stickerDoc.layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as { stroke: string; strokeWidth: number; fill: string };
    expect(stHl.stroke).toBe('#FFFFFF');
    expect(stHl.strokeWidth).toBeGreaterThanOrEqual(8);
    expect(hexContrastRatio(stHl.fill, '#FFFFFF')).toBeGreaterThanOrEqual(4.0);
    const stPng = await renderLayeredPreviewPng({
      basePlateBuffer: basePlate,
      doc: stickerDoc,
    });
    expect(stPng.length).toBeGreaterThan(5000);

    // 3. Mixed-case weight-hierarchy (Montserrat 400 italic + 900 normal)
    const whDoc = buildLayeredCanvasDocument({
      bet: {
        ...sampleBet,
        textLane: 'right-third',
        textPreset: 'beast',
        headline: 'A reset is coming',
        typographyDna: {
          emphasisStrategy: 'weight-hierarchy',
          emphasisWord: '',
          scaleBoost: 'uniform',
          tilt: 'none',
          shadowStyle: 'soft-lift',
          strokeWeight: 'none',
          italic: false,
          fillStyle: 'solid',
          strokeStyle: 'dark',
          caseStyle: 'mixed',
        },
        palette: {
          primary: '#FFFFFF',
          accent: '#A855F7',
          scrimColor: '#05070B',
        },
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    const whHl = whDoc.layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as {
      content: string;
      textTransform: string;
      fontFamily: string;
      fontWeight: number;
    };
    expect(whHl.content).toBe('A reset is coming');
    expect(whHl.textTransform).toBe('none');
    expect(whHl.fontFamily).toBe('Montserrat');
    expect(whHl.fontWeight).toBe(400);
    const whSvg = buildLayeredOverlaySvg(whDoc);
    expect(whSvg).toContain('font-weight="400"');
    expect(whSvg).toContain('font-weight="900"');
    const whPng = await renderLayeredPreviewPng({
      basePlateBuffer: basePlate,
      doc: whDoc,
    });
    expect(whPng.length).toBeGreaterThan(5000);
  });

  it('sandwiches headline behind foreground-subject cutout with cast shadow and measures occlusion', async () => {
    const basePlate = await sharp({
      create: {
        width: 1280,
        height: 720,
        channels: 4,
        background: { r: 8, g: 12, b: 22, alpha: 1 },
      },
    })
      .png()
      .toBuffer();

    // Opaque vertical silhouette in center band covering middle of top-band headline
    const fgSvg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720">` +
        `<rect x="520" y="90" width="240" height="630" rx="120" fill="#22c55e" />` +
        `</svg>`
    );
    const fgCutout = await sharp(fgSvg).png().toBuffer();

    const depthDoc = buildLayeredCanvasDocument({
      bet: {
        textLane: 'top-band',
        archetype: 'emotion-reaction',
        headline: 'AI BROKE IT',
        textPreset: 'beast',
        subBadge: 'LIVE TEST',
        typographyDna: {
          emphasisStrategy: 'line-split',
          emphasisWord: '',
          scaleBoost: 'uniform',
          tilt: 'none',
          shadowStyle: 'extrude-3d',
          strokeWeight: 'none',
          italic: false,
          fillStyle: 'gold-gradient',
          strokeStyle: 'dark',
          caseStyle: 'uppercase',
          textDepth: 'behind-subject',
        },
        palette: {
          primary: '#FFFFFF',
          accent: '#FACC15',
          scrimColor: '#05070B',
        },
        scenePrompt: 'Studio portrait',
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
      foregroundSubjectUrl: 'https://res.cloudinary.com/demo/fg.png',
      foregroundPlateHash: 'abc123def4567890',
    });

    expect(depthDoc.layerOrder).toEqual([
      'bg-plate',
      'adaptive-scrim',
      'headline-text',
      'foreground-subject',
      'sub-badge',
    ]);
    const hlSvg = buildHeadlineOnlySvg(depthDoc) ?? '';
    expect(hlSvg).toContain('>AI<');
    expect(hlSvg).toContain('>BROKE<');
    expect(hlSvg).toContain('>IT<');
    expect(buildPostSubjectOverlaySvg(depthDoc)).toContain('LIVE TEST');

    const metrics = await measureHeadlineSubjectOcclusion(depthDoc, fgCutout);
    expect(metrics.subjectCoverageRatio).toBeGreaterThan(0.05);
    expect(metrics.subjectCoverageRatio).toBeLessThan(0.4);
    expect(metrics.headlinePixels).toBeGreaterThan(100);
    expect(metrics.totalOverlapRatio).toBeGreaterThan(0.05);

    const png = await renderLayeredPreviewPng({
      basePlateBuffer: basePlate,
      doc: depthDoc,
      foregroundSubjectBuffer: fgCutout,
    });
    const meta = await sharp(png).metadata();
    expect(meta.width).toBe(1280);
    expect(meta.height).toBe(720);

    // Center pixel inside subject cutout (x=640, y=180) must retain green foreground subject color
    const raw = await sharp(png).ensureAlpha().raw().toBuffer();
    const px = (180 * 1280 + 640) * 4;
    expect(raw[px + 1]!).toBeGreaterThan(raw[px]! + 60);

    // Regression: far-right headline region (x=1020, far from x=520..760 subject cutout)
    // must have zero periodic horizontal cast-shadow stride-wrap drops.
    let drops = 0;
    for (let y = 90; y <= 210; y += 2) {
      const prev = raw[((y - 2) * 1280 + 1020) * 4]!;
      const cur = raw[(y * 1280 + 1020) * 4]!;
      const next = raw[((y + 2) * 1280 + 1020) * 4]!;
      if (
        cur > 80 &&
        prev > 80 &&
        next > 80 &&
        cur < prev - 6 &&
        cur < next - 6
      ) {
        drops += 1;
      }
    }
    expect(drops).toBe(0);
  });

  it('supports Wave 2B bundled Bangers/Playfair fonts, outer frame-border, header-bar, brush-underline, editorial-card, and jagged-brush badges', async () => {
    const basePlate = await sharp({
      create: {
        width: 1280,
        height: 720,
        channels: 4,
        background: { r: 10, g: 14, b: 24, alpha: 1 },
      },
    })
      .png()
      .toBuffer();

    // Bundled TTF advance metrics work for both new font families
    const bangersW = measureBundledTextWidth('BOOM!', 'Bangers', 400, 120, -1);
    const playfairW = measureBundledTextWidth(
      'STOP',
      'Playfair Display',
      900,
      120,
      -1
    );
    expect(bangersW).toBeGreaterThan(150);
    expect(playfairW).toBeGreaterThan(150);

    // Outer frame border + Bangers + jagged-brush badge
    const framedDoc = buildLayeredCanvasDocument({
      bet: {
        textLane: 'top-band',
        archetype: 'emotion-reaction',
        headline: 'AI BROKE IT!',
        subBadge: '3 DEVS · 1 BUG',
        textPreset: 'beast',
        typographyDna: {
          emphasisStrategy: 'clean-impact',
          emphasisWord: '',
          scaleBoost: 'uniform',
          tilt: 'none',
          shadowStyle: 'extrude-3d',
          strokeWeight: 'none',
          italic: false,
          fillStyle: 'solid',
          strokeStyle: 'dark',
          caseStyle: 'uppercase',
          textDepth: 'front',
          fontFamily: 'Bangers',
          accentDecoration: 'brush-underline',
          subBadgeStyle: 'jagged-brush',
          frameStyle: 'outer-border',
        },
        palette: {
          primary: '#FFFFFF',
          accent: '#F97316',
          scrimColor: '#05070B',
        },
        scenePrompt: 'Test',
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    expect(framedDoc.layerOrder[framedDoc.layerOrder.length - 1]).toBe(
      'frame-border'
    );
    const framedSvg = buildLayeredOverlaySvg(framedDoc);
    expect(framedSvg).toContain('font-family="Bangers"');
    expect(framedSvg).toContain('fill-rule="evenodd"');
    expect(framedSvg).toContain('id="brush-swoop-grad"');
    expect(framedSvg).toContain('rotate(-1.5');
    const framedPng = await renderLayeredPreviewPng({
      basePlateBuffer: basePlate,
      doc: framedDoc,
    });
    const framedRaw = await sharp(framedPng).raw().toBuffer();
    // Top-left corner (4,4) must be painted solid orange (#F97316) by frame-border
    const cornerIdx = (4 * 1280 + 4) * 4;
    expect(framedRaw[cornerIdx]!).toBeGreaterThan(180);
    expect(framedRaw[cornerIdx + 2]!).toBeLessThan(60);

    // Header bar + Playfair Display + editorial-card badge + headline backing card
    const headerDoc = buildLayeredCanvasDocument({
      bet: {
        textLane: 'top-band',
        archetype: 'proof-closeup',
        headline: 'STOP ERASING DEVS',
        subBadge: 'FULL BREAKDOWN',
        textPreset: 'clean',
        typographyDna: {
          emphasisStrategy: 'line-split',
          emphasisWord: '',
          scaleBoost: 'uniform',
          tilt: 'none',
          shadowStyle: 'soft-lift',
          strokeWeight: 'hairline',
          italic: false,
          fillStyle: 'gold-gradient',
          strokeStyle: 'dark',
          caseStyle: 'uppercase',
          textDepth: 'front',
          fontFamily: 'Playfair Display',
          accentDecoration: 'none',
          subBadgeStyle: 'editorial-card',
          frameStyle: 'header-bar',
        },
        palette: {
          primary: '#FFFFFF',
          accent: '#FACC15',
          scrimColor: '#05070B',
        },
        scenePrompt: 'Test',
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    expect(headerDoc.layerOrder).toContain('header-bar');
    const headerSvg = buildLayeredOverlaySvg(headerDoc);
    expect(headerSvg).toContain('font-family="Playfair Display"');
    expect(headerSvg).toContain('id="hb-shadow"');
    expect(headerSvg).toContain('stroke="#FACC15" stroke-width="2"');
    const headerPng = await renderLayeredPreviewPng({
      basePlateBuffer: basePlate,
      doc: headerDoc,
    });
    expect(headerPng.length).toBeGreaterThan(5000);
  });

  it('supports Wave 2C light-mode WCAG guards, white scrims, dark ink, and skips dark corner vignette', async () => {
    expect(resolveSafeScrimColor('#05070B', '#FFFFFF', 'light')).toBe(
      '#FFFFFF'
    );
    expect(resolveSafeScrimColor('#F8FAFC', '#FFFFFF', 'light')).toBe(
      '#F8FAFC'
    );
    expect(
      resolveHighContrastHeadlineFill({
        candidatePrimary: '#FFFFFF',
        presetFill: '#FFFFFF',
        strokeColor: '#0A0A0A',
        scrimColor: '#FFFFFF',
        scrimOpacity: 0.92,
        theme: 'light',
      })
    ).toBe('#0A0A0A');

    const basePlate = await sharp({
      create: {
        width: 1280,
        height: 720,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 1 },
      },
    })
      .png()
      .toBuffer();

    const lightDoc = buildLayeredCanvasDocument({
      bet: {
        textLane: 'top-band',
        archetype: 'proof-closeup',
        headline: 'github/ai-editing',
        textPreset: 'clean',
        typographyDna: {
          emphasisStrategy: 'clean-impact',
          emphasisWord: '',
          scaleBoost: 'uniform',
          tilt: 'none',
          shadowStyle: 'soft-lift',
          strokeWeight: 'none',
          italic: false,
          fillStyle: 'solid',
          strokeStyle: 'dark',
          caseStyle: 'mixed',
          textDepth: 'front',
          fontFamily: 'Montserrat',
          accentDecoration: 'brush-underline',
          subBadgeStyle: 'pill',
          frameStyle: 'header-bar',
          theme: 'light',
        },
        palette: {
          primary: '#0A0A0A',
          accent: '#10B981',
          scrimColor: '#FFFFFF',
        },
        scenePrompt: 'Bright white studio',
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });

    expect(lightDoc.canvas?.backgroundColor).toBe('#FFFFFF');
    const lightSvg = buildLayeredOverlaySvg(lightDoc);
    expect(lightSvg).not.toContain('id="text-bloom"');
    const lightPng = await renderLayeredPreviewPng({
      basePlateBuffer: basePlate,
      doc: lightDoc,
    });
    const raw = await sharp(lightPng).ensureAlpha().raw().toBuffer();
    // Top-left corner (8,8) must remain dazzling white (>= 245) — no dark vignette!
    const px = (8 * 1280 + 8) * 4;
    expect(raw[px]!).toBeGreaterThanOrEqual(245);
    expect(raw[px + 1]!).toBeGreaterThanOrEqual(245);
    expect(raw[px + 2]!).toBeGreaterThanOrEqual(245);
  });

  it('scales ultra-wide styled headlines below 0.65 down to the 0.05 floor (PR 53 Qodo #4)', () => {
    const longToken =
      'SUPERLONGUNBROKENHEADLINETOKENFOROVERFLOWTESTING1234567890';
    const doc = {
      schemaVersion: 1 as const,
      canvas: { width: 1280, height: 720, backgroundColor: '#05070B' },
      layers: [
        {
          id: 'headline-text',
          name: 'Headline Text',
          type: 'text' as const,
          content: longToken,
          fontFamily: 'Anton',
          fontSize: 120,
          fontWeight: 400,
          textAlign: 'left' as const,
          verticalAlign: 'middle' as const,
          fill: '#FFFFFF',
          stroke: '#0A0A0A',
          strokeWidth: 8,
          letterSpacing: -1,
          lineHeight: 0.9,
          textDecoration: 'none' as const,
          textTransform: 'uppercase' as const,
          styleRuns: [{ start: 0, end: 10, fill: '#FACC15' }],
          visible: true,
          locked: false,
          opacity: 100,
          blendMode: 'normal' as const,
          transform: {
            x: 56,
            y: 120,
            width: 320,
            height: 200,
            rotation: 0,
            scaleX: 1,
            scaleY: 1,
            skewX: 0,
            skewY: 0,
          },
        },
      ],
      layerOrder: ['headline-text'],
    };
    const svg = buildLayeredOverlaySvg(doc);
    const sizes = [...svg.matchAll(/font-size="([0-9.]+)"/g)].map(m =>
      parseFloat(m[1]!)
    );
    expect(sizes.length).toBeGreaterThan(0);
    // Must shrink well below old 0.65 * 120 = 78px and below old 24px clamp
    expect(Math.max(...sizes)).toBeLessThan(24);
  });

  it('extends scrim coverage/opacity for tall top-band strips to keep contrast check meaningful (PR 53 Qodo #9)', () => {
    const doc = buildLayeredCanvasDocument({
      bet: {
        textLane: 'top-band',
        archetype: 'proof-closeup',
        headline: 'HUGE TALL MULTILINE STRIP',
        textPreset: 'beast',
        palette: {
          primary: '#FFFFFF',
          accent: '#FACC15',
          scrimColor: '#05070B',
        },
        scenePrompt: 'Low subject with tall headline band',
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
      faceBoxes: [{ x: 0.35, y: 0.82, width: 0.3, height: 0.16 }],
    });
    const scrimLayer = doc.layers.find(
      l => (l as { id?: string }).id === 'adaptive-scrim'
    ) as {
      scrimConfig: {
        coverage: number;
        opacity: number;
        direction: 'left' | 'right' | 'top' | 'bottom';
        color: string;
        targetContrast: number;
      };
    };
    const headlineLayer = doc.layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as { transform: { x: number; y: number; width: number; height: number } };
    const edgeOpacity = scrimOpacityAtHeadlineFarEdge(
      scrimLayer.scrimConfig,
      headlineLayer.transform
    );
    expect(scrimLayer.scrimConfig.coverage).toBeGreaterThanOrEqual(0.68);
    expect(scrimLayer.scrimConfig.opacity).toBeGreaterThanOrEqual(0.85);
    expect(edgeOpacity).toBeGreaterThan(0);
  });

  it('bundles static non-variable Wave 3A TTFs (no fvar), renders all 4 fonts + curved/hand-drawn arrows below headline, and omits arrow when faces block both arcs', async () => {
    const wave3aFiles = [
      'BlackOpsOne-Regular.ttf',
      'ChakraPetch-Bold.ttf',
      'JetBrainsMono-ExtraBold.ttf',
      'PermanentMarker-Regular.ttf',
    ];
    for (const fileName of wave3aFiles) {
      const fullPath = BUNDLED_FONT_FILES.find(p => p.endsWith(fileName));
      expect(fullPath).toBeDefined();
      const buf = fs.readFileSync(fullPath!);
      expect(buf.length).toBeGreaterThan(20_000);
      const numTables = buf.readUInt16BE(4);
      const tags = new Set<string>();
      for (let i = 0; i < numTables; i += 1) {
        const rec = 12 + i * 16;
        tags.add(buf.subarray(rec, rec + 4).toString('ascii'));
      }
      expect(tags.has('head')).toBe(true);
      expect(tags.has('cmap')).toBe(true);
      expect(tags.has('fvar')).toBe(false);
    }

    const basePlate = await sharp({
      create: {
        width: 1280,
        height: 720,
        channels: 4,
        background: { r: 10, g: 14, b: 22, alpha: 1 },
      },
    })
      .png()
      .toBuffer();

    for (const [fontFamily, expectedWeight, arrowMode] of [
      ['Black Ops One', 400, 'curved'],
      ['Chakra Petch', 700, 'hand-drawn'],
      ['JetBrains Mono', 800, 'curved'],
      ['Permanent Marker', 400, 'hand-drawn'],
    ] as const) {
      const doc = buildLayeredCanvasDocument({
        bet: {
          textLane: 'left-third',
          archetype: 'proof-closeup',
          headline:
            fontFamily === 'JetBrains Mono' ? '00:47 LEFT' : 'NO ESCAPE',
          textPreset: 'beast',
          typographyDna: {
            emphasisStrategy: 'clean-impact',
            emphasisWord: '',
            scaleBoost: 'uniform',
            tilt: 'none',
            shadowStyle: 'soft-lift',
            strokeWeight: 'bold',
            italic: false,
            fillStyle: 'solid',
            strokeStyle: 'dark',
            caseStyle: 'uppercase',
            textDepth: 'front',
            fontFamily,
            accentDecoration: 'none',
            subBadgeStyle: 'pill',
            frameStyle: 'none',
            theme: 'dark',
            calloutArrow: arrowMode,
          },
          palette: {
            primary: '#FFFFFF',
            accent: '#FF2E2E',
            scrimColor: '#05070B',
          },
          scenePrompt: 'Dramatic dark studio scene',
        },
        basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
      });
      const hl = doc.layers.find(
        l => (l as { id?: string }).id === 'headline-text'
      ) as { fontFamily: string; fontWeight: number };
      expect(hl.fontFamily).toBe(fontFamily);
      expect(hl.fontWeight).toBe(expectedWeight);
      expect(doc.layerOrder.indexOf('callout-shape')).toBeLessThan(
        doc.layerOrder.indexOf('headline-text')
      );

      const svg = buildLayeredOverlaySvg(doc);
      expect(svg).toContain('id="arrow-shadow"');
      expect(svg.indexOf('id="arrow-shadow"')).toBeLessThan(
        svg.indexOf(`font-family="${fontFamily}"`)
      );

      const png = await renderLayeredPreviewPng({
        basePlateBuffer: basePlate,
        doc,
      });
      expect(png.length).toBeGreaterThan(5000);
    }

    // Face covering the arrow target band on both arcs omits callout-shape
    const blockedDoc = buildLayeredCanvasDocument({
      bet: {
        textLane: 'left-third',
        archetype: 'emotion-reaction',
        headline: 'WATCH OUT',
        textPreset: 'beast',
        typographyDna: {
          emphasisStrategy: 'clean-impact',
          emphasisWord: '',
          scaleBoost: 'uniform',
          tilt: 'none',
          shadowStyle: 'soft-lift',
          strokeWeight: 'bold',
          italic: false,
          fillStyle: 'solid',
          strokeStyle: 'dark',
          caseStyle: 'uppercase',
          textDepth: 'front',
          fontFamily: 'Black Ops One',
          accentDecoration: 'none',
          subBadgeStyle: 'pill',
          frameStyle: 'none',
          theme: 'dark',
          calloutArrow: 'curved',
        },
        palette: {
          primary: '#FFFFFF',
          accent: '#FF2E2E',
          scrimColor: '#05070B',
        },
        scenePrompt: 'Giant close-up face right next to headline',
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
      faceBoxes: [{ x: 520, y: 40, width: 680, height: 640 }],
    });
    expect(
      blockedDoc.layers.find(l => (l as { id?: string }).id === 'callout-shape')
    ).toBeUndefined();
  });

  it('omits headline & scrim in zero-text mode and renders light/dark social quote cards via resvg (Wave 3B)', async () => {
    const basePlate = await sharp({
      create: {
        width: 1280,
        height: 720,
        channels: 4,
        background: { r: 16, g: 24, b: 39, alpha: 1 },
      },
    })
      .png()
      .toBuffer();

    const zeroDoc = buildLayeredCanvasDocument({
      bet: {
        textLane: 'left-third',
        archetype: 'emotion-reaction',
        headline: '',
        textPreset: 'beast',
        typographyDna: {
          emphasisStrategy: 'clean-impact',
          emphasisWord: '',
          scaleBoost: 'uniform',
          tilt: 'none',
          shadowStyle: 'soft-lift',
          strokeWeight: 'bold',
          italic: false,
          fillStyle: 'solid',
          strokeStyle: 'dark',
          caseStyle: 'uppercase',
          textDepth: 'front',
          fontFamily: 'auto',
          accentDecoration: 'none',
          subBadgeStyle: 'pill',
          frameStyle: 'none',
          theme: 'dark',
          calloutArrow: 'curved',
          textMode: 'none',
        },
        palette: {
          primary: '#FFFFFF',
          accent: '#FF2E2E',
          scrimColor: '#05070B',
        },
        scenePrompt: 'Full frame wagyu steak sizzling',
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
    });
    expect(
      zeroDoc.layers.find(l => (l as { id?: string }).id === 'headline-text')
    ).toBeUndefined();
    expect(
      zeroDoc.layers.find(l => (l as { id?: string }).id === 'adaptive-scrim')
    ).toBeUndefined();
    expect(
      zeroDoc.layers.find(l => (l as { id?: string }).id === 'callout-shape')
    ).toBeUndefined();

    for (const cardTheme of ['light', 'dark'] as const) {
      const cardDoc = buildLayeredCanvasDocument({
        bet: {
          textLane: 'left-third',
          archetype: 'proof-closeup',
          headline: 'THIS IS WILD',
          textPreset: 'beast',
          socialCard: {
            author: 'Alex Rivera',
            handle: '@alexbuilds',
            quote: 'We cut latency by 80 percent.',
            theme: cardTheme,
            badgeLabel: 'BREAKING',
            verified: true,
            accentColor: '#0EA5E9',
          },
          palette: {
            primary: '#FFFFFF',
            accent: '#0EA5E9',
            scrimColor: '#05070B',
          },
          scenePrompt: 'Dramatic dark studio scene',
        },
        basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
      });
      const svg = buildLayeredOverlaySvg(cardDoc);
      expect(svg).toContain('id="social-card-clip"');
      expect(svg).toContain('id="social-card-shadow"');
      expect(svg).not.toMatch(/twitter|x-logo/i);
      const png = await renderLayeredPreviewPng({
        basePlateBuffer: basePlate,
        doc: cardDoc,
      });
      expect(png.length).toBeGreaterThan(5000);
    }
  });

  it('places default social-card clear of headline-text, callout-shape, and duration corner', () => {
    const durationZone = {
      x: SAFE_ZONE_DURATION_X,
      y: SAFE_ZONE_DURATION_Y,
      width: 1280 - SAFE_ZONE_DURATION_X,
      height: 720 - SAFE_ZONE_DURATION_Y,
    };

    const leftDoc = {
      width: 1280,
      height: 720,
      backgroundColor: '#000000',
      layers: [
        {
          id: 'headline-text',
          type: 'text',
          visible: true,
          transform: { x: 48, y: 200, width: 500, height: 220 },
        },
        {
          id: 'callout-shape',
          type: 'shape',
          visible: true,
          transform: { x: 560, y: 260, width: 180, height: 120 },
        },
      ],
      layerOrder: ['headline-text', 'callout-shape'],
    } as unknown as Parameters<typeof computeDefaultSocialCardRect>[0];
    const leftCard = computeDefaultSocialCardRect(leftDoc, 520, 230);
    expect(
      rectsOverlap(leftCard, { x: 48, y: 200, width: 500, height: 220 })
    ).toBe(false);
    expect(
      rectsOverlap(leftCard, { x: 560, y: 260, width: 180, height: 120 })
    ).toBe(false);
    expect(rectsOverlap(leftCard, durationZone)).toBe(false);

    const rightDoc = {
      width: 1280,
      height: 720,
      backgroundColor: '#000000',
      layers: [
        {
          id: 'headline-text',
          type: 'text',
          visible: true,
          transform: { x: 700, y: 180, width: 520, height: 200 },
        },
      ],
      layerOrder: ['headline-text'],
    } as unknown as Parameters<typeof computeDefaultSocialCardRect>[0];
    const rightCard = computeDefaultSocialCardRect(rightDoc, 520, 230);
    expect(
      rectsOverlap(rightCard, { x: 700, y: 180, width: 520, height: 200 })
    ).toBe(false);
    expect(rectsOverlap(rightCard, durationZone)).toBe(false);

    const topDoc = {
      width: 1280,
      height: 720,
      backgroundColor: '#000000',
      layers: [
        {
          id: 'headline-text',
          type: 'text',
          visible: true,
          transform: { x: 64, y: 36, width: 1152, height: 160 },
        },
      ],
      layerOrder: ['headline-text'],
    } as unknown as Parameters<typeof computeDefaultSocialCardRect>[0];
    const topCard = computeDefaultSocialCardRect(topDoc, 520, 230);
    expect(
      rectsOverlap(topCard, { x: 64, y: 36, width: 1152, height: 160 })
    ).toBe(false);
    expect(rectsOverlap(topCard, durationZone)).toBe(false);
  });

  it('keeps under-headline callout out of buildHeadlineOnlySvg, avoids screenshot-card on generated social-card, and handles long unbroken words & compact height', () => {
    const docWithArrowAndShot = buildLayeredCanvasDocument({
      bet: {
        textLane: 'left-third',
        archetype: 'proof-closeup',
        headline: 'HUGE GAIN',
        textPreset: 'beast',
        typographyDna: {
          emphasisStrategy: 'line-split',
          emphasisWord: '',
          scaleBoost: 'uniform',
          fillStyle: 'solid',
          strokeStyle: 'dark',
          strokeWeight: 'hairline',
          shadowStyle: 'soft-lift',
          caseStyle: 'uppercase',
          tilt: 'none',
          italic: false,
          textDepth: 'front',
          fontFamily: 'Anton',
          accentDecoration: 'none',
          subBadgeStyle: 'pill',
          frameStyle: 'none',
          theme: 'dark',
          calloutArrow: 'curved',
          textMode: 'headline',
        },
        socialCard: {
          author: 'Alex Rivera',
          handle: '@alexbuilds',
          quote:
            'https://example.com/very-long-unbroken-benchmark-report-url-that-must-wrap',
          theme: 'light',
          badgeLabel: 'PROOF',
          verified: true,
          accentColor: '#0EA5E9',
        },
        palette: {
          primary: '#FFFFFF',
          accent: '#0EA5E9',
          scrimColor: '#05070B',
        },
        scenePrompt: 'Dark studio.',
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
      screenshotUrl: 'https://res.cloudinary.com/demo/shot.png',
    });

    const headlineOnlySvg = buildHeadlineOnlySvg(docWithArrowAndShot) ?? '';
    expect(headlineOnlySvg).not.toContain('<path'); // curved arrow is excluded from headline-only occlusion SVG

    const shot = docWithArrowAndShot.layers.find(
      l => (l as { id?: string }).id === 'screenshot-card'
    ) as { transform: { x: number; y: number; width: number; height: number } };
    const card = docWithArrowAndShot.layers.find(
      l => (l as { id?: string }).id === 'social-card'
    ) as { transform: { x: number; y: number; width: number; height: number } };
    expect(shot).toBeDefined();
    expect(card).toBeDefined();

    // Compact height (140px) social card stays valid and wraps unbroken long word into SVG tspans/lines without throwing
    const compactDoc = {
      ...docWithArrowAndShot,
      layers: docWithArrowAndShot.layers.map(l =>
        (l as { id?: string }).id === 'social-card'
          ? {
              ...l,
              transform: {
                ...(l as { transform: Record<string, unknown> }).transform,
                height: 140,
              },
            }
          : l
      ),
    };
    const compactSvg = buildLayeredOverlaySvg(compactDoc);
    expect(compactSvg).toContain('id="social-card-clip"');
    const rendered = new Resvg(compactSvg).render();
    expect(rendered.width).toBe(1280);
  });

  it('avoids faceBoxes on social-card placement, renders duplicated cards with unique IDs/opacity/scale, preserves words on wrapped final line, and skips malformed card fields safely', () => {
    // 1. Face-aware placement: left-third headline + face in top-right pushes card away from top-right face
    const faceDoc = {
      width: 1280,
      height: 720,
      backgroundColor: '#000000',
      layers: [
        {
          id: 'headline-text',
          type: 'text',
          visible: true,
          transform: { x: 48, y: 180, width: 460, height: 220 },
        },
      ],
      layerOrder: ['headline-text'],
    } as unknown as Parameters<typeof computeDefaultSocialCardRect>[0];
    const topRightFace = { x: 760, y: 60, width: 320, height: 340 };
    const cardAvoidingFace = computeDefaultSocialCardRect(faceDoc, 520, 230, [
      topRightFace,
    ]);
    expect(rectsOverlap(cardAvoidingFace, padFaceBox(topRightFace))).toBe(
      false
    );

    // 2. Duplicated social cards render in layerOrder with unique clip/shadow IDs + opacity & scale + no word loss on 2-line wrap
    const multiDoc = {
      width: 1280,
      height: 720,
      backgroundColor: '#000000',
      layers: [
        {
          id: 'social-card',
          type: 'shape',
          visible: true,
          opacity: 70,
          transform: {
            x: 60,
            y: 60,
            width: 360,
            height: 200,
            rotation: -2,
            scaleX: 0.9,
            scaleY: 0.9,
          },
          socialCardConfig: {
            author: 'Alex',
            quote:
              'One two three four five six seven eight nine ten eleven twelve',
            theme: 'light',
            verified: true,
          },
        },
        {
          id: 'social-card-copy-1',
          type: 'shape',
          visible: true,
          opacity: 100,
          transform: {
            x: 620,
            y: 120,
            width: 480,
            height: 220,
            rotation: 3,
            scaleX: 1,
            scaleY: 1,
          },
          socialCardConfig: {
            author: 'Maya',
            quote: 'Second card renders cleanly.',
            theme: 'dark',
            verified: false,
          },
        },
        {
          id: 'social-card-bad',
          type: 'shape',
          visible: true,
          transform: { x: 100, y: 400, width: 400, height: 200 },
          socialCardConfig: {
            author: 123 as unknown as string,
            quote: { bad: true } as unknown as string,
            theme: 'dark',
          },
        },
      ],
      layerOrder: ['social-card', 'social-card-copy-1', 'social-card-bad'],
    } as unknown as Parameters<typeof buildLayeredOverlaySvg>[0];

    const multiSvg = buildLayeredOverlaySvg(multiDoc);
    expect(multiSvg).toContain('id="social-card-clip"');
    expect(multiSvg).toContain('id="social-card-clip-1"');
    expect(multiSvg).toContain('id="social-card-shadow-1"');
    expect(multiSvg).toContain('opacity="0.700"');
    expect(multiSvg).toContain('scale(0.900 0.900)');
    expect(multiSvg).toContain('Second card');
    expect(multiSvg).toContain('renders cleanly.');
    // Confirm words weren't dropped mid-sentence before ellipsis
    expect(multiSvg).toContain('One two three');
    expect(multiSvg).not.toContain('social-card-clip-2');
    const rendered = new Resvg(multiSvg).render();
    expect(rendered.width).toBe(1280);
  });

  it('prevents buildSubBadgeLayer from overlapping a boosted 3-line right-third headline near the duration zone', () => {
    const headlineRect = { x: 760, y: 150, width: 470, height: 340 };
    const headlineLineCount = 3;
    const headlineFontSize = 104;
    const headlineLineHeight = 1.0;
    const headlineScaleFactor = 1.16;
    const badge = buildSubBadgeLayer({
      badgeText: 'REAL MONTHLY SAVINGS',
      headlineRect,
      headlineLineCount,
      headlineFontSize,
      headlineLineHeight,
      headlineScaleFactor,
      align: 'right',
      accentColor: '#38BDF8',
      badgeStyle: 'pill',
      obstacles: [],
      faceBoxes: [],
    });

    const lineStep = Math.round(headlineFontSize * headlineLineHeight);
    const boostedExtraH = Math.round(
      headlineFontSize * (headlineScaleFactor - 1)
    );
    const strokeDescenderMargin = Math.round(headlineFontSize * 0.12);
    const headlineBlockH =
      headlineLineCount * lineStep + boostedExtraH + strokeDescenderMargin;
    const headlineBlockTop = Math.round(
      headlineRect.y + (headlineRect.height - headlineBlockH) / 2
    );
    const headlineBlockBottom = headlineBlockTop + headlineBlockH;

    if (badge) {
      const clearsBelow = badge.rect.y >= headlineBlockBottom + 10;
      const clearsAbove =
        badge.rect.y + badge.rect.height <= headlineBlockTop - 10;
      expect(clearsBelow || clearsAbove).toBe(true);
    } else {
      expect(badge).toBeNull();
    }
  });

  it('omits header-bar when a face forces a top-band headline onto a side lane', () => {
    const doc = buildLayeredCanvasDocument({
      bet: {
        textLane: 'top-band',
        archetype: 'emotion-reaction',
        headline: 'I QUIT AWS',
        textPreset: 'clean',
        typographyDna: {
          emphasisStrategy: 'clean-impact',
          emphasisWord: '',
          scaleBoost: 'uniform',
          tilt: 'none',
          shadowStyle: 'soft-lift',
          strokeWeight: 'none',
          italic: false,
          fillStyle: 'solid',
          strokeStyle: 'dark',
          caseStyle: 'uppercase',
          textDepth: 'front',
          fontFamily: 'Montserrat',
          accentDecoration: 'none',
          subBadgeStyle: 'pill',
          frameStyle: 'header-bar',
          theme: 'light',
        },
        palette: {
          primary: '#0A0A0A',
          accent: '#10B981',
          scrimColor: '#FFFFFF',
        },
        scenePrompt: 'Bright white studio portrait',
      },
      basePlateUrl: 'https://res.cloudinary.com/demo/plate.png',
      // High-centered face occupying the top-band forces headline onto right-third
      faceBoxes: [{ x: 180, y: 40, width: 340, height: 340 }],
    });

    const scrim = doc.layers.find(
      l => (l as { id?: string }).id === 'adaptive-scrim'
    ) as { scrimConfig?: { direction?: string } } | undefined;
    expect(scrim?.scrimConfig?.direction).toBe('right');
    expect(doc.layerOrder).not.toContain('header-bar');
  });

  it('uses shared resolveHeadlineScaleFactor and guards slab-fit above-headline badge fallback', () => {
    expect(resolveHeadlineScaleFactor('hero-word')).toBe(1.28);
    expect(resolveHeadlineScaleFactor('punch-boost')).toBe(1.16);
    expect(resolveHeadlineScaleFactor('uniform')).toBe(1.0);
    expect(resolveHeadlineScaleFactor(undefined)).toBe(1.0);

    // Tall headline box occupying y=180..540 (height 360); slab-fit expands to ~0.96*360=346px
    // Bottom slot hits duration safe zone; above slot must stay above headlineBlockTop (y=187)
    const headlineRect = { x: 760, y: 180, width: 470, height: 360 };
    const badge = buildSubBadgeLayer({
      badgeText: 'PROVEN BENCHMARK',
      headlineRect,
      headlineLineCount: 2,
      headlineFontSize: 80,
      headlineLineHeight: 1.0,
      headlineScaleFactor: resolveHeadlineScaleFactor('uniform'),
      headlineSlabFit: true,
      align: 'right',
      accentColor: '#FACC15',
      badgeStyle: 'pill',
      obstacles: [{ x: 760, y: 550, width: 470, height: 80 }],
      faceBoxes: [],
    });

    const slabBlockH = Math.round(headlineRect.height * 0.96);
    const slabTop = Math.round(
      headlineRect.y + (headlineRect.height - slabBlockH) / 2
    );
    expect(badge).not.toBeNull();
    expect(badge!.rect.y + badge!.rect.height).toBeLessThanOrEqual(
      slabTop - 10
    );
  });
});
