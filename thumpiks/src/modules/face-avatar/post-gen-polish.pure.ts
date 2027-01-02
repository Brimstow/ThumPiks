export const POST_GEN_PASS_TYPES = [
  'pore_restore',
  'relight',
  'glare_fix',
  'expression_swap',
] as const;

export type PostGenPassType = (typeof POST_GEN_PASS_TYPES)[number];

export interface NormalizedFaceBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CropRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export const POSTGEN_MAX_IMAGE_BYTES = 7 * 1024 * 1024;
export const POSTGEN_MIN_CROP_PX = 256;

const MARGIN_BY_PASS: Record<PostGenPassType, number> = {
  pore_restore: 0.6,
  glare_fix: 0.6,
  expression_swap: 0.65,
  relight: 0,
};

export function isFaceCropPass(passType: PostGenPassType): boolean {
  return passType !== 'relight';
}

export function getCropMarginFactor(passType: PostGenPassType): number {
  return MARGIN_BY_PASS[passType];
}

/**
 * Fixed, server-owned prompts for AI Studio Passes.
 * Zero free-text user prompt injection is accepted on this endpoint.
 */
export function buildPostGenPassPrompt(passType: PostGenPassType): string {
  switch (passType) {
    case 'pore_restore':
      return (
        'Restore natural human skin pores, subtle micro-texture, realistic specular highlights, ' +
        'and crisp fine hair and eyebrow strands on the face in this close-up crop. ' +
        'Remove waxy, plastic, or over-smoothed AI artifacts while strictly preserving the exact ' +
        'facial identity, age, expression, skin tone, lighting, camera angle, framing, and alignment.'
      );
    case 'glare_fix':
      return (
        'Remove harsh specular reflections, whiteout patches, and monitor or ring-light glare from ' +
        'the eyeglasses lenses in this close-up crop, revealing clear, natural eyes behind the lenses. ' +
        'Keep the exact frame shape, lens edges, facial identity, skin tone, expression, lighting, ' +
        'and pixel alignment completely unchanged.'
      );
    case 'expression_swap':
      return (
        'Image 1 is the target thumbnail face crop whose exact lighting, shadows, color temperature, ' +
        'camera angle, head position, hair, clothing, framing, and background must remain unchanged. ' +
        'Image 2 is the reference expression photo of the same person. ' +
        'Transfer ONLY the facial expression (eyes, eyebrows, mouth, cheeks) from Image 2 onto the ' +
        "subject in Image 1 while matching Image 1's exact lighting, skin tone, and framing."
      );
    case 'relight':
      return (
        "Harmonize the subject's lighting seamlessly with the surrounding background environment in this " +
        'image. Match the key light direction, rim light hue, shadow falloff, and ambient bounce light ' +
        'naturally onto the face, hair, and shoulders. Do NOT alter facial identity, expression, pose, ' +
        'clothing, background composition, or overall framing.'
      );
  }
}

/**
 * Computes a clamped integer crop rectangle around a normalized face box for Focus-and-Refine.
 * Enforces a minimum 256px span (bounded by image dimensions) and keeps the aspect ratio inside
 * [0.75, 1.33] so OpenRouter 1:1 / 4:3 edits maintain sharp detail and reliable alignment.
 */
