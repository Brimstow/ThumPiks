import type { NormalizedPoint } from '../pure/uniforms';

export const LANDMARK_MASK_SIZE = 320;

// Official MediaPipe FaceLandmarker 468/478 contour polygon vertex indices
const FACE_OVAL_INDICES: readonly number[] = [
  10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378,
  400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21,
  54, 103, 67, 109,
];

const LEFT_EYE_INDICES: readonly number[] = [
  33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246,
];

const RIGHT_EYE_INDICES: readonly number[] = [
  362, 382, 381, 380, 374, 373, 390, 249, 263, 466, 388, 387, 386, 385, 384,
  398,
];

const LEFT_EYEBROW_INDICES: readonly number[] = [
  70, 63, 105, 66, 107, 55, 65, 52, 53, 46,
];

const RIGHT_EYEBROW_INDICES: readonly number[] = [
  300, 293, 334, 296, 336, 285, 295, 282, 283, 276,
];

const OUTER_LIPS_INDICES: readonly number[] = [
  61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37,
  39, 40, 185,
];

const INNER_MOUTH_INDICES: readonly number[] = [
  78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308, 415, 310, 311, 312, 13, 82,
  81, 80, 191,
];

function rasterizePolygonAlpha(
  ctx: CanvasRenderingContext2D,
  landmarks: ReadonlyArray<NormalizedPoint>,
  indices: readonly number[],
  size: number,
  outChannel: Uint8Array
): void {
  ctx.clearRect(0, 0, size, size);
  ctx.beginPath();
  let drawn = 0;
  for (const idx of indices) {
    const pt = landmarks[idx];
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    const x = pt.x * size;
    const y = pt.y * size;
    if (drawn === 0) {
      ctx.moveTo(x, y);
    } else {
      ctx.lineTo(x, y);
    }
    drawn += 1;
  }
  if (drawn < 3) return;
  ctx.closePath();
  ctx.fillStyle = '#ffffff';
  ctx.fill();

  const imgData = ctx.getImageData(0, 0, size, size).data;
  for (let i = 0; i < outChannel.length; i += 1) {
    const alpha = imgData[i * 4 + 3];
    if (alpha > outChannel[i]) {
      outChannel[i] = alpha;
    }
  }
}

/**
 * Builds a deterministic 320x320 RGBA landmark mask buffer with zero
 * premultiplied-alpha or Safari ctx.filter('blur') artifacts:
 *   R = skin (face oval minus eyes, eyebrows, lips)
 *   G = outer lips
 *   B = eyes (left + right)
 *   A = inner mouth cavity (teeth whitening mask)
 * Feathering is performed in WebGL2 via a fast 2-pass separable blur shader.
 */
export function buildLandmarkMaskData(
  landmarks: ReadonlyArray<NormalizedPoint>,
  size: number = LANDMARK_MASK_SIZE
): Uint8Array {
  const pixelCount = size * size;
  const rgba = new Uint8Array(pixelCount * 4);
  if (landmarks.length < 468) {
    return rgba;
  }

  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    canvas.width = 0;
    canvas.height = 0;
    return rgba;
  }

  try {
    const faceOval = new Uint8Array(pixelCount);
    const lips = new Uint8Array(pixelCount);
    const eyes = new Uint8Array(pixelCount);
    const brows = new Uint8Array(pixelCount);
    const mouthInner = new Uint8Array(pixelCount);

    rasterizePolygonAlpha(ctx, landmarks, FACE_OVAL_INDICES, size, faceOval);
    rasterizePolygonAlpha(ctx, landmarks, OUTER_LIPS_INDICES, size, lips);
    rasterizePolygonAlpha(ctx, landmarks, LEFT_EYE_INDICES, size, eyes);
    rasterizePolygonAlpha(ctx, landmarks, RIGHT_EYE_INDICES, size, eyes);
    rasterizePolygonAlpha(ctx, landmarks, LEFT_EYEBROW_INDICES, size, brows);
    rasterizePolygonAlpha(ctx, landmarks, RIGHT_EYEBROW_INDICES, size, brows);
    rasterizePolygonAlpha(ctx, landmarks, INNER_MOUTH_INDICES, size, mouthInner);

    for (let i = 0; i < pixelCount; i += 1) {
      const punchOut = Math.max(eyes[i], brows[i], lips[i]);
      const skin = Math.max(0, Math.round((faceOval[i] * (255 - punchOut)) / 255));
      const base = i * 4;
      rgba[base] = skin;
      rgba[base + 1] = lips[i];
      rgba[base + 2] = eyes[i];
      rgba[base + 3] = mouthInner[i];
    }
    return rgba;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
