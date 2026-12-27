import type { ImageLayer } from '../types/editor.types';

export const DEFAULT_CANVAS_WIDTH = 1280;
export const DEFAULT_CANVAS_HEIGHT = 720;
export const MAX_CANVAS_EDGE = 4096;
export const MAX_CANVAS_AREA = 16_777_216;

export interface ImageDimensions {
  width: number;
  height: number;
}

/**
 * Clamp canvas dimensions proportionally to stay within cross-browser
 * `<canvas>` limits (e.g. iOS Safari 4096x4096 / 16.7M px) while keeping
 * 4K UHD (3840x2160) and 4K DCI (4096x2160) lossless.
 */
export function clampCanvasDimensions(
  width: number,
  height: number,
  maxEdge = MAX_CANVAS_EDGE,
  maxArea = MAX_CANVAS_AREA
): ImageDimensions {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { width: DEFAULT_CANVAS_WIDTH, height: DEFAULT_CANVAS_HEIGHT };
  }
  const scale = Math.min(
    1,
    maxEdge / Math.max(width, height),
    Math.sqrt(maxArea / (width * height))
  );
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Probe the natural pixel dimensions of an image URL or data URL.
 *
 * - Sets `crossOrigin = 'anonymous'` BEFORE assigning `src` for remote URLs
 *   so cached CORS responses match CanvasEngine without tainting exports.
 * - Verifies `complete && naturalWidth > 0 && naturalHeight > 0` for cached
 *   images (since `complete` is also `true` on empty or broken images).
 * - Cleans up handlers and timeout timer on completion.
 */
export async function probeImageDimensions(
  src: string,
  timeoutMs = 8000
): Promise<ImageDimensions | null> {
  if (!src || typeof Image === 'undefined') {
    return null;
  }

  return new Promise<ImageDimensions | null>((resolve) => {
    const img = new Image();
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
    };

    const finish = (result: ImageDimensions | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const timer = setTimeout(() => finish(null), timeoutMs);

    img.onload = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        finish({ width: img.naturalWidth, height: img.naturalHeight });
      } else {
        finish(null);
      }
    };

    img.onerror = () => finish(null);

    if (!src.startsWith('data:') && !src.startsWith('blob:')) {
      img.crossOrigin = 'anonymous';
    }

    img.src = src;

    if (img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      finish({ width: img.naturalWidth, height: img.naturalHeight });
      return;
    }

    if (typeof img.decode === 'function') {
      img.decode().then(
        () => {
          if (img.naturalWidth > 0 && img.naturalHeight > 0) {
            finish({ width: img.naturalWidth, height: img.naturalHeight });
          } else {
            finish(null);
          }
        },
        () => {
          // Wait for onerror/timeout or ignore if already handled
          if (img.complete && !(img.naturalWidth > 0 && img.naturalHeight > 0)) {
            finish(null);
          }
        }
      );
    }
  });
}

/**
 * Build a complete Background ImageLayer aligned 1:1 with canvas dimensions.
 */
export function createBackgroundImageLayer(
  src: string,
  width: number,
  height: number,
  locked = true
): ImageLayer {
  return {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
    name: 'Background',
    type: 'image',
    visible: true,
    locked,
    opacity: 100,
    blendMode: 'normal',
    transform: {
      x: 0,
      y: 0,
      width,
      height,
      rotation: 0,
      scaleX: 1,
      scaleY: 1,
      skewX: 0,
      skewY: 0,
    },
    effects: [],
    src,
    originalWidth: width,
    originalHeight: height,
    filters: {
      brightness: 100,
      contrast: 100,
      saturation: 100,
      hue: 0,
      blur: 0,
      sharpen: 0,
      noise: 0,
      sepia: 0,
      grayscale: 0,
      invert: 0,
    },
  };
}
