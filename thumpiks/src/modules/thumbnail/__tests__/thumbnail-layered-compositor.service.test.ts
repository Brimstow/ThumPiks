jest.mock('sharp', () => jest.requireActual('sharp'));

import fs from 'fs';
import sharp from 'sharp';
import { Resvg } from '@resvg/resvg-js';
import {
  buildLayeredCanvasDocument,
  buildLayeredOverlaySvg,
  BUNDLED_FONT_FILES,
  escapeXml,
  hexContrastRatio,
  hexRelativeLuminance,
  MIN_SIBLING_GAP,
  padFaceBox,
  rectsOverlap,
  renderLayeredPreviewPng,
  resolveHighContrastHeadlineFill,
  resolveOverlayLayout,
  resolveSafeScrimColor,
  SAFE_ZONE_DURATION_X,
  SAFE_ZONE_DURATION_Y,
  scrimOpacityAtHeadlineFarEdge,
  scrimSpecForLane,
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

  it('uses Studio percentage opacity (100), matches lineHeight 0.96, and avoids logo/headline/screenshot overlap', () => {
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

      expect(headline.lineHeight).toBe(0.96);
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
    expect(BUNDLED_FONT_FILES).toHaveLength(5);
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
    expect(scrim.color).toBe('#090B10');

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
    // 3-stop directional scrim gradient with mid-stop
    const stopMatches = svg.match(/<stop\s/g) ?? [];
    expect(stopMatches).toHaveLength(3);
    expect(svg).toContain('fill="#E11D48" fill-opacity="1"');
    expect(svg).not.toContain('fill-opacity="0.92"');
  });
});
