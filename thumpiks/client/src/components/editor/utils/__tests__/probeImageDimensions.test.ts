import {
  DEFAULT_CANVAS_HEIGHT,
  DEFAULT_CANVAS_WIDTH,
  createBackgroundImageLayer,
  probeImageDimensions,
} from '../probeImageDimensions';

describe('probeImageDimensions', () => {
  const originalImage = global.Image;

  afterEach(() => {
    global.Image = originalImage;
  });

  it('sets crossOrigin before src for remote URLs and reads natural dimensions', async () => {
    const events: string[] = [];

    (global as any).Image = class MockImage {
      private _crossOrigin = '';
      complete = false;
      naturalWidth = 1344;
      naturalHeight = 768;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      get crossOrigin() {
        return this._crossOrigin;
      }
      set crossOrigin(value: string) {
        events.push(`crossOrigin:${value}`);
        this._crossOrigin = value;
      }
      set src(value: string) {
        events.push(`src:${value}`);
        this.complete = true;
      }
    };

    const dims = await probeImageDimensions('https://res.cloudinary.com/demo/sample.jpg');
    expect(dims).toEqual({ width: 1344, height: 768 });
    expect(events).toEqual([
      'crossOrigin:anonymous',
      'src:https://res.cloudinary.com/demo/sample.jpg',
    ]);
  });

  it('does not set crossOrigin for data URIs', async () => {
    let crossOriginSet = false;

    (global as any).Image = class MockImage {
      complete = false;
      naturalWidth = 1280;
      naturalHeight = 720;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set crossOrigin(_v: string) {
        crossOriginSet = true;
      }
      set src(_v: string) {
        this.complete = true;
      }
    };

    const dims = await probeImageDimensions('data:image/png;base64,iVBORw0KGgo=');
    expect(dims).toEqual({ width: 1280, height: 720 });
    expect(crossOriginSet).toBe(false);
  });

  it('returns null on broken cached image (complete=true, naturalWidth=0)', async () => {
    (global as any).Image = class MockImage {
      complete = true;
      naturalWidth = 0;
      naturalHeight = 0;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_v: string) {
        Promise.resolve().then(() => this.onerror?.());
      }
    };

    const dims = await probeImageDimensions('https://example.com/broken.png');
    expect(dims).toBeNull();
  });

  it('returns null for empty src', async () => {
    expect(await probeImageDimensions('')).toBeNull();
  });
});

describe('createBackgroundImageLayer', () => {
  it('builds a Background layer aligned 1:1 with canvas dimensions', () => {
    const layer = createBackgroundImageLayer(
      'https://example.com/img.png',
      DEFAULT_CANVAS_WIDTH,
      DEFAULT_CANVAS_HEIGHT,
      true
    );
    expect(layer.name).toBe('Background');
    expect(layer.locked).toBe(true);
    expect(layer.transform.x).toBe(0);
    expect(layer.transform.y).toBe(0);
    expect(layer.transform.width).toBe(1280);
    expect(layer.transform.height).toBe(720);
    expect(layer.originalWidth).toBe(1280);
    expect(layer.originalHeight).toBe(720);
  });
});
