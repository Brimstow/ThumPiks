import type { BakedBeautyRecipe } from '../types';
import {
  applyMasterIntensity,
  getSpotHealsForPhoto,
  MAX_SPOTS_PER_PHOTO,
} from './recipe';

export interface NormalizedPoint {
  x: number;
  y: number;
}

export interface FaceLandmarkMetrics {
  hasFace: boolean;
  faceHeightRatio: number;
  faceWidthRatio: number;
  interOcularDistance: number;
  faceCenter: NormalizedPoint;
  leftEyeCenter: NormalizedPoint;
  rightEyeCenter: NormalizedPoint;
  leftJawAnchor: NormalizedPoint;
  rightJawAnchor: NormalizedPoint;
  mouthLeft: NormalizedPoint;
  mouthRight: NormalizedPoint;
  crownAnchor: NormalizedPoint;
  underEyeLeft: NormalizedPoint;
  underEyeRight: NormalizedPoint;
  nasolabialLeft: NormalizedPoint;
  nasolabialRight: NormalizedPoint;
}

export interface RadialWarpHandle {
  cx: number;
  cy: number;
  radius: number;
  dx: number;
  dy: number;
}

export interface BeautyWebGLUniforms {
  hasLandmarks: number;
  showCropHint: boolean;
  warpGate: number;
  smoothGate: number;
  smooth: number;
  textureClarity: number;
  deShine: number;
  rednessBlemish: number;
  darkCircles: number;
  nasolabial: number;
  warmth: number;
  radiance: number;
  eyeSparkle: number;
  eyeBrighten: number;
  teethWhiten: number;
  faceWidthRatio: number;
  aspect: number;
  warpHandles: RadialWarpHandle[];
  eyeLeftCenter: NormalizedPoint;
  eyeRightCenter: NormalizedPoint;
  eyeWarpRadius: number;
  eyeEnlargeStrength: number;
  underEyeLeft: NormalizedPoint;
  underEyeRight: NormalizedPoint;
  underEyeRadius: number;
  nasolabialLeft: NormalizedPoint;
  nasolabialRight: NormalizedPoint;
  nasolabialRadius: number;
  spotCount: number;
  spotsBuffer: Float32Array;
}

// Maximum safe displacement ratio for cubic Hermite smoothstep falloff (bijective < 0.667r)
const MAX_WARP_DISPLACEMENT_RATIO = 0.45;
const WARP_MIN_FACE_HEIGHT = 0.14;
const WARP_FULL_FACE_HEIGHT = 0.2;
const SMOOTH_MIN_FACE_HEIGHT = 0.07;
const SMOOTH_FULL_FACE_HEIGHT = 0.12;

const EMPTY_POINT: NormalizedPoint = { x: 0.5, y: 0.5 };

