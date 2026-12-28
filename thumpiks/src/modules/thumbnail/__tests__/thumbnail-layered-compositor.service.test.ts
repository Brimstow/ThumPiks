jest.mock('sharp', () => jest.requireActual('sharp'));

import sharp from 'sharp';
import {
  buildLayeredCanvasDocument,
  buildLayeredOverlaySvg,
  escapeXml,
  renderLayeredPreviewPng,
  SAFE_ZONE_DURATION_X,
  SAFE_ZONE_DURATION_Y,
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
});
