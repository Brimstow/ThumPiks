import type { BakedBeautyRecipe } from '../types';
import {
  computeFaceMetricsFromLandmarks,
  EMPTY_FACE_METRICS,
  recipeToWebGLUniforms,
  type BeautyWebGLUniforms,
  type FaceLandmarkMetrics,
  type NormalizedPoint,
} from '../pure/uniforms';
import {
  buildMultiFaceLandmarkMaskData,
  LANDMARK_MASK_SIZE,
  resolveLandmarkMaskDimensions,
} from './landmark-mask';
import { fitDimensions, resolveWorkingMaxDim } from './image-loader';
import {
  COPY_FRAGMENT_SHADER,
  FULLSCREEN_VERTEX_SHADER,
  MASK_BLUR_FRAGMENT_SHADER,
} from './shaders/common.shader';
import { FEATURES_FRAGMENT_SHADER } from './shaders/features.shader';
import {
  SKIN_BLUR_FRAGMENT_SHADER,
  SKIN_COMPOSITE_FRAGMENT_SHADER,
} from './shaders/freq-sep-skin.shader';
import { RADIAL_WARP_FRAGMENT_SHADER } from './shaders/radial-warp.shader';
import { SPOT_HEAL_FRAGMENT_SHADER } from './shaders/spot-heal.shader';

export interface BeautyEngineOptions {
  onContextFallback?: () => void;
  onContextRestored?: () => void;
  onCropHintChange?: (showHint: boolean) => void;
  /** Disable blind full-frame YCbCr skin fallback (mandatory on 16:9 thumbnails). */
  disableYcbcrFallback?: boolean;
  /** Preserve alpha channel for transparent cutout layers in Thumbnail Studio. */
  preserveAlpha?: boolean;
}

export interface ExportBakeOptions {
  mimeType?: 'image/jpeg' | 'image/png';
  quality?: number;
}

interface CompiledProgram {
  program: WebGLProgram;
  uniforms: Map<string, WebGLUniformLocation | null>;
}

interface FramebufferTarget {
  fbo: WebGLFramebuffer;
  texture: WebGLTexture;
  width: number;
  height: number;
}

const MAX_CONTEXT_RESTORE_ATTEMPTS = 3;
const CONTEXT_RESTORE_WINDOW_MS = 90_000;
const SAFARI_RAF_WATCHDOG_MS = 200;
const EXPORT_FALLBACK_DIM = 1024;
const EXPORT_JPEG_QUALITY = 0.92;

const QUAD_VERTICES = new Float32Array([
  // x,   y,   u,   v
  -1, -1, 0, 0,
   1, -1, 1, 0,
  -1,  1, 0, 1,
   1,  1, 1, 1,
]);

function compileShader(
  gl: WebGL2RenderingContext,
  type: number,
  source: string
): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) {
    throw new Error('Failed to create WebGL shader');
  }
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) || 'Unknown shader compile error';
    gl.deleteShader(shader);
    throw new Error(`Shader compile error: ${info}`);
  }
  return shader;
}

function linkProgram(
  gl: WebGL2RenderingContext,
  vertSource: string,
  fragSource: string
): CompiledProgram {
  const vert = compileShader(gl, gl.VERTEX_SHADER, vertSource);
  const frag = compileShader(gl, gl.FRAGMENT_SHADER, fragSource);
  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vert);
    gl.deleteShader(frag);
    throw new Error('Failed to create WebGL program');
  }
  gl.attachShader(program, vert);
  gl.attachShader(program, frag);
  gl.linkProgram(program);
  gl.deleteShader(vert);
  gl.deleteShader(frag);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(program) || 'Unknown program link error';
    gl.deleteProgram(program);
    throw new Error(`Program link error: ${info}`);
  }
  return { program, uniforms: new Map() };
}

function getUniform(
  gl: WebGL2RenderingContext,
  prog: CompiledProgram,
  name: string
): WebGLUniformLocation | null {
  if (!prog.uniforms.has(name)) {
    let loc = gl.getUniformLocation(prog.program, name);
    if (loc === null && name.endsWith('[0]')) {
      loc = gl.getUniformLocation(prog.program, name.slice(0, -3));
    }
    prog.uniforms.set(name, loc);
  }
  return prog.uniforms.get(name) ?? null;
}

function createRgba8Texture(
  gl: WebGL2RenderingContext,
  width: number,
  height: number
): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) {
    throw new Error('Failed to create WebGL texture');
  }
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(
    gl.TEXTURE_2D,
    0,
    gl.RGBA8,
    width,
    height,
    0,
    gl.RGBA,
    gl.UNSIGNED_BYTE,
    null
  );
  return tex;
}

