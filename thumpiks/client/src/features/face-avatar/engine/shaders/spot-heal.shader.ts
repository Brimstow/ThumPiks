/**
 * Non-destructive Tap-to-Heal spot removal (up to 20 spots).
 * Uses a 12-tap dual-ring donor annulus (1.45r & 1.75r) with luma/redness
 * outlier rejection so surrounding clean skin tone replaces blemishes decisively
 * while blending natural skin grain.
 */
export const SPOT_HEAL_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTex;
uniform int uSpotCount;
uniform float uAspect;
uniform vec4 uSpots[20]; // (cx, cy, radius, active)

const vec3 LUMA = vec3(0.299, 0.587, 0.114);

void main() {
  vec4 srcSample = texture(uTex, vUv);
  vec3 col = srcSample.rgb;
  if (uSpotCount <= 0) {
    fragColor = srcSample;
    return;
  }

  for (int i = 0; i < 20; i++) {
    if (i >= uSpotCount) break;
    vec4 spot = uSpots[i];
    if (spot.w < 0.5 || spot.z <= 0.001) continue;

    vec2 delta = vec2((vUv.x - spot.x) * uAspect, vUv.y - spot.y);
    float dist = length(delta);
    if (dist >= spot.z) continue;

    // 12-tap dual-ring donor annulus around the spot
    vec3 samples[12];
    float lumas[12];
    float avgL = 0.0;

    for (int k = 0; k < 12; k++) {
      float ringR = k < 6 ? spot.z * 1.45 : spot.z * 1.75;
      float phase = k < 6 ? 0.0 : 0.5235987756; // 30 deg offset on outer ring
      float ang = float(k % 6) * 1.0471975512 + phase;
      vec2 offset = vec2(cos(ang) * ringR / uAspect, sin(ang) * ringR);
      vec3 s = texture(uTex, clamp(spot.xy + offset, vec2(0.0), vec2(1.0))).rgb;
      samples[k] = s;
      lumas[k] = dot(s, LUMA);
      avgL += lumas[k];
    }
    avgL /= 12.0;

    // Downweight dark/red blemish outliers so healed patch matches clean skin
    vec3 ringSum = vec3(0.0);
    float ringWeight = 0.0;
    float centerRed = max(0.0, col.r - max(col.g, col.b));
    for (int k = 0; k < 12; k++) {
      float diffL = abs(lumas[k] - avgL);
      float sampleRed = max(0.0, samples[k].r - max(samples[k].g, samples[k].b));
      float redPenalty = max(0.0, sampleRed - centerRed * 0.6);
      float w = exp(-(diffL * diffL) / 0.006) * exp(-(redPenalty * redPenalty) / 0.015);
      ringSum += samples[k] * w;
      ringWeight += w;
    }

    vec3 donorMean = ringSum / max(ringWeight, 0.0001);
    // Transplant subtle high-frequency grain from an offset clean sample
    vec2 grainUv = clamp(vUv + vec2(spot.z * 1.55 / uAspect, 0.0), vec2(0.0), vec2(1.0));
    vec3 grainSample = texture(uTex, grainUv).rgb;
    float grainDetail = dot(grainSample - donorMean, LUMA) * 0.25;
    vec3 patchCol = clamp(donorMean + vec3(grainDetail), 0.0, 1.0);

    // Plateau feather so core blemish is cleanly replaced on the first click
    float feather = smoothstep(1.0, 0.25, dist / spot.z);
    col = mix(col, patchCol, feather * 0.98);
  }

  fragColor = vec4(clamp(col, 0.0, 1.0), srcSample.a);
}
`;
