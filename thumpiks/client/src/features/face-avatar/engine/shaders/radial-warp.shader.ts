/**
 * Background-safe, fold-free radial backward-UV warp using cubic Hermite smoothstep
 * falloff: fall(t) = 1.0 - t^2 * (3.0 - 2.0 * t).
 * All handle displacements are clamped to <= 0.45 * r in CPU uniforms so Jacobian
 * det(J) > 0 everywhere (guaranteed fold-free, zero displacement outside radius r).
 * Evaluates in MediaPipe top-left UV space (y = 0 at top) so landmarks align 1:1.
 */
export const RADIAL_WARP_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTex;
uniform float uAspect;
uniform float uWarpGate;
uniform vec4 uHandles[5];   // (cx, cy, radius, unused)
uniform vec2 uDeltas[5];    // (dx, dy) in UV space
uniform vec2 uEyeLeft;
uniform vec2 uEyeRight;
uniform float uEyeRadius;
uniform float uEyeEnlarge;

vec2 applyTranslateWarp(vec2 uv, vec2 center, float radius, vec2 delta) {
  if (radius <= 0.0 || (abs(delta.x) < 1e-6 && abs(delta.y) < 1e-6)) {
    return uv;
  }
  vec2 diff = vec2((uv.x - center.x) * uAspect, uv.y - center.y);
  float t = clamp(length(diff) / radius, 0.0, 1.0);
  float fall = 1.0 - t * t * (3.0 - 2.0 * t);
  return uv - delta * fall;
}

vec2 applyEyeScaleWarp(vec2 uv, vec2 center, float radius, float strength) {
  if (radius <= 0.0 || abs(strength) < 1e-5) {
    return uv;
  }
  vec2 diff = vec2((uv.x - center.x) * uAspect, uv.y - center.y);
  float t = clamp(length(diff) / radius, 0.0, 1.0);
  float fall = 1.0 - t * t * (3.0 - 2.0 * t);
  float factor = 1.0 - strength * fall;
  vec2 scaled = diff * factor;
  return vec2(center.x + scaled.x / uAspect, center.y + scaled.y);
}

void main() {
  vec2 uv = vUv;
  if (uWarpGate > 0.001) {
    for (int i = 0; i < 5; i++) {
      uv = applyTranslateWarp(uv, uHandles[i].xy, uHandles[i].z, uDeltas[i]);
    }
    uv = applyEyeScaleWarp(uv, uEyeLeft, uEyeRadius, uEyeEnlarge);
    uv = applyEyeScaleWarp(uv, uEyeRight, uEyeRadius, uEyeEnlarge);
  }
  uv = clamp(uv, vec2(0.0), vec2(1.0));
  fragColor = texture(uTex, uv);
}
`;
