export const FULLSCREEN_VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec2 aPos;
layout(location = 1) in vec2 aUv;

uniform float uFlipY;
out vec2 vUv;

void main() {
  gl_Position = vec4(aPos, 0.0, 1.0);
  vUv = vec2(aUv.x, mix(aUv.y, 1.0 - aUv.y, uFlipY));
}
`;

export const MASK_BLUR_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTex;
uniform vec2 uDir;

void main() {
  vec4 sum = vec4(0.0);
  sum += texture(uTex, vUv - 4.0 * uDir) * 0.016216;
  sum += texture(uTex, vUv - 3.0 * uDir) * 0.054054;
  sum += texture(uTex, vUv - 2.0 * uDir) * 0.121622;
  sum += texture(uTex, vUv - 1.0 * uDir) * 0.194595;
  sum += texture(uTex, vUv)              * 0.227027;
  sum += texture(uTex, vUv + 1.0 * uDir) * 0.194595;
  sum += texture(uTex, vUv + 2.0 * uDir) * 0.121622;
  sum += texture(uTex, vUv + 3.0 * uDir) * 0.054054;
  sum += texture(uTex, vUv + 4.0 * uDir) * 0.016216;
  fragColor = sum;
}
`;

export const COPY_FRAGMENT_SHADER = `#version 300 es
precision highp float;
precision highp sampler2D;

in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uTex;

void main() {
  vec3 col = texture(uTex, vUv).rgb;
  fragColor = vec4(col, 1.0);
}
`;