export function computePaddedFaceCropRect(
  faceBox: NormalizedFaceBox,
  imgWidth: number,
  imgHeight: number,
  marginFactor: number
): CropRect {
  const safeW = Math.max(1, Math.floor(imgWidth));
  const safeH = Math.max(1, Math.floor(imgHeight));
  const safeMargin = Math.max(0, Math.min(marginFactor, 1.5));

  const bx = Math.max(0, Math.min(1, faceBox.x)) * safeW;
  const by = Math.max(0, Math.min(1, faceBox.y)) * safeH;
  const bw = Math.max(1, Math.min(1, faceBox.width) * safeW);
  const bh = Math.max(1, Math.min(1, faceBox.height) * safeH);

  const cx = bx + bw * 0.5;
  const cy = by + bh * 0.5;

  let cropW = bw * (1 + safeMargin * 2);
  let cropH = bh * (1 + safeMargin * 2);

  // Keep crop roughly square-ish inside [0.75, 1.33]
  const MIN_RATIO = 0.75;
  const MAX_RATIO = 1.33;
  if (cropW / cropH < MIN_RATIO) {
    cropW = cropH * MIN_RATIO;
  } else if (cropW / cropH > MAX_RATIO) {
    cropH = cropW / MAX_RATIO;
  }

  // Enforce minimum span clamped to image dimensions
  const minW = Math.min(safeW, POSTGEN_MIN_CROP_PX);
  const minH = Math.min(safeH, POSTGEN_MIN_CROP_PX);
  if (cropW < minW) {
    cropW = minW;
  }
  if (cropH < minH) {
    cropH = minH;
  }

  // Clamp dimensions to image bounds
  cropW = Math.min(safeW, Math.round(cropW));
  cropH = Math.min(safeH, Math.round(cropH));

  let left = Math.round(cx - cropW * 0.5);
  let top = Math.round(cy - cropH * 0.5);

  if (left < 0) left = 0;
  if (top < 0) top = 0;
  if (left + cropW > safeW) left = safeW - cropW;
  if (top + cropH > safeH) top = safeH - cropH;

  return {
    left: Math.max(0, left),
    top: Math.max(0, top),
    width: Math.max(1, cropW),
    height: Math.max(1, cropH),
  };
}

/**
 * Generates a smooth Gaussian-like radial-gradient SVG elliptical alpha mask
 * for seamless non-Poisson paste-back onto the original full-resolution frame.
 */
export function buildFeatheredOvalMaskSvg(
  width: number,
  height: number
): string {
  const safeW = Math.max(1, Math.round(width));
  const safeH = Math.max(1, Math.round(height));
  const cx = (safeW * 0.5).toFixed(2);
  const cy = (safeH * 0.5).toFixed(2);
  const rx = (safeW * 0.48).toFixed(2);
  const ry = (safeH * 0.48).toFixed(2);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${safeW}" height="${safeH}" viewBox="0 0 ${safeW} ${safeH}">`,
    '<defs>',
    '<radialGradient id="feather" cx="50%" cy="50%" r="50%">',
    '<stop offset="0%" stop-color="#ffffff" stop-opacity="1" />',
    '<stop offset="56%" stop-color="#ffffff" stop-opacity="1" />',
    '<stop offset="78%" stop-color="#ffffff" stop-opacity="0.55" />',
    '<stop offset="93%" stop-color="#ffffff" stop-opacity="0.12" />',
    '<stop offset="100%" stop-color="#ffffff" stop-opacity="0" />',
    '</radialGradient>',
    '</defs>',
    `<ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="url(#feather)" />`,
    '</svg>',
  ].join('');
}

const SUPPORTED_ASPECT_RATIOS: ReadonlyArray<{ label: string; value: number }> =
  [
    { label: '1:1', value: 1 },
    { label: '4:3', value: 4 / 3 },
    { label: '3:4', value: 3 / 4 },
    { label: '16:9', value: 16 / 9 },
  ];

export function resolveCropAspectRatio(width: number, height: number): string {
  const ratio = width / Math.max(1, height);
  let best = SUPPORTED_ASPECT_RATIOS[0]!;
  let bestDiff = Math.abs(ratio - best.value);
  for (let i = 1; i < SUPPORTED_ASPECT_RATIOS.length; i += 1) {
    const candidate = SUPPORTED_ASPECT_RATIOS[i]!;
    const diff = Math.abs(ratio - candidate.value);
    if (diff < bestDiff) {
      best = candidate;
      bestDiff = diff;
    }
  }
  return best.label;
}