function createFramebuffer(
  gl: WebGL2RenderingContext,
  width: number,
  height: number
): FramebufferTarget {
  const texture = createRgba8Texture(gl, width, height);
  const fbo = gl.createFramebuffer();
  if (!fbo) {
    gl.deleteTexture(texture);
    throw new Error('Failed to create WebGL framebuffer');
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  gl.framebufferTexture2D(
    gl.FRAMEBUFFER,
    gl.COLOR_ATTACHMENT0,
    gl.TEXTURE_2D,
    texture,
    0
  );
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { fbo, texture, width, height };
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: 'image/jpeg' | 'image/png' = 'image/jpeg',
  quality: number = EXPORT_JPEG_QUALITY
): Promise<Blob | null> {
  return new Promise(resolve => {
    try {
      canvas.toBlob(
        blob => resolve(blob),
        mimeType,
        mimeType === 'image/jpeg' ? quality : undefined
      );
    } catch {
      resolve(null);
    }
  });
}

async function downscaleCanvasToBlob(
  source: HTMLCanvasElement,
  maxDim: number,
  mimeType: 'image/jpeg' | 'image/png' = 'image/jpeg',
  quality: number = EXPORT_JPEG_QUALITY
): Promise<Blob | null> {
  const longest = Math.max(source.width, source.height, 1);
  const scale = longest > maxDim ? maxDim / longest : 1;
  const tmp = document.createElement('canvas');
  tmp.width = Math.max(1, Math.round(source.width * scale));
  tmp.height = Math.max(1, Math.round(source.height * scale));
  const ctx = tmp.getContext('2d', { colorSpace: 'srgb' });
  if (!ctx) {
    tmp.width = 0;
    tmp.height = 0;
    return null;
  }
  ctx.drawImage(source, 0, 0, tmp.width, tmp.height);
  try {
    return await canvasToBlob(tmp, mimeType, quality);
  } finally {
    tmp.width = 0;
    tmp.height = 0;
  }
}

/**
 * Imperative mobile-hardened WebGL2 beauty studio engine.
 * - RGBA8 ping-pong FBOs (no float16/32 memory bloat or iOS banding)
 * - Deterministic vertex-shader Y flip (never uses UNPACK_FLIP_Y_WEBGL with ImageBitmap)
 * - Safari file-picker rAF watchdog + visibilitychange/focus repaint
 * - Context-loss recovery capped at 3 retries / 90s with Canvas2D fallback
 */
export class BeautyWebGLEngine {
  private readonly canvas: HTMLCanvasElement;
  private readonly options: BeautyEngineOptions;
  private gl: WebGL2RenderingContext | null = null;
  private fallback2d = false;
  private disposed = false;

  private vao: WebGLVertexArrayObject | null = null;
  private vbo: WebGLBuffer | null = null;
  private programs: {
    copy: CompiledProgram;
    maskBlur: CompiledProgram;
    radialWarp: CompiledProgram;
    spotHeal: CompiledProgram;
    skinBlur: CompiledProgram;
    skinComposite: CompiledProgram;
    features: CompiledProgram;
  } | null = null;

  private srcTexture: WebGLTexture | null = null;
  private maskTexture: WebGLTexture | null = null;
  private maskWidth = LANDMARK_MASK_SIZE;
  private maskHeight = LANDMARK_MASK_SIZE;
  private rawMaskData: Uint8Array | null = null;
  private maskFboA: FramebufferTarget | null = null;
  private maskFboB: FramebufferTarget | null = null;
  private workFboA: FramebufferTarget | null = null;
  private workFboB: FramebufferTarget | null = null;
  private workFboC: FramebufferTarget | null = null;
  private multiFaceFbo: FramebufferTarget | null = null;
  private blurFboA: FramebufferTarget | null = null;
  private blurFboB: FramebufferTarget | null = null;

  private sourceBlob: Blob | null = null;
  private sourceWidth = 0;
  private sourceHeight = 0;
  private sourceAspect = 1;
  private landmarks: NormalizedPoint[] = [];
  private faceSet: NormalizedPoint[][] = [];
  private primaryFaceIndex = 0;
  private metrics: FaceLandmarkMetrics = EMPTY_FACE_METRICS;
  private lastRecipe: BakedBeautyRecipe | null = null;
  private lastPhotoId = '';

  private pendingRafId: number | null = null;
  private pendingWatchdogId: ReturnType<typeof setTimeout> | null = null;
  private renderPending = false;
  private contextLostTimestamps: number[] = [];

  private readonly handleContextLost = (event: Event) => {
    event.preventDefault();
    this.cancelScheduledRender();
  };

  private readonly handleContextRestored = () => {
    if (this.disposed) return;
    const now = Date.now();
    this.contextLostTimestamps = this.contextLostTimestamps.filter(
      ts => now - ts < CONTEXT_RESTORE_WINDOW_MS
    );
    this.contextLostTimestamps.push(now);
    if (this.contextLostTimestamps.length > MAX_CONTEXT_RESTORE_ATTEMPTS) {
      this.enterCanvas2DFallback();
      return;
    }
    void this.rebuildAfterContextRestore();
  };

  private readonly handleVisibilityOrFocus = () => {
    if (this.disposed || document.hidden) return;
    if (this.lastRecipe) {
      this.scheduleRender(this.lastRecipe, this.lastPhotoId);
    }
  };

  constructor(canvas: HTMLCanvasElement, options: BeautyEngineOptions = {}) {
    this.canvas = canvas;
    this.options = options;

    this.canvas.addEventListener('webglcontextlost', this.handleContextLost);
    this.canvas.addEventListener(
      'webglcontextrestored',
      this.handleContextRestored
    );
    document.addEventListener('visibilitychange', this.handleVisibilityOrFocus);
    window.addEventListener('focus', this.handleVisibilityOrFocus);

    this.initGL();
  }

  public isUsingFallback(): boolean {
    return this.fallback2d;
  }

  private initGL(): void {
    const gl = this.canvas.getContext('webgl2', {
      alpha: Boolean(this.options.preserveAlpha),
      premultipliedAlpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });

    if (!gl) {
      this.enterCanvas2DFallback();
      return;
    }

    // Lock sRGB once at context creation to prevent Display-P3/sRGB color drift
    if ('unpackColorSpace' in gl) {
      (
        gl as WebGL2RenderingContext & { unpackColorSpace: string }
      ).unpackColorSpace = 'srgb';
    }
    if ('drawingBufferColorSpace' in gl) {
      (
        gl as WebGL2RenderingContext & { drawingBufferColorSpace: string }
      ).drawingBufferColorSpace = 'srgb';
    }

    try {
      this.gl = gl;
      this.programs = {
        copy: linkProgram(gl, FULLSCREEN_VERTEX_SHADER, COPY_FRAGMENT_SHADER),
        maskBlur: linkProgram(
          gl,
          FULLSCREEN_VERTEX_SHADER,
          MASK_BLUR_FRAGMENT_SHADER
        ),
        radialWarp: linkProgram(
          gl,
          FULLSCREEN_VERTEX_SHADER,
          RADIAL_WARP_FRAGMENT_SHADER
        ),
        spotHeal: linkProgram(
          gl,
          FULLSCREEN_VERTEX_SHADER,
          SPOT_HEAL_FRAGMENT_SHADER
        ),
        skinBlur: linkProgram(
          gl,
          FULLSCREEN_VERTEX_SHADER,
          SKIN_BLUR_FRAGMENT_SHADER
        ),
        skinComposite: linkProgram(
          gl,
          FULLSCREEN_VERTEX_SHADER,
          SKIN_COMPOSITE_FRAGMENT_SHADER
        ),
        features: linkProgram(
          gl,
          FULLSCREEN_VERTEX_SHADER,
          FEATURES_FRAGMENT_SHADER
        ),
      };

      const vao = gl.createVertexArray();
      const vbo = gl.createBuffer();
      if (!vao || !vbo) {
        throw new Error('Failed to create fullscreen quad geometry');
      }
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      gl.bufferData(gl.ARRAY_BUFFER, QUAD_VERTICES, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 16, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 16, 8);
      gl.bindVertexArray(null);

      this.vao = vao;
      this.vbo = vbo;
      this.fallback2d = false;
    } catch {
      this.enterCanvas2DFallback();
    }
  }

  private enterCanvas2DFallback(): void {
    this.fallback2d = true;
    this.gl = null;
    this.programs = null;
    // Note: per WHATWG HTML spec, calling getContext('2d') on a canvas that already
    // acquired a WebGL2 context always returns null. UI renders an original <img> fallback.
    this.options.onContextFallback?.();
  }

  private async decodeBlobCappedForRestore(
    blob: Blob,
    maxDim: number
  ): Promise<ImageBitmap> {
    const decoded = await createImageBitmap(blob, {
      imageOrientation: 'from-image',
    });
    const target = fitDimensions(decoded.width, decoded.height, maxDim);
    if (target.width === decoded.width && target.height === decoded.height) {
      return decoded;
    }
    try {
      const resized = await createImageBitmap(blob, {
        imageOrientation: 'from-image',
        resizeWidth: target.width,
        resizeHeight: target.height,
        resizeQuality: 'high',
      });
      try {
        decoded.close();
      } catch {
        // ignore
      }
      return resized;
    } catch {
      return decoded;
    }
  }

  private async rebuildAfterContextRestore(): Promise<void> {
    // Discard stale handles belonging to the lost WebGL2 context before re-initializing
    this.srcTexture = null;
    this.maskTexture = null;
    this.workFboA = null;
    this.workFboB = null;
    this.workFboC = null;
    this.multiFaceFbo = null;
    this.maskFboA = null;
    this.maskFboB = null;
    this.blurFboA = null;
    this.blurFboB = null;
    this.vao = null;
    this.vbo = null;

    this.initGL();
    if (this.fallback2d || !this.sourceBlob || !this.gl) return;
    let bitmap: ImageBitmap | null = null;
    try {
      const maxTex = this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE) as number;
      const cap =
        typeof maxTex === 'number' && Number.isFinite(maxTex) && maxTex > 0
          ? Math.min(resolveWorkingMaxDim(), maxTex)
          : resolveWorkingMaxDim();
      bitmap = await this.decodeBlobCappedForRestore(this.sourceBlob, cap);
      this.uploadSourceBitmap(bitmap, this.sourceBlob);
      if (this.fallback2d) return;
      if (this.faceSet.length > 0) {
        this.setMultiFaceLandmarks(this.faceSet, this.primaryFaceIndex);
      } else if (this.landmarks.length > 0) {
        this.setLandmarks(this.landmarks);
      }
      if (this.lastRecipe) {
        this.renderImmediate(this.lastRecipe, this.lastPhotoId);
      }
      this.options.onContextRestored?.();
    } catch {
      this.enterCanvas2DFallback();
    } finally {
      try {
        bitmap?.close();
      } catch {
        // ignore
      }
    }
  }

  private deleteFramebuffer(fb: FramebufferTarget | null): void {
    if (!fb || !this.gl) return;
    this.gl.deleteFramebuffer(fb.fbo);
    this.gl.deleteTexture(fb.texture);
  }

  private ensureWorkingFramebuffers(width: number, height: number): void {
    const gl = this.gl;
    if (!gl) return;
    if (
      this.workFboA &&
      this.workFboA.width === width &&
      this.workFboA.height === height
    ) {
      return;
    }
    this.deleteFramebuffer(this.workFboA);
    this.deleteFramebuffer(this.workFboB);
    this.deleteFramebuffer(this.workFboC);
    this.deleteFramebuffer(this.multiFaceFbo);
    this.multiFaceFbo = null;
    this.deleteFramebuffer(this.blurFboA);
    this.deleteFramebuffer(this.blurFboB);

    this.workFboA = createFramebuffer(gl, width, height);
    this.workFboB = createFramebuffer(gl, width, height);
    this.workFboC = createFramebuffer(gl, width, height);
    const halfW = Math.max(1, Math.round(width * 0.5));
    const halfH = Math.max(1, Math.round(height * 0.5));
    this.blurFboA = createFramebuffer(gl, halfW, halfH);
    this.blurFboB = createFramebuffer(gl, halfW, halfH);
  }

  public uploadSourceBitmap(bitmap: ImageBitmap, sourceBlob: Blob): void {
    if (this.disposed) {
      try {
        bitmap.close();
      } catch {
        // ignore
      }
      return;
    }
    this.sourceBlob = sourceBlob;
    this.sourceWidth = Math.max(1, bitmap.width);
    this.sourceHeight = Math.max(1, bitmap.height);
    this.sourceAspect = this.sourceWidth / this.sourceHeight;
    this.canvas.width = this.sourceWidth;
    this.canvas.height = this.sourceHeight;

    try {
      if (this.fallback2d || !this.gl) {
        return;
      }

      const gl = this.gl;
      const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
      if (this.sourceWidth > maxTex || this.sourceHeight > maxTex) {
        this.enterCanvas2DFallback();
        return;
      }

      if (this.srcTexture) {
        gl.deleteTexture(this.srcTexture);
      }
      const tex = gl.createTexture();
      if (!tex) {
        this.enterCanvas2DFallback();
        return;
      }
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      // Do NOT set UNPACK_FLIP_Y_WEBGL for ImageBitmap (ignored per WebGL2 spec; flipped in vertex shader)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
      this.srcTexture = tex;

      this.ensureWorkingFramebuffers(this.sourceWidth, this.sourceHeight);
      const maskDims = resolveLandmarkMaskDimensions(this.sourceAspect);
      if (
        !this.maskTexture ||
        this.maskWidth !== maskDims.width ||
        this.maskHeight !== maskDims.height
      ) {
        this.ensureMaskTexture(
          new Uint8Array(maskDims.width * maskDims.height * 4),
          maskDims.width,
          maskDims.height
        );
      }
    } finally {
      // Always reclaim decoded GPU/CPU ImageBitmap (including on Canvas 2D fallback early returns)
      try {
        bitmap.close();
      } catch {
        // ignore
      }
    }
  }

  private ensureMaskTexture(
    rgbaData: Uint8Array,
    width: number = this.maskWidth,
    height: number = this.maskHeight
  ): void {
    const gl = this.gl;
    const programs = this.programs;
    if (!gl || !programs) return;

    const dimsChanged =
      width !== this.maskWidth || height !== this.maskHeight;
    if (dimsChanged) {
      this.deleteFramebuffer(this.maskFboA);
      this.deleteFramebuffer(this.maskFboB);
      this.maskFboA = null;
      this.maskFboB = null;
      if (this.maskTexture) {
        gl.deleteTexture(this.maskTexture);
        this.maskTexture = null;
      }
      this.maskWidth = width;
      this.maskHeight = height;
    }

    if (!this.maskFboA) {
      this.maskFboA = createFramebuffer(gl, width, height);
    }
    if (!this.maskFboB) {
      this.maskFboB = createFramebuffer(gl, width, height);
    }
    if (!this.maskTexture) {
      this.maskTexture = createRgba8Texture(gl, width, height);
    }

    gl.bindTexture(gl.TEXTURE_2D, this.maskTexture);
    gl.texSubImage2D(
      gl.TEXTURE_2D,
      0,
      0,
      0,
      width,
      height,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      rgbaData
    );

    // Feather the aspect-matched mask in WebGL (avoids unreliable Safari ctx.filter='blur')
    const texelX = 1.6 / width;
    const texelY = 1.6 / height;
    this.drawPass(programs.maskBlur, this.maskFboA, 0, () => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.maskTexture);
      gl.uniform1i(getUniform(gl, programs.maskBlur, 'uTex'), 0);
      gl.uniform2f(getUniform(gl, programs.maskBlur, 'uDir'), texelX, 0);
    });
    this.drawPass(programs.maskBlur, this.maskFboB, 0, () => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.maskFboA!.texture);
      gl.uniform1i(getUniform(gl, programs.maskBlur, 'uTex'), 0);
      gl.uniform2f(getUniform(gl, programs.maskBlur, 'uDir'), 0, texelY);
    });
  }

  public setMultiFaceLandmarks(
    faces: ReadonlyArray<ReadonlyArray<NormalizedPoint>>,
    primaryIndex = 0
  ): void {
    const valid = faces.filter(f => f.length >= 468);
    this.faceSet = valid.map(f => f.slice());
    this.primaryFaceIndex =
      valid.length > 0
        ? Math.min(Math.max(primaryIndex, 0), valid.length - 1)
        : 0;
    const primary = valid[this.primaryFaceIndex] ?? [];
    this.landmarks = primary.slice();
    this.metrics = computeFaceMetricsFromLandmarks(primary, this.sourceAspect);
    if (this.fallback2d || !this.gl) return;
    const dims = resolveLandmarkMaskDimensions(this.sourceAspect);
    this.rawMaskData = buildMultiFaceLandmarkMaskData(
      valid,
      dims.width,
      dims.height
    );
    this.ensureMaskTexture(this.rawMaskData, dims.width, dims.height);
  }

  public setLandmarks(landmarks: NormalizedPoint[]): void {
    this.setMultiFaceLandmarks(landmarks.length >= 468 ? [landmarks] : [], 0);
  }

  public getMetrics(): FaceLandmarkMetrics {
    return this.metrics;
  }

  private drawPass(
    prog: CompiledProgram,
    target: FramebufferTarget | null,
    flipY: number,
    bindUniforms: () => void
  ): void {
    const gl = this.gl;
    if (!gl || !this.vao) return;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
    gl.viewport(
      0,
      0,
      target ? target.width : this.canvas.width,
      target ? target.height : this.canvas.height
    );
    gl.useProgram(prog.program);
    gl.uniform1f(getUniform(gl, prog, 'uFlipY'), flipY);
    bindUniforms();
    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);
  }

  private runSingleFaceChain(
    inputTex: WebGLTexture,
    outputFbo: FramebufferTarget,
    activeMaskTex: WebGLTexture,
    u: BeautyWebGLUniforms,
    interOcularDistance: number,
    includeSpotHeal: boolean
  ): void {
    const gl = this.gl;
    const programs = this.programs;
    if (
      !gl ||
      !programs ||
      !this.workFboA ||
      !this.workFboB ||
      !this.workFboC ||
      !this.blurFboA ||
      !this.blurFboB
    ) {
      return;
    }

    // 1. Warp input image AND warp mask identically so masks never detach
    const handlesFlat = new Float32Array(5 * 4);
    const deltasFlat = new Float32Array(5 * 2);
    for (let i = 0; i < 5; i += 1) {
      const h = u.warpHandles[i];
      if (!h) continue;
      handlesFlat[i * 4] = h.cx;
      handlesFlat[i * 4 + 1] = h.cy;
      handlesFlat[i * 4 + 2] = h.radius;
      handlesFlat[i * 4 + 3] = 0;
      deltasFlat[i * 2] = h.dx;
      deltasFlat[i * 2 + 1] = h.dy;
    }

    const bindWarpUniforms = (tex: WebGLTexture) => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(getUniform(gl, programs.radialWarp, 'uTex'), 0);
      gl.uniform1f(getUniform(gl, programs.radialWarp, 'uAspect'), u.aspect);
      gl.uniform1f(getUniform(gl, programs.radialWarp, 'uWarpGate'), u.warpGate);
      gl.uniform4fv(getUniform(gl, programs.radialWarp, 'uHandles[0]'), handlesFlat);
      gl.uniform2fv(getUniform(gl, programs.radialWarp, 'uDeltas[0]'), deltasFlat);
      gl.uniform2f(
        getUniform(gl, programs.radialWarp, 'uEyeLeft'),
        u.eyeLeftCenter.x,
        u.eyeLeftCenter.y
      );
      gl.uniform2f(
        getUniform(gl, programs.radialWarp, 'uEyeRight'),
        u.eyeRightCenter.x,
        u.eyeRightCenter.y
      );
      gl.uniform1f(
        getUniform(gl, programs.radialWarp, 'uEyeRadius'),
        u.eyeWarpRadius
      );
      gl.uniform1f(
        getUniform(gl, programs.radialWarp, 'uEyeEnlarge'),
        u.eyeEnlargeStrength
      );
    };

    const warpTarget = this.workFboA;
    this.drawPass(programs.radialWarp, warpTarget, 0, () =>
      bindWarpUniforms(inputTex)
    );

    let warpedMaskTex = activeMaskTex;
    if (u.warpGate > 0.001 && u.hasLandmarks > 0.5 && this.maskFboA) {
      this.drawPass(programs.radialWarp, this.maskFboA, 0, () =>
        bindWarpUniforms(activeMaskTex)
      );
      warpedMaskTex = this.maskFboA.texture;
    }

    // 2. Tap-to-Heal runs ONLY when includeSpotHeal is true (prevents N× application in multi-face mode)
    let skinSrcTex = warpTarget.texture;
    if (includeSpotHeal) {
      this.drawPass(programs.spotHeal, this.workFboB, 0, () => {
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, warpTarget.texture);
        gl.uniform1i(getUniform(gl, programs.spotHeal, 'uTex'), 0);
        gl.uniform1i(getUniform(gl, programs.spotHeal, 'uSpotCount'), u.spotCount);
        gl.uniform1f(getUniform(gl, programs.spotHeal, 'uAspect'), u.aspect);
        gl.uniform4fv(getUniform(gl, programs.spotHeal, 'uSpots[0]'), u.spotsBuffer);
      });
      skinSrcTex = this.workFboB.texture;
    }

    // 3. 2-pass separable edge-aware blur (1/2-res FBOs scaled by IOD so small 16:9 faces stay crisp)
    const iodScale = Math.max(0.8, interOcularDistance * 26);
    const blurScale = Math.min(Math.max(0.8, u.faceWidthRatio * 14), iodScale);
    const dx = blurScale / this.blurFboA.width;
    const dy = blurScale / this.blurFboA.height;

    this.drawPass(programs.skinBlur, this.blurFboA, 0, () => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, skinSrcTex);
      gl.uniform1i(getUniform(gl, programs.skinBlur, 'uTex'), 0);
      gl.uniform2f(getUniform(gl, programs.skinBlur, 'uDir'), dx, 0);
      gl.uniform1f(getUniform(gl, programs.skinBlur, 'uSigmaLuma'), 0.11);
    });

    this.drawPass(programs.skinBlur, this.blurFboB, 0, () => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.blurFboA!.texture);
      gl.uniform1i(getUniform(gl, programs.skinBlur, 'uTex'), 0);
      gl.uniform2f(getUniform(gl, programs.skinBlur, 'uDir'), 0, dy);
      gl.uniform1f(getUniform(gl, programs.skinBlur, 'uSigmaLuma'), 0.11);
    });

    // 4. Frequency-separation skin composite + de-shine + warmth + radiance
    this.drawPass(programs.skinComposite, this.workFboC, 0, () => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, skinSrcTex);
      gl.uniform1i(getUniform(gl, programs.skinComposite, 'uSrc'), 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.blurFboB!.texture);
      gl.uniform1i(getUniform(gl, programs.skinComposite, 'uBlur'), 1);

      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, warpedMaskTex);
      gl.uniform1i(getUniform(gl, programs.skinComposite, 'uMask'), 2);

      gl.uniform1f(
        getUniform(gl, programs.skinComposite, 'uHasLandmarks'),
        u.hasLandmarks
      );
      gl.uniform1f(
        getUniform(gl, programs.skinComposite, 'uAllowYcbcrFallback'),
        this.options.disableYcbcrFallback ? 0 : 1
      );
      gl.uniform1f(getUniform(gl, programs.skinComposite, 'uSmooth'), u.smooth);
      gl.uniform1f(
        getUniform(gl, programs.skinComposite, 'uTextureClarity'),
        u.textureClarity
      );
      gl.uniform1f(
        getUniform(gl, programs.skinComposite, 'uDeShine'),
        u.deShine
      );
      gl.uniform1f(
        getUniform(gl, programs.skinComposite, 'uRednessBlemish'),
        u.rednessBlemish
      );
      gl.uniform1f(getUniform(gl, programs.skinComposite, 'uWarmth'), u.warmth);
      gl.uniform1f(
        getUniform(gl, programs.skinComposite, 'uRadiance'),
        u.radiance
      );
    });

    // 5. Regional features (under-eye, nasolabial, eyes, teeth)
    this.drawPass(programs.features, outputFbo, 0, () => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.workFboC!.texture);
      gl.uniform1i(getUniform(gl, programs.features, 'uTex'), 0);

      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, warpedMaskTex);
      gl.uniform1i(getUniform(gl, programs.features, 'uMask'), 1);

      gl.uniform1f(getUniform(gl, programs.features, 'uAspect'), u.aspect);
      gl.uniform1f(
        getUniform(gl, programs.features, 'uHasLandmarks'),
        u.hasLandmarks
      );
      gl.uniform1f(
        getUniform(gl, programs.features, 'uDarkCircles'),
        u.darkCircles
      );
      gl.uniform1f(
        getUniform(gl, programs.features, 'uNasolabial'),
        u.nasolabial
      );
      gl.uniform1f(
        getUniform(gl, programs.features, 'uEyeSparkle'),
        u.eyeSparkle
      );
      gl.uniform1f(
        getUniform(gl, programs.features, 'uEyeBrighten'),
        u.eyeBrighten
      );
      gl.uniform1f(
        getUniform(gl, programs.features, 'uTeethWhiten'),
        u.teethWhiten
      );
      gl.uniform2f(
        getUniform(gl, programs.features, 'uUnderEyeLeft'),
        u.underEyeLeft.x,
        u.underEyeLeft.y
      );
      gl.uniform2f(
        getUniform(gl, programs.features, 'uUnderEyeRight'),
        u.underEyeRight.x,
        u.underEyeRight.y
      );
      gl.uniform1f(
        getUniform(gl, programs.features, 'uUnderEyeRadius'),
        u.underEyeRadius
      );
      gl.uniform2f(
        getUniform(gl, programs.features, 'uNasolabialLeft'),
        u.nasolabialLeft.x,
        u.nasolabialLeft.y
      );
      gl.uniform2f(
        getUniform(gl, programs.features, 'uNasolabialRight'),
        u.nasolabialRight.x,
        u.nasolabialRight.y
      );
      gl.uniform1f(
        getUniform(gl, programs.features, 'uNasolabialRadius'),
        u.nasolabialRadius
      );
    });
  }

  private applyUniformsAndDraw(u: BeautyWebGLUniforms): void {
    const gl = this.gl;
    const programs = this.programs;
    if (!gl || !programs || !this.srcTexture || !this.maskFboB || !this.workFboA) {
      return;
    }

    this.runSingleFaceChain(
      this.srcTexture,
      this.workFboA,
      this.maskFboB.texture,
      u,
      this.metrics.interOcularDistance,
      true
    );

    // 6. Final right-side-up copy to canvas (uFlipY = 1.0)
    this.drawPass(programs.copy, null, 1, () => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.workFboA!.texture);
      gl.uniform1i(getUniform(gl, programs.copy, 'uTex'), 0);
    });
  }

  private renderMultiFacePingPong(
    recipe: BakedBeautyRecipe,
    photoId: string
  ): void {
    const gl = this.gl;
    const programs = this.programs;
    if (!gl || !programs || !this.srcTexture || !this.workFboB || !this.maskFboB) {
      return;
    }
    if (
      !this.multiFaceFbo ||
      this.multiFaceFbo.width !== this.sourceWidth ||
      this.multiFaceFbo.height !== this.sourceHeight
    ) {
      this.deleteFramebuffer(this.multiFaceFbo);
      this.multiFaceFbo = createFramebuffer(
        gl,
        this.sourceWidth,
        this.sourceHeight
      );
    }

    // Apply Tap-to-Heal ONCE on source texture before chaining per-face passes
    const globalUniforms = recipeToWebGLUniforms(
      recipe,
      photoId,
      EMPTY_FACE_METRICS,
      this.sourceAspect,
      { disableYcbcrFallback: Boolean(this.options.disableYcbcrFallback) }
    );
    this.drawPass(programs.spotHeal, this.multiFaceFbo, 0, () => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.srcTexture!);
      gl.uniform1i(getUniform(gl, programs.spotHeal, 'uTex'), 0);
      gl.uniform1i(
        getUniform(gl, programs.spotHeal, 'uSpotCount'),
        globalUniforms.spotCount
      );
      gl.uniform1f(
        getUniform(gl, programs.spotHeal, 'uAspect'),
        globalUniforms.aspect
      );
      gl.uniform4fv(
        getUniform(gl, programs.spotHeal, 'uSpots[0]'),
        globalUniforms.spotsBuffer
      );
    });

    const dims = resolveLandmarkMaskDimensions(this.sourceAspect);
    let readFbo = this.multiFaceFbo;
    let writeFbo = this.workFboB;
    let anyCropHint = false;

    for (let i = 0; i < this.faceSet.length; i += 1) {
      const faceLandmarks = this.faceSet[i];
      const faceMetrics = computeFaceMetricsFromLandmarks(
        faceLandmarks,
        this.sourceAspect
      );
      const faceUniforms = recipeToWebGLUniforms(
        recipe,
        photoId,
        faceMetrics,
        this.sourceAspect,
        { disableYcbcrFallback: Boolean(this.options.disableYcbcrFallback) }
      );
      if (faceUniforms.showCropHint) {
        anyCropHint = true;
      }

      const maskData = buildMultiFaceLandmarkMaskData(
        [faceLandmarks],
        dims.width,
        dims.height
      );
      this.ensureMaskTexture(maskData, dims.width, dims.height);

      this.runSingleFaceChain(
        readFbo.texture,
        writeFbo,
        this.maskFboB.texture,
        faceUniforms,
        faceMetrics.interOcularDistance,
        false
      );

      const tmp = readFbo;
      readFbo = writeFbo;
      writeFbo = tmp;
    }

    this.options.onCropHintChange?.(anyCropHint);
    this.drawPass(programs.copy, null, 1, () => {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, readFbo.texture);
      gl.uniform1i(getUniform(gl, programs.copy, 'uTex'), 0);
    });
  }

  public renderImmediate(recipe: BakedBeautyRecipe, photoId: string): void {
    this.lastRecipe = recipe;
    this.lastPhotoId = photoId;
    if (this.disposed || this.fallback2d || !this.gl || !this.srcTexture) {
      return;
    }
    if (this.faceSet.length > 1) {
      this.renderMultiFacePingPong(recipe, photoId);
      return;
    }
    const uniforms = recipeToWebGLUniforms(
      recipe,
      photoId,
      this.metrics,
      this.sourceAspect,
      { disableYcbcrFallback: Boolean(this.options.disableYcbcrFallback) }
    );
    this.options.onCropHintChange?.(uniforms.showCropHint);
    this.applyUniformsAndDraw(uniforms);
  }

  private cancelScheduledRender(): void {
    if (this.pendingRafId !== null) {
      cancelAnimationFrame(this.pendingRafId);
      this.pendingRafId = null;
    }
    if (this.pendingWatchdogId !== null) {
      clearTimeout(this.pendingWatchdogId);
      this.pendingWatchdogId = null;
    }
    this.renderPending = false;
  }

  /**
   * Coalesces rapid slider updates with a Safari file-picker rAF watchdog
   * (200ms setTimeout fallback sharing the pending guard).
   */
  public scheduleRender(recipe: BakedBeautyRecipe, photoId: string): void {
    this.lastRecipe = recipe;
    this.lastPhotoId = photoId;
    if (this.disposed || this.fallback2d) return;
    if (this.renderPending) return;
    this.renderPending = true;

    const flush = () => {
      this.cancelScheduledRender();
      if (!this.disposed && this.lastRecipe) {
        this.renderImmediate(this.lastRecipe, this.lastPhotoId);
      }
    };

    if (typeof requestAnimationFrame === 'function') {
      this.pendingRafId = requestAnimationFrame(flush);
    }
    this.pendingWatchdogId = setTimeout(flush, SAFARI_RAF_WATCHDOG_MS);
  }

  /**
   * Synchronously renders in the exact same JS turn immediately before
   * canvas.toBlob(..., 'image/jpeg', 0.92) to avoid blank frames when
   * preserveDrawingBuffer is false. Retries once at 1024px if Safari returns null.
   */
  public async exportBakeBlob(
    recipe: BakedBeautyRecipe,
    photoId: string,
    options: ExportBakeOptions = {}
  ): Promise<Blob> {
    if (this.disposed) {
      throw new Error('Beauty engine is disposed');
    }
    if (this.fallback2d) {
      throw new Error(
        'WebGL2 is unavailable on this browser/device — cannot save baked edits'
      );
    }

    const mimeType = options.mimeType ?? 'image/jpeg';
    const quality = options.quality ?? EXPORT_JPEG_QUALITY;
    this.renderImmediate(recipe, photoId);
    const primary = await canvasToBlob(this.canvas, mimeType, quality);
    if (primary && primary.size > 0) {
      return primary;
    }

    const retry = await downscaleCanvasToBlob(
      this.canvas,
      EXPORT_FALLBACK_DIM,
      mimeType,
      quality
    );
    if (retry && retry.size > 0) {
      return retry;
    }
    throw new Error('Failed to export polished image from WebGL canvas');
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelScheduledRender();

    this.canvas.removeEventListener('webglcontextlost', this.handleContextLost);
    this.canvas.removeEventListener(
      'webglcontextrestored',
      this.handleContextRestored
    );
    document.removeEventListener(
      'visibilitychange',
      this.handleVisibilityOrFocus
    );
    window.removeEventListener('focus', this.handleVisibilityOrFocus);

    const gl = this.gl;
    if (gl) {
      this.deleteFramebuffer(this.maskFboA);
      this.deleteFramebuffer(this.maskFboB);
      this.deleteFramebuffer(this.workFboA);
      this.deleteFramebuffer(this.workFboB);
      this.deleteFramebuffer(this.workFboC);
      this.deleteFramebuffer(this.multiFaceFbo);
      this.deleteFramebuffer(this.blurFboA);
      this.deleteFramebuffer(this.blurFboB);
      if (this.srcTexture) gl.deleteTexture(this.srcTexture);
      if (this.maskTexture) gl.deleteTexture(this.maskTexture);
      if (this.vbo) gl.deleteBuffer(this.vbo);
      if (this.vao) gl.deleteVertexArray(this.vao);
      if (this.programs) {
        for (const p of Object.values(this.programs)) {
          gl.deleteProgram(p.program);
        }
      }
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }

    this.gl = null;
    this.programs = null;
    this.sourceBlob = null;
    this.rawMaskData = null;
    this.landmarks = [];
    this.faceSet = [];
  }
}
