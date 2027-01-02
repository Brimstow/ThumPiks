import { createDefaultBakedRecipe } from '../../pure/recipe';
import {
  EMPTY_FACE_METRICS,
  recipeToWebGLUniforms,
} from '../../pure/uniforms';
import { BeautyWebGLEngine } from '../beauty-webgl-engine';
import { dataUrlToBlob, resolveWorkingMaxDim } from '../image-loader';
import {
  buildLandmarkMaskData,
  buildMultiFaceLandmarkMaskData,
  LANDMARK_MASK_SIZE,
  resolveLandmarkMaskDimensions,
} from '../landmark-mask';
import { COPY_FRAGMENT_SHADER, FULLSCREEN_VERTEX_SHADER } from '../shaders/common.shader';
import { FEATURES_FRAGMENT_SHADER } from '../shaders/features.shader';
import {
  SKIN_BLUR_FRAGMENT_SHADER,
  SKIN_COMPOSITE_FRAGMENT_SHADER,
} from '../shaders/freq-sep-skin.shader';
import { RADIAL_WARP_FRAGMENT_SHADER } from '../shaders/radial-warp.shader';
import { SPOT_HEAL_FRAGMENT_SHADER } from '../shaders/spot-heal.shader';

describe('Beauty WebGL Engine & Shaders', () => {
  it('declares GLSL ES 3.00 highp precision on all beauty shaders and avoids UNPACK_FLIP_Y_WEBGL', () => {
    const shaders = [
      COPY_FRAGMENT_SHADER,
      RADIAL_WARP_FRAGMENT_SHADER,
      SKIN_BLUR_FRAGMENT_SHADER,
      SKIN_COMPOSITE_FRAGMENT_SHADER,
      SPOT_HEAL_FRAGMENT_SHADER,
      FEATURES_FRAGMENT_SHADER,
    ];
    for (const src of shaders) {
      expect(src).toContain('#version 300 es');
      expect(src).toContain('precision highp float;');
      expect(src).toContain('precision highp sampler2D;');
    }
    expect(FULLSCREEN_VERTEX_SHADER).toContain('uniform float uFlipY;');
    expect(RADIAL_WARP_FRAGMENT_SHADER).toContain('1.0 - t * t * (3.0 - 2.0 * t)');
    expect(FEATURES_FRAGMENT_SHADER).toContain('min(col.r, col.g)');
  });

  it('returns empty zeroed mask buffer when fewer than 468 landmarks are provided', () => {
    const data = buildLandmarkMaskData([]);
    expect(data.length).toBe(LANDMARK_MASK_SIZE * LANDMARK_MASK_SIZE * 4);
    expect(data[0]).toBe(0);
  });

  it('clamps requested working max dim to 2048px', () => {
    expect(resolveWorkingMaxDim(4096)).toBe(2048);
    expect(resolveWorkingMaxDim(1024)).toBe(1024);
  });

  it('falls back cleanly to fallback mode when WebGL2 is unavailable and refuses to export unedited raw blob', async () => {
    const canvas = document.createElement('canvas');
    const onFallback = jest.fn();
    const engine = new BeautyWebGLEngine(canvas, {
      onContextFallback: onFallback,
    });
    expect(engine.isUsingFallback()).toBe(true);
    expect(onFallback).toHaveBeenCalledTimes(1);
    engine.scheduleRender(createDefaultBakedRecipe(), 'p1');
    await expect(
      engine.exportBakeBlob(createDefaultBakedRecipe(), 'p1')
    ).rejects.toThrow(/WebGL2 is unavailable/i);
    engine.dispose();
  });

  it('disposes cleanly and calls WEBGL_lose_context when WebGL2 context is present', () => {
    const loseContext = jest.fn();
    const mockGl = {
      VERTEX_SHADER: 1,
      FRAGMENT_SHADER: 2,
      COMPILE_STATUS: 3,
      LINK_STATUS: 4,
      ARRAY_BUFFER: 5,
      STATIC_DRAW: 6,
      FLOAT: 7,
      TEXTURE_2D: 8,
      RGBA8: 9,
      RGBA: 10,
      UNSIGNED_BYTE: 11,
      LINEAR: 12,
      CLAMP_TO_EDGE: 13,
      TEXTURE_MIN_FILTER: 14,
      TEXTURE_MAG_FILTER: 15,
      TEXTURE_WRAP_S: 16,
      TEXTURE_WRAP_T: 17,
      FRAMEBUFFER: 18,
      COLOR_ATTACHMENT0: 19,
      createShader: jest.fn(() => ({})),
      shaderSource: jest.fn(),
      compileShader: jest.fn(),
      getShaderParameter: jest.fn(() => true),
      getShaderInfoLog: jest.fn(() => ''),
      deleteShader: jest.fn(),
      createProgram: jest.fn(() => ({})),
      attachShader: jest.fn(),
      linkProgram: jest.fn(),
      getProgramParameter: jest.fn(() => true),
      getProgramInfoLog: jest.fn(() => ''),
      deleteProgram: jest.fn(),
      createVertexArray: jest.fn(() => ({})),
      bindVertexArray: jest.fn(),
      deleteVertexArray: jest.fn(),
      createBuffer: jest.fn(() => ({})),
      bindBuffer: jest.fn(),
      bufferData: jest.fn(),
      deleteBuffer: jest.fn(),
      enableVertexAttribArray: jest.fn(),
      vertexAttribPointer: jest.fn(),
      getExtension: jest.fn(() => ({ loseContext })),
      deleteFramebuffer: jest.fn(),
      deleteTexture: jest.fn(),
    } as unknown as WebGL2RenderingContext;

    const canvas = document.createElement('canvas');
    jest
      .spyOn(canvas, 'getContext')
      .mockReturnValue(mockGl as unknown as RenderingContext);

    const engine = new BeautyWebGLEngine(canvas);
    expect(engine.isUsingFallback()).toBe(false);
    engine.dispose();
    expect(loseContext).toHaveBeenCalledTimes(1);
  });

  it('uses aspect-matched 512x288 mask for 16:9, disables YCbCr fallback when flagged, and guards sRGB color space', () => {
    expect(resolveLandmarkMaskDimensions(16 / 9)).toEqual({
      width: 512,
      height: 288,
    });
    expect(resolveLandmarkMaskDimensions(1)).toEqual({
      width: LANDMARK_MASK_SIZE,
      height: LANDMARK_MASK_SIZE,
    });
    expect(buildMultiFaceLandmarkMaskData([], 512, 288).length).toBe(
      512 * 288 * 4
    );

    expect(SKIN_COMPOSITE_FRAGMENT_SHADER).toContain('uAllowYcbcrFallback');

    const uniformsNoFallback = recipeToWebGLUniforms(
      createDefaultBakedRecipe(),
      'postgen',
      EMPTY_FACE_METRICS,
      16 / 9,
      { disableYcbcrFallback: true }
    );
    expect(uniformsNoFallback.smoothGate).toBe(0);
    expect(uniformsNoFallback.smooth).toBe(0);

    const mockGl = {
      VERTEX_SHADER: 1,
      FRAGMENT_SHADER: 2,
      COMPILE_STATUS: 3,
      LINK_STATUS: 4,
      ARRAY_BUFFER: 5,
      STATIC_DRAW: 6,
      FLOAT: 7,
      unpackColorSpace: 'display-p3',
      drawingBufferColorSpace: 'display-p3',
      createShader: jest.fn(() => ({})),
      shaderSource: jest.fn(),
      compileShader: jest.fn(),
      getShaderParameter: jest.fn(() => true),
      getShaderInfoLog: jest.fn(() => ''),
      deleteShader: jest.fn(),
      createProgram: jest.fn(() => ({})),
      attachShader: jest.fn(),
      linkProgram: jest.fn(),
      getProgramParameter: jest.fn(() => true),
      getProgramInfoLog: jest.fn(() => ''),
      deleteProgram: jest.fn(),
      createVertexArray: jest.fn(() => ({})),
      bindVertexArray: jest.fn(),
      deleteVertexArray: jest.fn(),
      createBuffer: jest.fn(() => ({})),
      bindBuffer: jest.fn(),
      bufferData: jest.fn(),
      deleteBuffer: jest.fn(),
      enableVertexAttribArray: jest.fn(),
      vertexAttribPointer: jest.fn(),
      getExtension: jest.fn(() => ({ loseContext: jest.fn() })),
      deleteFramebuffer: jest.fn(),
      deleteTexture: jest.fn(),
    } as unknown as WebGL2RenderingContext & {
      unpackColorSpace: string;
      drawingBufferColorSpace: string;
    };

    const canvas = document.createElement('canvas');
    jest
      .spyOn(canvas, 'getContext')
      .mockReturnValue(mockGl as unknown as RenderingContext);

    const engine = new BeautyWebGLEngine(canvas, {
      disableYcbcrFallback: true,
      preserveAlpha: true,
    });
    expect(mockGl.unpackColorSpace).toBe('srgb');
    expect(mockGl.drawingBufferColorSpace).toBe('srgb');
    engine.dispose();
  });

  it('decodes data:image URIs in pure JS without fetch and rejects non-image data URIs', () => {
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const blob = dataUrlToBlob(`data:image/png;base64,${pngBase64}`);
    expect(blob.type).toBe('image/png');
    expect(blob.size).toBeGreaterThan(0);

    expect(() => dataUrlToBlob('data:text/html,<script>alert(1)</script>')).toThrow(
      /image MIME type/i
    );
  });

  it('runs sequential per-face ping-pong passes in All Faces mode without throwing', () => {
    const makeMockGl = () =>
      ({
        VERTEX_SHADER: 1,
        FRAGMENT_SHADER: 2,
        COMPILE_STATUS: 3,
        LINK_STATUS: 4,
        ARRAY_BUFFER: 5,
        STATIC_DRAW: 6,
        FLOAT: 7,
        TEXTURE_2D: 8,
        TEXTURE0: 9,
        TEXTURE1: 10,
        TEXTURE2: 11,
        RGBA8: 12,
        RGBA: 13,
        UNSIGNED_BYTE: 14,
        LINEAR: 15,
        CLAMP_TO_EDGE: 16,
        TEXTURE_MIN_FILTER: 17,
        TEXTURE_MAG_FILTER: 18,
        TEXTURE_WRAP_S: 19,
        TEXTURE_WRAP_T: 20,
        FRAMEBUFFER: 21,
        COLOR_ATTACHMENT0: 22,
        TRIANGLE_STRIP: 23,
        MAX_TEXTURE_SIZE: 24,
        createShader: jest.fn(() => ({})),
        shaderSource: jest.fn(),
        compileShader: jest.fn(),
        getShaderParameter: jest.fn(() => true),
        getShaderInfoLog: jest.fn(() => ''),
        deleteShader: jest.fn(),
        createProgram: jest.fn(() => ({})),
        attachShader: jest.fn(),
        linkProgram: jest.fn(),
        getProgramParameter: jest.fn(() => true),
        getProgramInfoLog: jest.fn(() => ''),
        deleteProgram: jest.fn(),
        createVertexArray: jest.fn(() => ({})),
        bindVertexArray: jest.fn(),
        deleteVertexArray: jest.fn(),
        createBuffer: jest.fn(() => ({})),
        bindBuffer: jest.fn(),
        bufferData: jest.fn(),
        deleteBuffer: jest.fn(),
        enableVertexAttribArray: jest.fn(),
        vertexAttribPointer: jest.fn(),
        createTexture: jest.fn(() => ({})),
        bindTexture: jest.fn(),
        texParameteri: jest.fn(),
        texImage2D: jest.fn(),
        texSubImage2D: jest.fn(),
        deleteTexture: jest.fn(),
        createFramebuffer: jest.fn(() => ({})),
        bindFramebuffer: jest.fn(),
        framebufferTexture2D: jest.fn(),
        deleteFramebuffer: jest.fn(),
        viewport: jest.fn(),
        useProgram: jest.fn(),
        getUniformLocation: jest.fn(() => ({})),
        uniform1f: jest.fn(),
        uniform1i: jest.fn(),
        uniform2f: jest.fn(),
        uniform2fv: jest.fn(),
        uniform4fv: jest.fn(),
        activeTexture: jest.fn(),
        drawArrays: jest.fn(),
        getParameter: jest.fn(() => 4096),
        getExtension: jest.fn(() => ({ loseContext: jest.fn() })),
      }) as unknown as WebGL2RenderingContext;

    const canvas = document.createElement('canvas');
    jest
      .spyOn(canvas, 'getContext')
      .mockReturnValue(makeMockGl() as unknown as RenderingContext);

    const engine = new BeautyWebGLEngine(canvas, {
      disableYcbcrFallback: true,
    });
    const fakeBitmap = {
      width: 640,
      height: 360,
      close: jest.fn(),
    } as unknown as ImageBitmap;
    engine.uploadSourceBitmap(fakeBitmap, new Blob(['x'], { type: 'image/jpeg' }));

    const makeFace = (ox: number) =>
      Array.from({ length: 468 }, (_, i) => ({
        x: ox + (i % 10) * 0.01,
        y: 0.3 + Math.floor(i / 10) * 0.005,
      }));
    engine.setMultiFaceLandmarks([makeFace(0.15), makeFace(0.65)], 0);
    expect(() => engine.renderImmediate(createDefaultBakedRecipe(), 'postgen')).not.toThrow();
    engine.dispose();
  });
});
