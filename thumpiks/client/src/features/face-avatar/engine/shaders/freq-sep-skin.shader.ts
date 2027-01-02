/**
 * Pore-preserving edge-aware separable Frequency Separation beauty shader.
 * Stays sRGB-encoded end-to-end on RGBA8 FBOs to eliminate shadow banding.
 */
export const SKIN_BLUR_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTex;
uniform vec2 uDir;
uniform float uSigmaLuma;

const vec3 LUMA = vec3(0.299, 0.587, 0.114);

void main() {
  vec3 centerCol = texture(uTex, vUv).rgb;
  float centerL = dot(centerCol, LUMA);
  float invTwoRange = 1.0 / max(2.0 * uSigmaLuma * uSigmaLuma, 0.0001);

  vec3 accum = centerCol * 0.227027;
  float wSum = 0.227027;

  float weights[4] = float[4](0.194595, 0.121622, 0.054054, 0.016216);
  for (int i = 1; i <= 4; i++) {
    float fi = float(i);
    vec3 sPos = texture(uTex, clamp(vUv + fi * uDir, vec2(0.0), vec2(1.0))).rgb;
    vec3 sNeg = texture(uTex, clamp(vUv - fi * uDir, vec2(0.0), vec2(1.0))).rgb;

    float dPos = dot(sPos, LUMA) - centerL;
    float dNeg = dot(sNeg, LUMA) - centerL;
    float wPos = weights[i - 1] * exp(-(dPos * dPos) * invTwoRange);
    float wNeg = weights[i - 1] * exp(-(dNeg * dNeg) * invTwoRange);

    accum += sPos * wPos + sNeg * wNeg;
    wSum += wPos + wNeg;
  }

  fragColor = vec4(accum / max(wSum, 0.0001), 1.0);
}
`;

export const SKIN_COMPOSITE_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uSrc;
uniform sampler2D uBlur;
uniform sampler2D uMask;
uniform float uHasLandmarks;
uniform float uAllowYcbcrFallback;
uniform float uSmooth;
uniform float uTextureClarity;
uniform float uDeShine;
uniform float uRednessBlemish;
uniform float uWarmth;
uniform float uRadiance;

const vec3 LUMA = vec3(0.299, 0.587, 0.114);

float computeYCbCrSkinMask(vec3 rgb) {
  float cb = 0.5 - 0.168736 * rgb.r - 0.331264 * rgb.g + 0.5 * rgb.b;
  float cr = 0.5 + 0.5 * rgb.r - 0.418688 * rgb.g - 0.081312 * rgb.b;
  float dx = (cb - 0.425) / 0.085;
  float dy = (cr - 0.605) / 0.09;
  float distSq = dx * dx + dy * dy;
  float chromaMask = 1.0 - smoothstep(0.55, 1.35, distSq);

  float maxC = max(rgb.r, max(rgb.g, rgb.b));
  float minC = min(rgb.r, min(rgb.g, rgb.b));
  float sat = (maxC - minC) / max(maxC, 0.001);
  float satBand = smoothstep(0.03, 0.10, sat) * (1.0 - smoothstep(0.52, 0.78, sat));
  return chromaMask * satBand;
}

void main() {
  vec4 srcSample = texture(uSrc, vUv);
  vec3 src = srcSample.rgb;
  vec3 low = texture(uBlur, vUv).rgb;
  vec4 mask = texture(uMask, vUv);

  float skinMask =
    uHasLandmarks > 0.5
      ? mask.r
      : (uAllowYcbcrFallback > 0.5 ? computeYCbCrSkinMask(src) : 0.0);
  skinMask = clamp(skinMask, 0.0, 1.0);

  // Frequency separation keeping strong structural edges sharp
  vec3 detail = src - low;
  float detailLuma = dot(detail, LUMA);
  float edge = smoothstep(0.028, 0.11, abs(detailLuma));
  float smoothMix = uSmooth * skinMask * (1.0 - edge);

  // Flatten low-frequency redness/blotches while preserving pore texture
  vec3 lowChroma = low - vec3(dot(low, LUMA));
  float redExcess = max(0.0, src.r - max(src.g, src.b) - 0.08);
  vec3 calmerBase = mix(src, low, smoothMix);
  float blemishMask = uRednessBlemish * skinMask * clamp(redExcess * 4.5, 0.0, 1.0);
  calmerBase = mix(calmerBase, low - lowChroma * 0.22, blemishMask * 0.75);

  // Re-add controlled high-frequency luma pore clarity so skin never turns plastic
  float clarityGain = (uTextureClarity * 0.75 - uSmooth * 0.28) * skinMask * (1.0 - edge * 0.5);
  vec3 col = calmerBase + vec3(detailLuma * clarityGain);

  // Specular de-shine (attenuate bright localized excess luminance only)
  float specExcess = max(0.0, dot(src, LUMA) - dot(low, LUMA) - 0.045);
  float shineMask = uDeShine * skinMask * clamp(specExcess * 6.5, 0.0, 1.0);
  col = mix(col, low * 0.985, shineMask * 0.8);

  // Warmth (-1..+1) and subtle studio radiance lift
  float w = uWarmth * 0.055 * skinMask;
  col.r += w;
  col.b -= w * 0.85;
  col += (uRadiance * 0.14 * skinMask) * col * (1.0 - col);

  fragColor = vec4(clamp(col, 0.0, 1.0), srcSample.a);
}
`;
