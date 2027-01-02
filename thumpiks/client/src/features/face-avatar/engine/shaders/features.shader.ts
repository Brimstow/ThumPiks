/**
 * Regional facial polish: under-eye & nasolabial darkness-weighted lift,
 * eye brighten & catchlight sparkle, and gum-safe teeth whitening.
 */
export const FEATURES_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTex;
uniform sampler2D uMask;
uniform float uAspect;
uniform float uHasLandmarks;
uniform float uDarkCircles;
uniform float uNasolabial;
uniform float uEyeSparkle;
uniform float uEyeBrighten;
uniform float uTeethWhiten;
uniform vec2 uUnderEyeLeft;
uniform vec2 uUnderEyeRight;
uniform float uUnderEyeRadius;
uniform vec2 uNasolabialLeft;
uniform vec2 uNasolabialRight;
uniform float uNasolabialRadius;

const vec3 LUMA = vec3(0.299, 0.587, 0.114);

float softBlob(vec2 uv, vec2 center, float radius) {
  vec2 d = vec2((uv.x - center.x) * uAspect, uv.y - center.y);
  float t = clamp(length(d) / max(radius, 0.001), 0.0, 1.0);
  return 1.0 - t * t * (3.0 - 2.0 * t);
}

void main() {
  vec4 texSample = texture(uTex, vUv);
  vec3 col = texSample.rgb;
  vec4 mask = texture(uMask, vUv);

  if (uHasLandmarks > 0.5) {
    float luma = dot(col, LUMA);

    // Darkness-weighted under-eye lift (preserves lower-eyelid form)
    if (uDarkCircles > 0.001) {
      float underMask = max(
        softBlob(vUv, uUnderEyeLeft, uUnderEyeRadius),
        softBlob(vUv, uUnderEyeRight, uUnderEyeRadius)
      );
      float darkWeight = (1.0 - smoothstep(0.25, 0.78, luma));
      float lift = uDarkCircles * underMask * darkWeight * 0.22;
      col += vec3(lift * 1.06, lift * 1.01, lift * 0.94);
    }

    // Gentle nasolabial shadow soften
    if (uNasolabial > 0.001) {
      float foldMask = max(
        softBlob(vUv, uNasolabialLeft, uNasolabialRadius),
        softBlob(vUv, uNasolabialRight, uNasolabialRadius)
      );
      float foldWeight = (1.0 - smoothstep(0.22, 0.72, luma));
      float lift = uNasolabial * foldMask * foldWeight * 0.18;
      col += vec3(lift);
    }

    // Eye brighten & catchlight sparkle (sclera de-redden + bright highlight pop)
    float eyeMask = clamp(mask.b, 0.0, 1.0);
    if (eyeMask > 0.01 && (uEyeBrighten > 0.001 || uEyeSparkle > 0.001)) {
      float brightMask = eyeMask * smoothstep(0.22, 0.62, luma);
      float redDeTint = max(0.0, col.r - col.g) * 0.55 * uEyeBrighten * brightMask;
      col.r -= redDeTint;
      col += (uEyeBrighten * 0.18 * brightMask) * col * (1.0 - col);

      float specMask = eyeMask * smoothstep(0.45, 0.88, luma);
      col += (uEyeSparkle * 0.28 * specMask) * (1.0 - col);
    }

    // Teeth whitening (no gray/blue cast: clamp B <= min(R, G) + exclude dark cavity & gums)
    float mouthMask = clamp(mask.a, 0.0, 1.0);
    if (mouthMask > 0.01 && uTeethWhiten > 0.001) {
      float maxC = max(col.r, max(col.g, col.b));
      float minC = min(col.r, min(col.g, col.b));
      float sat = (maxC - minC) / max(maxC, 0.001);
      float toothGate =
        mouthMask *
        smoothstep(0.30, 0.55, luma) *
        (1.0 - smoothstep(0.35, 0.62, sat)) *
        smoothstep(-0.04, 0.05, min(col.r, col.g) - col.b);

      float targetB = min(col.r, col.g);
      col.b = mix(col.b, max(col.b, targetB), uTeethWhiten * toothGate * 0.85);
      col += (uTeethWhiten * 0.16 * toothGate) * col * (1.0 - col);
    }
  }

  fragColor = vec4(clamp(col, 0.0, 1.0), texSample.a);
}
`;