export const EMPTY_FACE_METRICS: FaceLandmarkMetrics = {
  hasFace: false,
  faceHeightRatio: 0,
  faceWidthRatio: 0.3,
  interOcularDistance: 0.16,
  faceCenter: EMPTY_POINT,
  leftEyeCenter: { x: 0.42, y: 0.42 },
  rightEyeCenter: { x: 0.58, y: 0.42 },
  leftJawAnchor: { x: 0.35, y: 0.62 },
  rightJawAnchor: { x: 0.65, y: 0.62 },
  mouthLeft: { x: 0.44, y: 0.6 },
  mouthRight: { x: 0.56, y: 0.6 },
  crownAnchor: { x: 0.5, y: 0.22 },
  underEyeLeft: { x: 0.42, y: 0.46 },
  underEyeRight: { x: 0.58, y: 0.46 },
  nasolabialLeft: { x: 0.42, y: 0.54 },
  nasolabialRight: { x: 0.58, y: 0.54 },
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function smoothRamp(value: number, edge0: number, edge1: number): number {
  const t = clamp((value - edge0) / Math.max(edge1 - edge0, 1e-6), 0, 1);
  return t * t * (3 - 2 * t);
}

function pickPoint(
  landmarks: ReadonlyArray<NormalizedPoint>,
  index: number,
  fallback: NormalizedPoint
): NormalizedPoint {
  const p = landmarks[index];
  if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return fallback;
  return { x: clamp(p.x, 0, 1), y: clamp(p.y, 0, 1) };
}

function midpoint(a: NormalizedPoint, b: NormalizedPoint): NormalizedPoint {
  return { x: (a.x + b.x) * 0.5, y: (a.y + b.y) * 0.5 };
}

export function computeFaceMetricsFromLandmarks(
  landmarks: ReadonlyArray<NormalizedPoint>,
  aspect = 1
): FaceLandmarkMetrics {
  if (landmarks.length < 468) {
    return EMPTY_FACE_METRICS;
  }
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;

  const forehead = pickPoint(landmarks, 10, { x: 0.5, y: 0.25 });
  const chin = pickPoint(landmarks, 152, { x: 0.5, y: 0.75 });
  const cheekLeft = pickPoint(landmarks, 234, { x: 0.3, y: 0.5 });
  const cheekRight = pickPoint(landmarks, 454, { x: 0.7, y: 0.5 });
  const leftJaw = pickPoint(landmarks, 172, { x: 0.35, y: 0.65 });
  const rightJaw = pickPoint(landmarks, 397, { x: 0.65, y: 0.65 });

  const leftEyeCenter = midpoint(
    pickPoint(landmarks, 33, { x: 0.4, y: 0.44 }),
    pickPoint(landmarks, 133, { x: 0.46, y: 0.44 })
  );
  const rightEyeCenter = midpoint(
    pickPoint(landmarks, 362, { x: 0.54, y: 0.44 }),
    pickPoint(landmarks, 263, { x: 0.6, y: 0.44 })
  );

  const mouthLeft = pickPoint(landmarks, 61, { x: 0.44, y: 0.62 });
  const mouthRight = pickPoint(landmarks, 291, { x: 0.56, y: 0.62 });

  const faceHeightRatio = clamp(
    Math.hypot(chin.x - forehead.x, chin.y - forehead.y),
    0,
    1.5
  );
  const faceWidthRatio = clamp(
    Math.hypot(cheekRight.x - cheekLeft.x, cheekRight.y - cheekLeft.y),
    0.05,
    1.5
  );
  const interOcularDistance = clamp(
    Math.hypot(
      (rightEyeCenter.x - leftEyeCenter.x) * safeAspect,
      rightEyeCenter.y - leftEyeCenter.y
    ),
    0.02,
    1.2
  );
  const faceCenter = midpoint(forehead, chin);

  const underEyeLeft = pickPoint(landmarks, 145, {
    x: leftEyeCenter.x,
    y: clamp(leftEyeCenter.y + faceHeightRatio * 0.06, 0, 1),
  });
  const underEyeRight = pickPoint(landmarks, 374, {
    x: rightEyeCenter.x,
    y: clamp(rightEyeCenter.y + faceHeightRatio * 0.06, 0, 1),
  });
  const nasolabialLeft = pickPoint(landmarks, 205, {
    x: mouthLeft.x - faceWidthRatio * 0.06,
    y: (leftEyeCenter.y + mouthLeft.y) * 0.55,
  });
  const nasolabialRight = pickPoint(landmarks, 425, {
    x: mouthRight.x + faceWidthRatio * 0.06,
    y: (rightEyeCenter.y + mouthRight.y) * 0.55,
  });

  const crownAnchor: NormalizedPoint = {
    x: forehead.x,
    y: clamp(forehead.y - faceHeightRatio * 0.22, 0.02, 0.98),
  };

  return {
    hasFace: true,
    faceHeightRatio,
    faceWidthRatio,
    interOcularDistance,
    faceCenter,
    leftEyeCenter,
    rightEyeCenter,
    leftJawAnchor: leftJaw,
    rightJawAnchor: rightJaw,
    mouthLeft,
    mouthRight,
    crownAnchor,
    underEyeLeft: {
      x: underEyeLeft.x,
      y: clamp(underEyeLeft.y + faceHeightRatio * 0.04, 0, 1),
    },
    underEyeRight: {
      x: underEyeRight.x,
      y: clamp(underEyeRight.y + faceHeightRatio * 0.04, 0, 1),
    },
    nasolabialLeft,
    nasolabialRight,
  };
}

function clampWarpHandle(
  cx: number,
  cy: number,
  radius: number,
  dx: number,
  dy: number
): RadialWarpHandle {
  const safeRadius = Math.max(radius, 0.01);
  const maxMag = safeRadius * MAX_WARP_DISPLACEMENT_RATIO;
  const mag = Math.hypot(dx, dy);
  if (mag > maxMag && mag > 0) {
    const scale = maxMag / mag;
    return { cx, cy, radius: safeRadius, dx: dx * scale, dy: dy * scale };
  }
  return { cx, cy, radius: safeRadius, dx, dy };
}

export interface RecipeToUniformsOptions {
  disableYcbcrFallback?: boolean;
}

export function recipeToWebGLUniforms(
  recipe: BakedBeautyRecipe,
  photoId: string,
  metrics: FaceLandmarkMetrics,
  aspect: number,
  options: RecipeToUniformsOptions = {}
): BeautyWebGLUniforms {
  const eff = applyMasterIntensity(recipe);
  const safeAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;

  // Minimum face-size gates: avoid warping tiny background faces or over-smoothing
  const warpGate = metrics.hasFace
    ? smoothRamp(
        metrics.faceHeightRatio,
        WARP_MIN_FACE_HEIGHT,
        WARP_FULL_FACE_HEIGHT
      )
    : 0;
  const smoothGate = metrics.hasFace
    ? smoothRamp(
        metrics.faceHeightRatio,
        SMOOTH_MIN_FACE_HEIGHT,
        SMOOTH_FULL_FACE_HEIGHT
      )
    : options.disableYcbcrFallback
      ? 0
      : 1;
  const showCropHint =
    metrics.hasFace && metrics.faceHeightRatio < WARP_MIN_FACE_HEIGHT;

  const fw = metrics.faceWidthRatio;
  const jawAmount = (eff.sculpt.jawlineSlim / 50) * fw * 0.055 * warpGate;
  const jawRadius = fw * 0.32;
  const jawCenterDx = metrics.faceCenter.x - metrics.leftJawAnchor.x;
  const jawSignLeft = jawCenterDx >= 0 ? 1 : -1;

  const smileAmount = (eff.sculpt.smileLift / 50) * fw * 0.032 * warpGate;
  const smileRadius = fw * 0.16;

  const crownAmount = (eff.sculpt.highCrown / 50) * fw * 0.065 * warpGate;
  const crownRadius = fw * 0.48;

  const warpHandles: RadialWarpHandle[] = [
    clampWarpHandle(
      metrics.leftJawAnchor.x,
      metrics.leftJawAnchor.y,
      jawRadius,
      jawAmount * jawSignLeft,
      0
    ),
    clampWarpHandle(
      metrics.rightJawAnchor.x,
      metrics.rightJawAnchor.y,
      jawRadius,
      -jawAmount * jawSignLeft,
      0
    ),
    clampWarpHandle(
      metrics.mouthLeft.x,
      metrics.mouthLeft.y,
      smileRadius,
      0,
      -smileAmount
    ),
    clampWarpHandle(
      metrics.mouthRight.x,
      metrics.mouthRight.y,
      smileRadius,
      0,
      -smileAmount
    ),
    clampWarpHandle(
      metrics.crownAnchor.x,
      metrics.crownAnchor.y,
      crownRadius,
      0,
      -crownAmount
    ),
  ];

  const eyeEnlargeStrength = clamp(
    (eff.sculpt.eyeEnlarge / 50) * 0.14 * warpGate,
    -MAX_WARP_DISPLACEMENT_RATIO,
    MAX_WARP_DISPLACEMENT_RATIO
  );

  const spots = getSpotHealsForPhoto(recipe, photoId).slice(
    0,
    MAX_SPOTS_PER_PHOTO
  );
  const spotsBuffer = new Float32Array(MAX_SPOTS_PER_PHOTO * 4);
  for (let i = 0; i < spots.length; i += 1) {
    const s = spots[i];
    const base = i * 4;
    spotsBuffer[base] = s.x;
    spotsBuffer[base + 1] = s.y;
    spotsBuffer[base + 2] = s.radius;
    spotsBuffer[base + 3] = 1;
  }

  return {
    hasLandmarks: metrics.hasFace ? 1 : 0,
    showCropHint,
    warpGate,
    smoothGate,
    smooth: (eff.skin.smooth / 100) * smoothGate,
    textureClarity: (eff.skin.textureClarity / 100) * smoothGate,
    deShine: (eff.skin.deShine / 100) * smoothGate,
    rednessBlemish: (eff.skin.rednessBlemish / 100) * smoothGate,
    darkCircles: (eff.skin.darkCircles / 100) * (metrics.hasFace ? smoothGate : 0),
    nasolabial: (eff.skin.nasolabial / 100) * (metrics.hasFace ? smoothGate : 0),
    warmth: eff.skin.warmth / 50,
    radiance: (eff.skin.radiance / 100) * smoothGate,
    eyeSparkle: (eff.eyesAndTeeth.eyeSparkle / 100) * (metrics.hasFace ? 1 : 0),
    eyeBrighten:
      (eff.eyesAndTeeth.eyeBrighten / 100) * (metrics.hasFace ? 1 : 0),
    teethWhiten:
      (eff.eyesAndTeeth.teethWhiten / 100) * (metrics.hasFace ? 1 : 0),
    faceWidthRatio: fw,
    aspect: safeAspect,
    warpHandles,
    eyeLeftCenter: metrics.leftEyeCenter,
    eyeRightCenter: metrics.rightEyeCenter,
    eyeWarpRadius: clamp(fw * 0.17, 0.03, 0.25),
    eyeEnlargeStrength,
    underEyeLeft: metrics.underEyeLeft,
    underEyeRight: metrics.underEyeRight,
    underEyeRadius: clamp(fw * 0.13, 0.025, 0.18),
    nasolabialLeft: metrics.nasolabialLeft,
    nasolabialRight: metrics.nasolabialRight,
    nasolabialRadius: clamp(fw * 0.11, 0.02, 0.16),
    spotCount: spots.length,
    spotsBuffer,
  };
}
