import sharp from 'sharp';
import { logger } from '../../utils/logger';
import { safeFetchExternalUrl } from '../../utils/safe-fetch.util';
import { getStorageService } from '../storage';
import type { FalAIService } from './fal-ai.service';
import type { ReplicateAIService } from './replicate-ai.service';
import type { OpenRouterAIService } from './openrouter-ai.service';
import {
  falService as defaultFalService,
  replicateService as defaultReplicateService,
  openRouterService as defaultOpenRouterService,
  ensureUrl,
} from './thumbnail.shared';
import {
  type PixelBounds,
  computeTightAlphaBounds,
  extractAlphaChannel,
  hasMeaningfulAlpha,
  hardenMask,
  buildEraserMask,
  unionMasks,
  isProtrudingMask,
  restoreSourceAlpha,
  extractConnectedComponents,
  computeMaskIoUAndContainment,
  applyExclusiveOwnership,
  sampleTextRegionColors,
  computeRoiBox,
  cropRgbaToPngBuffer,
  encodeRgbaPngBuffer,
  encodeOpaqueJpegBuffer,
  encodeBinaryMaskPng,
} from './decompose-mask.util';

const MAX_DATA_URI_BYTES_FOR_PROVIDER = 200 * 1024;
const PROVIDER_FETCH_MAX_BYTES = 20 * 1024 * 1024;
const PROVIDER_FETCH_TIMEOUT_MS = 25_000;

export interface DecomposedLayerResult {
  name: string;
  imageUrl: string;
  imageBase64?: string;
  bounds: PixelBounds;
  score: number;
  zOrder: number;
}

export interface GrabbedTextBlock {
  text: string;
  bounds: PixelBounds;
  fontFamily:
    | 'Anton'
    | 'Bebas Neue'
    | 'Oswald'
    | 'Archivo Black'
    | 'Montserrat'
    | 'Inter'
    | 'Bangers'
    | 'Impact';
  fontWeight: number;
  fontStyle: 'normal' | 'italic';
  textAlign: 'left' | 'center' | 'right';
  isUppercase: boolean;
  rotationDeg: number;
  fill: string;
  stroke: string | null;
  strokeWidth: number;
  hasShadow: boolean;
  confidence: number;
}

export const MAX_DECOMPOSE_INPUT_PIXELS = 16_777_216; // 4096x4096 (covers 4K UHD/DCI safely)
export const MAX_DECOMPOSE_BASE64_BYTES = 15 * 1024 * 1024; // 15 MB decoded bytes

export class ImageInputError extends Error {
  readonly statusCode: number;

  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'ImageInputError';
    this.statusCode = statusCode;
  }
}

export interface QuickDecomposeResult {
  mode: 'quick' | 'multi-object';
  provider: 'fal' | 'replicate';
  sourceSize: { width: number; height: number };
  background: {
    name: string;
    imageUrl: string;
    bounds: PixelBounds;
    cleanPlateStatus: 'clean' | 'fallback';
    warning?: string;
  };
  layers: DecomposedLayerResult[];
  textBlocks?: GrabbedTextBlock[];
  textStatus?: 'ok' | 'failed' | 'skipped';
  textWarning?: string;
  pipeline: string;
}

export interface MagicGrabResult {
  provider: 'fal' | 'replicate';
  sourceSize: { width: number; height: number };
  grabbedLayer: DecomposedLayerResult;
  updatedSourceImageUrl?: string;
  cleanPlateStatus: 'clean' | 'fallback' | 'skipped';
  warning?: string;
}

export interface GrabTextResult {
  provider: 'fal' | 'replicate' | 'openrouter';
  sourceSize: { width: number; height: number };
  textBlocks: GrabbedTextBlock[];
  updatedSourceImageUrl?: string;
  cleanPlateStatus: 'clean' | 'fallback' | 'skipped';
  warning?: string;
}

export interface SmartDecomposeDeps {
  falService: FalAIService;
  replicateService: ReplicateAIService;
  openRouterService: OpenRouterAIService;
  fetchImageBuffer: (url: string) => Promise<Buffer>;
  uploadBuffer: (
    buffer: Buffer,
    tag: string,
    mimeType: string
  ) => Promise<string>;
  uploadEphemeralUrl: (base64OrUrl: string) => Promise<string>;
}

function wrapSharpInputError(err: unknown): never {
  const msg = err instanceof Error ? err.message : String(err);
  if (/exceeds pixel limit/i.test(msg)) {
    throw new ImageInputError(
      'Image dimensions exceed the maximum supported size (16 megapixels / 4K).',
      400
    );
  }
  if (/unsupported image format|corrupt|invalid/i.test(msg)) {
    throw new ImageInputError('Unsupported or corrupt image format.', 400);
  }
  throw err instanceof Error ? err : new Error(msg);
}

function base64ToBuffer(input: string): Buffer {
  const payload = input.startsWith('data:')
    ? (input.split(',')[1] ?? input)
    : input;
  const approxBytes = Math.ceil((payload.length * 3) / 4);
  if (approxBytes > MAX_DECOMPOSE_BASE64_BYTES) {
    throw new ImageInputError(
      'Image exceeds maximum allowed size (15 MB).',
      413
    );
  }
  return Buffer.from(payload, 'base64');
}

function bufferToDataUrl(buffer: Buffer, mimeType: string): string {
  return `data:${mimeType};base64,${buffer.toString('base64')}`;
}

async function decodeImageRgba(buffer: Buffer): Promise<{
  rgba: Uint8Array;
  width: number;
  height: number;
}> {
  try {
    const { data, info } = await sharp(buffer, {
      limitInputPixels: MAX_DECOMPOSE_INPUT_PIXELS,
      failOn: 'warning',
      unlimited: false,
    })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    return {
      rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      width: info.width,
      height: info.height,
    };
  } catch (err) {
    wrapSharpInputError(err);
  }
}

async function decodeMaskGrayscale(
  buffer: Buffer,
  targetWidth: number,
  targetHeight: number
): Promise<Uint8Array> {
  let raw: Buffer;
  try {
    raw = await sharp(buffer, {
      limitInputPixels: MAX_DECOMPOSE_INPUT_PIXELS,
      failOn: 'warning',
      unlimited: false,
    })
      .resize(targetWidth, targetHeight, { fit: 'fill' })
      .ensureAlpha()
      .raw()
      .toBuffer();
  } catch (err) {
    wrapSharpInputError(err);
  }

  // Some providers (SAM 3 / BiRefNet) return black/white RGB masks (alpha=255),
  // others return transparent cutouts where alpha encodes the mask.
  let hasTransparent = false;
  const total = targetWidth * targetHeight;
  for (let i = 0; i < total; i++) {
    if ((raw[i * 4 + 3] ?? 255) < 250) {
      hasTransparent = true;
      break;
    }
  }

  const out = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    if (hasTransparent) {
      out[i] = raw[i * 4 + 3] ?? 0;
    } else {
      // Luminance for opaque grayscale/RGB mask
      const r = raw[i * 4] ?? 0;
      const g = raw[i * 4 + 1] ?? 0;
      const b = raw[i * 4 + 2] ?? 0;
      out[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
    }
  }
  return out;
}

function box2dToPixelBounds(
  box2d: [number, number, number, number],
  width: number,
  height: number
): PixelBounds {
  const [ymin, xmin, ymax, xmax] = box2d;
  const x1 = Math.max(
    0,
    Math.min(width - 1, Math.round((xmin / 1000) * width))
  );
  const y1 = Math.max(
    0,
    Math.min(height - 1, Math.round((ymin / 1000) * height))
  );
  const x2 = Math.max(
    x1 + 1,
    Math.min(width, Math.round((xmax / 1000) * width))
  );
  const y2 = Math.max(
    y1 + 1,
    Math.min(height, Math.round((ymax / 1000) * height))
  );
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

function drawRectOnMask(
  mask: Uint8Array,
  imgW: number,
  imgH: number,
  box: PixelBounds
): void {
  const x1 = Math.max(0, Math.floor(box.x));
  const y1 = Math.max(0, Math.floor(box.y));
  const x2 = Math.min(imgW, Math.ceil(box.x + box.width));
  const y2 = Math.min(imgH, Math.ceil(box.y + box.height));
  for (let y = y1; y < y2; y++) {
    const row = y * imgW;
    for (let x = x1; x < x2; x++) {
      mask[row + x] = 255;
    }
  }
}

export class SmartDecomposeService {
  private readonly deps: SmartDecomposeDeps;

  constructor(overrides?: Partial<SmartDecomposeDeps>) {
    this.deps = {
      falService: overrides?.falService ?? defaultFalService,
      replicateService: overrides?.replicateService ?? defaultReplicateService,
      openRouterService:
        overrides?.openRouterService ?? defaultOpenRouterService,
      fetchImageBuffer:
        overrides?.fetchImageBuffer ??
        (async (url: string) => {
          const { buffer } = await safeFetchExternalUrl(url, {
            maxBytes: PROVIDER_FETCH_MAX_BYTES,
            timeoutMs: PROVIDER_FETCH_TIMEOUT_MS,
          });
          return buffer;
        }),
      uploadBuffer:
        overrides?.uploadBuffer ??
        (async (buffer: Buffer, tag: string, mimeType: string) => {
          try {
            const storage = getStorageService();
            const res = await storage.uploadProcessedImage(buffer, tag, {
              folder: 'thumpiks/decomposed',
              tags: ['decomposed', 'smart-decompose'],
            });
            return res.secureUrl;
          } catch (err) {
            logger.warn(
              '[SmartDecompose] Cloudinary upload failed, falling back to inline data URL',
              { tag, error: err instanceof Error ? err.message : String(err) }
            );
            return bufferToDataUrl(buffer, mimeType);
          }
        }),
      uploadEphemeralUrl:
        overrides?.uploadEphemeralUrl ??
        (async (base64OrUrl: string) => {
          if (
            base64OrUrl.startsWith('http://') ||
            base64OrUrl.startsWith('https://')
          ) {
            return base64OrUrl;
          }
          const buf = base64ToBuffer(base64OrUrl);
          if (buf.length <= MAX_DATA_URI_BYTES_FOR_PROVIDER) {
            return base64OrUrl.startsWith('data:')
              ? base64OrUrl
              : bufferToDataUrl(buf, 'image/png');
          }
          try {
            return await ensureUrl(base64OrUrl);
          } catch (err) {
            logger.warn(
              '[SmartDecompose] Ephemeral URL upload failed, falling back to data URI',
              { error: err instanceof Error ? err.message : String(err) }
            );
            return base64OrUrl.startsWith('data:')
              ? base64OrUrl
              : bufferToDataUrl(buf, 'image/png');
          }
        }),
    };
  }

  private getActiveProvider(): 'fal' | 'replicate' {
    if (this.deps.falService.isConfigured()) {
      return 'fal';
    }
    return 'replicate';
  }

  private async runMatting(
    provider: 'fal' | 'replicate',
    providerImageUrl: string,
    imageBase64: string,
    origWidth: number,
    origHeight: number
  ): Promise<{ rgba: Uint8Array; model: string }> {
    if (provider === 'fal') {
      const res = await this.deps.falService.removeBackground(providerImageUrl);
      const buf = await this.deps.fetchImageBuffer(res.imageUrl);
      const resized = await sharp(buf)
        .resize(origWidth, origHeight, { fit: 'fill' })
        .ensureAlpha()
        .raw()
        .toBuffer();
      return {
        rgba: new Uint8Array(
          resized.buffer,
          resized.byteOffset,
          resized.byteLength
        ),
        model: res.model,
      };
    }

    const outUrl =
      await this.deps.replicateService.removeBackground(imageBase64);
    const buf = await this.deps.fetchImageBuffer(outUrl);
    const resized = await sharp(buf)
      .resize(origWidth, origHeight, { fit: 'fill' })
      .ensureAlpha()
      .raw()
      .toBuffer();
    return {
      rgba: new Uint8Array(
        resized.buffer,
        resized.byteOffset,
        resized.byteLength
      ),
      model: this.deps.replicateService.getModelForTool('removeBg'),
    };
  }

  private async runEraser(
    provider: 'fal' | 'replicate',
    providerImageUrl: string,
    imageBase64: string,
    maskPngBuffer: Buffer,
    origWidth: number,
    origHeight: number,
    options: { preserveAlpha: boolean }
  ): Promise<{ rgba: Uint8Array; model: string }> {
    const maskDataUrl = bufferToDataUrl(maskPngBuffer, 'image/png');
    const maskInput = await this.deps.uploadEphemeralUrl(maskDataUrl);

    let buf: Buffer;
    let model: string;

    if (provider === 'fal') {
      const res = await this.deps.falService.eraseRegion(
        providerImageUrl,
        maskInput,
        { preserveAlpha: options.preserveAlpha, composite: false }
      );
      buf = await this.deps.fetchImageBuffer(res.imageUrl);
      model = res.model;
    } else {
      const outUrl = await this.deps.replicateService.eraseRegion(
        providerImageUrl.startsWith('http') ? providerImageUrl : imageBase64,
        maskInput,
        { preserveAlpha: options.preserveAlpha }
      );
      buf = await this.deps.fetchImageBuffer(outUrl);
      model = this.deps.replicateService.getModelForTool('eraser');
    }

    const { data, info } = await sharp(buf, {
      limitInputPixels: MAX_DECOMPOSE_INPUT_PIXELS,
      failOn: 'warning',
      unlimited: false,
    })
      .resize(origWidth, origHeight, { fit: 'fill', kernel: 'lanczos3' })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    if (info.width !== origWidth || info.height !== origHeight) {
      throw new Error(
        `Eraser output dimensions (${info.width}x${info.height}) did not match source (${origWidth}x${origHeight})`
      );
    }

    return {
      rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      model,
    };
  }

  private async enrichTextBlocksSafe(
    imageBase64: string,
    origRgba: Uint8Array,
    origWidth: number,
    origHeight: number,
    maxBlocks = 12
  ): Promise<{
    blocks: GrabbedTextBlock[];
    textStatus: 'ok' | 'failed';
    textWarning?: string;
  }> {
    try {
      const blocks = await this.enrichTextBlocks(
        imageBase64,
        origRgba,
        origWidth,
        origHeight,
        maxBlocks
      );
      return { blocks, textStatus: 'ok' };
    } catch (err) {
      logger.warn(
        '[SmartDecompose] Text extraction failed; continuing without text blocks',
        {
          error: err instanceof Error ? err.message : String(err),
        }
      );
      return {
        blocks: [],
        textStatus: 'failed',
        textWarning:
          'Text extraction failed temporarily; image cutouts completed and text surcharge was refunded.',
      };
    }
  }

  private async enrichTextBlocks(
    imageBase64: string,
    origRgba: Uint8Array,
    origWidth: number,
    origHeight: number,
    maxBlocks = 12
  ): Promise<GrabbedTextBlock[]> {
    if (!this.deps.openRouterService.isConfigured()) {
      return [];
    }
    const rawBlocks = await this.deps.openRouterService.extractTextBlocks(
      imageBase64,
      maxBlocks
    );
    return rawBlocks.map(b => {
      const bounds = box2dToPixelBounds(b.box2d, origWidth, origHeight);
      const sampled = sampleTextRegionColors(
        origRgba,
        origWidth,
        origHeight,
        bounds
      );
      return {
        text: b.text,
        bounds,
        fontFamily: b.fontFamily,
        fontWeight: b.fontWeight,
        fontStyle: b.fontStyle,
        textAlign: b.textAlign,
        isUppercase: b.isUppercase,
        rotationDeg: b.rotationDeg,
        fill: sampled.fillHex,
        stroke: sampled.strokeHex,
        strokeWidth: sampled.strokeWidth,
        hasShadow: b.hasShadow || sampled.hasShadow,
        confidence: b.confidence,
      };
    });
  }

  private buildCombinedTextMask(
    textBlocks: GrabbedTextBlock[],
    origWidth: number,
    origHeight: number
  ): Uint8Array | null {
    if (textBlocks.length === 0) return null;
    const union = new Uint8Array(origWidth * origHeight);
    let maxFontEstimate = 32;

    for (const tb of textBlocks) {
      drawRectOnMask(union, origWidth, origHeight, tb.bounds);
      const lines = Math.max(1, tb.text.split('\n').length);
      const est = tb.bounds.height / lines;
      if (est > maxFontEstimate) maxFontEstimate = est;
    }

    const dilatePx = Math.max(12, Math.round(0.18 * maxFontEstimate));
    return buildEraserMask(union, origWidth, origHeight, {
      hardenThreshold: 127,
      dilatePx,
      extraBottomRightPx: 8,
    });
  }

  // ===========================================================================
  // TIER 1 & TIER 1+: Quick Decompose + Optional VLM Multi-Object Pass
  // ===========================================================================

  async quickDecompose(
    imageBase64: string,
    options: {
      mode: 'quick' | 'multi-object';
      maxObjects?: number;
      includeText?: boolean;
      userId: string;
    }
  ): Promise<QuickDecomposeResult> {
    const provider = this.getActiveProvider();
    const originalBuf = base64ToBuffer(imageBase64);
    const {
      rgba: originalRgba,
      width: origWidth,
      height: origHeight,
    } = await decodeImageRgba(originalBuf);
    const totalPixels = origWidth * origHeight;
    const providerImageUrl = await this.deps.uploadEphemeralUrl(imageBase64);

    const eraserDilatePx =
      provider === 'fal' && this.deps.falService.isFiboEraser() ? 8 : 12;

    // Optional VLM-guided multi-object pass
    if (options.mode === 'multi-object') {
      const multiResult = await this.tryMultiObjectDecompose(
        imageBase64,
        providerImageUrl,
        originalRgba,
        origWidth,
        origHeight,
        provider,
        eraserDilatePx,
        options.maxObjects ?? 5,
        options.includeText ?? false,
        options.userId
      );
      if (multiResult) {
        return multiResult;
      }
      logger.info(
        '[SmartDecompose] Multi-object pass returned 0 subjects; falling back to quick connected-components mode'
      );
    }

    // Standard Tier 1 Quick Decompose: matting (+ parallel OCR if includeText)
    const [mattingResult, textOutcome] = await Promise.all([
      this.runMatting(
        provider,
        providerImageUrl,
        imageBase64,
        origWidth,
        origHeight
      ),
      options.includeText
        ? this.enrichTextBlocksSafe(
            imageBase64,
            originalRgba,
            origWidth,
            origHeight
          )
        : Promise.resolve({
            blocks: [] as GrabbedTextBlock[],
            textStatus: 'skipped' as const,
            textWarning: undefined,
          }),
    ]);
    const textBlocks = textOutcome.blocks;

    const components = extractConnectedComponents(
      mattingResult.rgba,
      origWidth,
      origHeight,
      {
        alphaThreshold: 30,
        minAreaFraction: 0.004,
        maxComponents: options.maxObjects ?? 8,
        pad: 3,
      }
    );

    // Union foreground mask + optional dilated text mask for 1 shared clean-plate eraser call
    const fgAlpha = extractAlphaChannel(
      mattingResult.rgba,
      origWidth,
      origHeight
    );
    const fgEraseMask = buildEraserMask(fgAlpha, origWidth, origHeight, {
      hardenThreshold: 20,
      dilatePx: eraserDilatePx,
    });
    const textMask = options.includeText
      ? this.buildCombinedTextMask(textBlocks, origWidth, origHeight)
      : null;
    const combinedEraseMask = textMask
      ? unionMasks([fgEraseMask, textMask], totalPixels)
      : fgEraseMask;

    const { bgUrl, cleanPlateStatus, warning } = await this.buildCleanPlate(
      provider,
      providerImageUrl,
      imageBase64,
      originalRgba,
      origWidth,
      origHeight,
      combinedEraseMask,
      options.userId,
      `bg_${Date.now()}`
    );

    // Persist tight-cropped foreground cutouts in parallel
    const layers = await Promise.all(
      components.map(async (comp, idx) => {
        // Use original source RGB with soft matting alpha inside the component crop
        const pngBuf = await encodeRgbaPngBuffer(
          comp.rgbaCrop,
          comp.bounds.width,
          comp.bounds.height
        );
        const url = await this.deps.uploadBuffer(
          pngBuf,
          `cutout_${options.userId}_${Date.now()}_${idx}`,
          'image/png'
        );
        return {
          name:
            components.length === 1
              ? 'Foreground Subject'
              : `Subject ${idx + 1}`,
          imageUrl: url,
          ...(url.startsWith('data:') ? { imageBase64: url } : {}),
          bounds: comp.bounds,
          score: Number(Math.min(1, comp.coverage).toFixed(4)),
          zOrder: components.length - idx,
        };
      })
    );

    return {
      mode: 'quick',
      provider,
      sourceSize: { width: origWidth, height: origHeight },
      background: {
        name:
          cleanPlateStatus === 'clean'
            ? 'Clean Plate Background'
            : 'Original Background',
        imageUrl: bgUrl,
        bounds: { x: 0, y: 0, width: origWidth, height: origHeight },
        cleanPlateStatus,
        ...(warning ? { warning } : {}),
      },
      layers,
      ...(options.includeText
        ? {
            textBlocks,
            textStatus: textOutcome.textStatus,
            ...(textOutcome.textWarning
              ? { textWarning: textOutcome.textWarning }
              : {}),
          }
        : {}),
      pipeline: `${provider}:${mattingResult.model}+connected-components+${cleanPlateStatus}`,
    };
  }

  private async tryMultiObjectDecompose(
    imageBase64: string,
    providerImageUrl: string,
    originalRgba: Uint8Array,
    origWidth: number,
    origHeight: number,
    provider: 'fal' | 'replicate',
    eraserDilatePx: number,
    maxObjects: number,
    includeText: boolean,
    userId: string
  ): Promise<QuickDecomposeResult | null> {
    if (!this.deps.openRouterService.isConfigured()) {
      return null;
    }

    const totalPixels = origWidth * origHeight;
    const [detectedSubjects, textOutcome] = await Promise.all([
      this.deps.openRouterService.detectForegroundSubjects(
        imageBase64,
        maxObjects
      ),
      includeText
        ? this.enrichTextBlocksSafe(
            imageBase64,
            originalRgba,
            origWidth,
            origHeight
          )
        : Promise.resolve({
            blocks: [] as GrabbedTextBlock[],
            textStatus: 'skipped' as const,
            textWarning: undefined,
          }),
    ]);
    const textBlocks = textOutcome.blocks;

    if (detectedSubjects.length === 0) {
      return null;
    }

    const boxes = detectedSubjects.map((s, idx) => ({
      ...s,
      id: `subj_${idx}`,
      pxBox: box2dToPixelBounds(s.box2d, origWidth, origHeight),
    }));

    // Run full soft matting in parallel with instance segmentation
    const [mattingRes, instanceMasks] = await Promise.all([
      this.runMatting(
        provider,
        providerImageUrl,
        imageBase64,
        origWidth,
        origHeight
      ),
      this.segmentMultipleBoxes(
        provider,
        providerImageUrl,
        imageBase64,
        boxes,
        origWidth,
        origHeight
      ),
    ]);

    const softAlpha = extractAlphaChannel(
      mattingRes.rgba,
      origWidth,
      origHeight
    );

    // Intersect each instance mask with soft matting alpha for hair-quality edges
    interface CandidateMask {
      id: string;
      label: string;
      zOrder: number;
      confidence: number;
      mask: Uint8Array;
      area: number;
    }

    const candidates: CandidateMask[] = [];
    for (const item of instanceMasks) {
      const refined = new Uint8Array(totalPixels);
      let area = 0;
      for (let i = 0; i < totalPixels; i++) {
        const inst = item.mask[i] ?? 0;
        if (inst <= 127) continue;
        // Prefer soft matte alpha near edges while keeping instance pixels if matting missed interior prop
        const sa = softAlpha[i] ?? 0;
        const val = sa > 0 ? Math.min(inst, sa) : 0;
        refined[i] = val;
        if (val > 24) area++;
      }
      // Fallback to raw instance mask if matting completely excluded a distinct prop (e.g. background planet)
      const finalMask = area >= totalPixels * 0.002 ? refined : item.mask;
      const finalArea =
        area >= totalPixels * 0.002
          ? area
          : finalMask.reduce((acc, v) => acc + (v > 24 ? 1 : 0), 0);

      if (finalArea < totalPixels * 0.002) continue;

      candidates.push({
        id: item.id,
        label: item.label,
        zOrder: item.zOrder,
        confidence: item.confidence,
        mask: finalMask,
        area: finalArea,
      });
    }

    if (candidates.length === 0) {
      return null;
    }

    // Deduplicate overlapping masks (mask-level IoU > 0.50 or same-label containment > 0.60)
    const deduped: CandidateMask[] = [];
    const sortedByConf = [...candidates].sort(
      (a, b) => b.confidence - a.confidence
    );
    for (const cand of sortedByConf) {
      const dup = deduped.some(existing => {
        const stats = computeMaskIoUAndContainment(cand.mask, existing.mask);
        if (stats.iou > 0.5) return true;
        const sameLabel =
          cand.label.toLowerCase() === existing.label.toLowerCase();
        return (
          sameLabel &&
          (stats.containmentAInB > 0.6 || stats.containmentBInA > 0.6)
        );
      });
      if (!dup) deduped.push(cand);
    }

    // Sort front-to-back with geometric containment override (smaller prop inside larger person -> in front)
    deduped.sort((a, b) => {
      const stats = computeMaskIoUAndContainment(a.mask, b.mask);
      if (stats.containmentAInB > 0.7 && a.area < b.area * 0.6) return -1;
      if (stats.containmentBInA > 0.7 && b.area < a.area * 0.6) return 1;
      return a.zOrder - b.zOrder;
    });

    // Enforce exclusive pixel ownership front-to-back
    const owned = applyExclusiveOwnership(
      deduped.map(d => ({ id: d.id, mask: d.mask })),
      origWidth,
      origHeight
    );

    const claimedUnion = new Uint8Array(totalPixels);
    const layerSpecs: Array<{
      label: string;
      bounds: PixelBounds;
      pngBuf: Buffer;
      score: number;
      zOrder: number;
    }> = [];

    for (let i = 0; i < deduped.length; i++) {
      const meta = deduped[i]!;
      const excl = owned[i]!;
      if (excl.pixelCount < totalPixels * 0.001) continue;

      // Build full RGBA with original RGB + exclusive soft alpha
      const rgbaFull = new Uint8Array(totalPixels * 4);
      for (let p = 0; p < totalPixels; p++) {
        const a = excl.exclusiveMask[p] ?? 0;
        if (a === 0) continue;
        const idx = p * 4;
        rgbaFull[idx] = originalRgba[idx] ?? 0;
        rgbaFull[idx + 1] = originalRgba[idx + 1] ?? 0;
        rgbaFull[idx + 2] = originalRgba[idx + 2] ?? 0;
        rgbaFull[idx + 3] = a;
        if (a > 20) claimedUnion[p] = 255;
      }

      const bounds = computeTightAlphaBounds(
        rgbaFull,
        origWidth,
        origHeight,
        24,
        3
      );
      if (!bounds) continue;

      const pngBuf = await cropRgbaToPngBuffer(
        rgbaFull,
        origWidth,
        origHeight,
        bounds
      );
      layerSpecs.push({
        label: meta.label,
        bounds,
        pngBuf,
        score: Number(Math.min(1, excl.pixelCount / totalPixels).toFixed(4)),
        zOrder: deduped.length - i,
      });
    }

    if (layerSpecs.length === 0) {
      return null;
    }

    // 1 shared clean-plate eraser call (subjects + optional text)
    const fgEraseMask = buildEraserMask(claimedUnion, origWidth, origHeight, {
      hardenThreshold: 20,
      dilatePx: eraserDilatePx,
    });
    const textMask = includeText
      ? this.buildCombinedTextMask(textBlocks, origWidth, origHeight)
      : null;
    const combinedEraseMask = textMask
      ? unionMasks([fgEraseMask, textMask], totalPixels)
      : fgEraseMask;

    const [{ bgUrl, cleanPlateStatus, warning }, layers] = await Promise.all([
      this.buildCleanPlate(
        provider,
        providerImageUrl,
        imageBase64,
        originalRgba,
        origWidth,
        origHeight,
        combinedEraseMask,
        userId,
        `bg_multi_${Date.now()}`
      ),
      Promise.all(
        layerSpecs.map(async (spec, idx) => {
          const url = await this.deps.uploadBuffer(
            spec.pngBuf,
            `multi_${userId}_${Date.now()}_${idx}`,
            'image/png'
          );
          return {
            name: spec.label,
            imageUrl: url,
            ...(url.startsWith('data:') ? { imageBase64: url } : {}),
            bounds: spec.bounds,
            score: spec.score,
            zOrder: spec.zOrder,
          };
        })
      ),
    ]);

    return {
      mode: 'multi-object',
      provider,
      sourceSize: { width: origWidth, height: origHeight },
      background: {
        name:
          cleanPlateStatus === 'clean'
            ? 'Clean Plate Background'
            : 'Original Background',
        imageUrl: bgUrl,
        bounds: { x: 0, y: 0, width: origWidth, height: origHeight },
        cleanPlateStatus,
        ...(warning ? { warning } : {}),
      },
      layers,
      ...(includeText
        ? {
            textBlocks,
            textStatus: textOutcome.textStatus,
            ...(textOutcome.textWarning
              ? { textWarning: textOutcome.textWarning }
              : {}),
          }
        : {}),
      pipeline: `${provider}:vlm-multi-object+${mattingRes.model}+${cleanPlateStatus}`,
    };
  }

  private async segmentMultipleBoxes(
    provider: 'fal' | 'replicate',
    providerImageUrl: string,
    imageBase64: string,
    boxes: Array<{
      id: string;
      label: string;
      confidence: number;
      zOrder: number;
      pxBox: PixelBounds;
    }>,
    origWidth: number,
    origHeight: number
  ): Promise<
    Array<{
      id: string;
      label: string;
      confidence: number;
      zOrder: number;
      mask: Uint8Array;
    }>
  > {
    if (provider === 'fal') {
      try {
        const seg = await this.deps.falService.segmentInteractive(
          providerImageUrl,
          {
            boxes: boxes.map((b, i) => ({
              xMin: b.pxBox.x,
              yMin: b.pxBox.y,
              xMax: b.pxBox.x + b.pxBox.width,
              yMax: b.pxBox.y + b.pxBox.height,
              objectId: i + 1,
            })),
            returnMultipleMasks: true,
          }
        );

        const out: Array<{
          id: string;
          label: string;
          confidence: number;
          zOrder: number;
          mask: Uint8Array;
        }> = [];
        for (let i = 0; i < Math.min(seg.masks.length, boxes.length); i++) {
          const mBuf = await this.deps.fetchImageBuffer(seg.masks[i]!.url);
          const gray = await decodeMaskGrayscale(mBuf, origWidth, origHeight);
          const b = boxes[i]!;
          out.push({
            id: b.id,
            label: b.label,
            confidence: b.confidence,
            zOrder: b.zOrder,
            mask: gray,
          });
        }
        return out;
      } catch (err) {
        logger.warn('[SmartDecompose] fal multi-box SAM failed', {
          error: err instanceof Error ? err.message : String(err),
        });
        return [];
      }
    }

    // Replicate fallback: parallel Grounded-SAM if configured, else box-cropped matting ROI
    const hasGroundedSam = Boolean(
      process.env.REPLICATE_MODEL_GROUNDED_SAM ||
        process.env.REPLICATE_MODEL_SAM3
    );

    const results = await Promise.allSettled(
      boxes.map(async b => {
        if (hasGroundedSam) {
          const seg = await this.deps.replicateService.segmentWithGroundedSam(
            providerImageUrl.startsWith('http')
              ? providerImageUrl
              : imageBase64,
            b.label
          );
          const mBuf = await this.deps.fetchImageBuffer(seg.maskUrl);
          const mask = await decodeMaskGrayscale(mBuf, origWidth, origHeight);
          return {
            id: b.id,
            label: b.label,
            confidence: b.confidence,
            zOrder: b.zOrder,
            mask,
          };
        }

        // Box-clipped ROI matting fallback (works out of the box with bria/remove-background!)
        const roi = computeRoiBox(
          { box: b.pxBox },
          origWidth,
          origHeight,
          1.2,
          128
        );
        const roiBuf = await sharp(base64ToBuffer(imageBase64))
          .extract({
            left: roi.x,
            top: roi.y,
            width: roi.width,
            height: roi.height,
          })
          .png({ compressionLevel: 6, palette: false })
          .toBuffer();
        const roiUrl = await this.deps.replicateService.removeBackground(
          bufferToDataUrl(roiBuf, 'image/png')
        );
        const mattedBuf = await this.deps.fetchImageBuffer(roiUrl);
        const roiMask = await decodeMaskGrayscale(
          mattedBuf,
          roi.width,
          roi.height
        );

        const fullMask = new Uint8Array(origWidth * origHeight);
        for (let y = 0; y < roi.height; y++) {
          for (let x = 0; x < roi.width; x++) {
            fullMask[(roi.y + y) * origWidth + (roi.x + x)] =
              roiMask[y * roi.width + x] ?? 0;
          }
        }
        return {
          id: b.id,
          label: b.label,
          confidence: b.confidence,
          zOrder: b.zOrder,
          mask: fullMask,
        };
      })
    );

    return results
      .filter(
        (
          r
        ): r is PromiseFulfilledResult<{
          id: string;
          label: string;
          confidence: number;
          zOrder: number;
          mask: Uint8Array;
        }> => r.status === 'fulfilled'
      )
      .map(r => r.value);
  }

  private async buildCleanPlate(
    provider: 'fal' | 'replicate',
    providerImageUrl: string,
    imageBase64: string,
    originalRgba: Uint8Array,
    origWidth: number,
    origHeight: number,
    eraseMask: Uint8Array,
    userId: string,
    tag: string
  ): Promise<{
    bgUrl: string;
    cleanPlateStatus: 'clean' | 'fallback';
    warning?: string;
  }> {
    try {
      const maskPng = await encodeBinaryMaskPng(
        eraseMask,
        origWidth,
        origHeight
      );
      const erased = await this.runEraser(
        provider,
        providerImageUrl,
        imageBase64,
        maskPng,
        origWidth,
        origHeight,
        { preserveAlpha: false }
      );
      const jpegBuf = await encodeOpaqueJpegBuffer(
        erased.rgba,
        origWidth,
        origHeight,
        92
      );
      const bgUrl = await this.deps.uploadBuffer(
        jpegBuf,
        `${tag}_${userId}`,
        'image/jpeg'
      );
      return { bgUrl, cleanPlateStatus: 'clean' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(
        '[SmartDecompose] Clean-plate erasure failed, falling back to original background',
        { error: msg }
      );
      const fallbackBuf = await encodeOpaqueJpegBuffer(
        originalRgba,
        origWidth,
        origHeight,
        92
      );
      const bgUrl = await this.deps.uploadBuffer(
        fallbackBuf,
        `${tag}_fb_${userId}`,
        'image/jpeg'
      );
      return {
        bgUrl,
        cleanPlateStatus: 'fallback',
        warning:
          'Clean-plate background erasure was unavailable; kept original background behind cutouts.',
      };
    }
  }

  // ===========================================================================
  // TIER 2: Targeted / Recursive Sub-Grab (Magic Grab)
  // ===========================================================================

  async magicGrab(
    imageBase64: string,
    options: {
      clicks?: Array<{ x: number; y: number; label: 0 | 1 }>;
      box?: PixelBounds;
      prompt?: string;
      eraseFromSource?: boolean;
      userId: string;
    }
  ): Promise<MagicGrabResult> {
    const provider = this.getActiveProvider();
    const originalBuf = base64ToBuffer(imageBase64);
    const {
      rgba: originalRgba,
      width: origWidth,
      height: origHeight,
    } = await decodeImageRgba(originalBuf);
    const totalPixels = origWidth * origHeight;
    const sourceHasAlpha = hasMeaningfulAlpha(
      originalRgba,
      origWidth,
      origHeight
    );
    const sourceAlpha = extractAlphaChannel(
      originalRgba,
      origWidth,
      origHeight
    );

    const hasSpatial =
      (options.clicks && options.clicks.length > 0) ||
      Boolean(options.box && options.box.width > 0 && options.box.height > 0);

    const roi = hasSpatial
      ? computeRoiBox(
          {
            ...(options.clicks ? { clicks: options.clicks } : {}),
            ...(options.box ? { box: options.box } : {}),
          },
          origWidth,
          origHeight,
          2.0,
          256
        )
      : { x: 0, y: 0, width: origWidth, height: origHeight };

    // Crop ROI PNG for sharp high-res small-object segmentation
    const roiPngBuf = await cropRgbaToPngBuffer(
      originalRgba,
      origWidth,
      origHeight,
      roi
    );
    const roiDataUrl = bufferToDataUrl(roiPngBuf, 'image/png');
    const roiProviderUrl = await this.deps.uploadEphemeralUrl(roiDataUrl);

    const localPoints = options.clicks?.map(c => ({
      x: Math.max(0, Math.min(roi.width - 1, Math.round(c.x - roi.x))),
      y: Math.max(0, Math.min(roi.height - 1, Math.round(c.y - roi.y))),
      label: c.label,
    }));
    const localBox = options.box
      ? {
          xMin: Math.max(0, Math.round(options.box.x - roi.x)),
          yMin: Math.max(0, Math.round(options.box.y - roi.y)),
          xMax: Math.min(
            roi.width,
            Math.round(options.box.x + options.box.width - roi.x)
          ),
          yMax: Math.min(
            roi.height,
            Math.round(options.box.y + options.box.height - roi.y)
          ),
        }
      : undefined;

    let roiMask: Uint8Array | null = null;
    if (provider === 'fal') {
      const seg = await this.deps.falService.segmentInteractive(
        roiProviderUrl,
        {
          ...(localPoints ? { points: localPoints } : {}),
          ...(localBox ? { boxes: [localBox] } : {}),
          ...(options.prompt ? { prompt: options.prompt } : {}),
        }
      );
      const mBuf = await this.deps.fetchImageBuffer(seg.masks[0]!.url);
      roiMask = await decodeMaskGrayscale(mBuf, roi.width, roi.height);
    } else {
      roiMask = await this.segmentRoiWithReplicate(
        roiDataUrl,
        roiProviderUrl,
        roi.width,
        roi.height,
        {
          ...(localPoints ? { points: localPoints } : {}),
          ...(localBox ? { box: localBox } : {}),
          ...(options.prompt ? { prompt: options.prompt } : {}),
        }
      );
    }

    if (!roiMask) {
      throw new Error('Could not isolate the selected object.');
    }

    // Map ROI mask back into full source pixel space & intersect parent alpha if transparent
    const fullMask = new Uint8Array(totalPixels);
    const childRgbaFull = new Uint8Array(totalPixels * 4);
    let grabbedPixels = 0;

    for (let y = 0; y < roi.height; y++) {
      for (let x = 0; x < roi.width; x++) {
        const dstP = (roi.y + y) * origWidth + (roi.x + x);
        let mVal = roiMask[y * roi.width + x] ?? 0;
        if (sourceHasAlpha) {
          mVal = Math.min(mVal, sourceAlpha[dstP] ?? 0);
        }
        fullMask[dstP] = mVal;
        if (mVal > 0) {
          const idx = dstP * 4;
          childRgbaFull[idx] = originalRgba[idx] ?? 0;
          childRgbaFull[idx + 1] = originalRgba[idx + 1] ?? 0;
          childRgbaFull[idx + 2] = originalRgba[idx + 2] ?? 0;
          childRgbaFull[idx + 3] = mVal;
          if (mVal > 24) grabbedPixels++;
        }
      }
    }

    const bounds = computeTightAlphaBounds(
      childRgbaFull,
      origWidth,
      origHeight,
      24,
      3
    );
    if (!bounds || grabbedPixels < 4) {
      throw new Error('Selected region did not contain a visible object.');
    }

    const childPng = await cropRgbaToPngBuffer(
      childRgbaFull,
      origWidth,
      origHeight,
      bounds
    );
    const childUrl = await this.deps.uploadBuffer(
      childPng,
      `grab_${options.userId}_${Date.now()}`,
      'image/png'
    );

    const eraseFromSource = options.eraseFromSource !== false;
    let updatedSourceImageUrl: string | undefined;
    let cleanPlateStatus: 'clean' | 'fallback' | 'skipped' = 'skipped';
    let warning: string | undefined;

    if (eraseFromSource) {
      try {
        const fullProviderUrl = await this.deps.uploadEphemeralUrl(imageBase64);
        const protruding =
          sourceHasAlpha &&
          isProtrudingMask(fullMask, sourceAlpha, origWidth, origHeight, 0.2);

        const eraseMask = buildEraserMask(fullMask, origWidth, origHeight, {
          hardenThreshold: 20,
          dilatePx: sourceHasAlpha ? 8 : 12,
          ...(sourceHasAlpha && !protruding
            ? { intersectAlpha: sourceAlpha }
            : {}),
        });
        const maskPng = await encodeBinaryMaskPng(
          eraseMask,
          origWidth,
          origHeight
        );

        const erased = await this.runEraser(
          provider,
          fullProviderUrl,
          imageBase64,
          maskPng,
          origWidth,
          origHeight,
          { preserveAlpha: sourceHasAlpha }
        );

        let finalSourceRgba = erased.rgba;
        if (sourceHasAlpha) {
          // Deterministically enforce parent alpha so transparent air never fills in
          const exteriorSubtract = protruding
            ? hardenMask(fullMask, 127)
            : undefined;
          finalSourceRgba = restoreSourceAlpha(
            erased.rgba,
            sourceAlpha,
            origWidth,
            origHeight,
            exteriorSubtract
          );
        }

        const updatedBuf = sourceHasAlpha
          ? await encodeRgbaPngBuffer(finalSourceRgba, origWidth, origHeight)
          : await encodeOpaqueJpegBuffer(
              finalSourceRgba,
              origWidth,
              origHeight,
              92
            );
        updatedSourceImageUrl = await this.deps.uploadBuffer(
          updatedBuf,
          `grab_src_${options.userId}_${Date.now()}`,
          sourceHasAlpha ? 'image/png' : 'image/jpeg'
        );
        cleanPlateStatus = 'clean';
      } catch (err) {
        cleanPlateStatus = 'fallback';
        warning =
          'Object was extracted, but erasing it from the source layer failed.';
        logger.warn('[SmartDecompose] Magic Grab source erase failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      provider,
      sourceSize: { width: origWidth, height: origHeight },
      grabbedLayer: {
        name: options.prompt?.trim()
          ? `Grab: ${options.prompt.trim().slice(0, 28)}`
          : 'Grabbed Object',
        imageUrl: childUrl,
        ...(childUrl.startsWith('data:') ? { imageBase64: childUrl } : {}),
        bounds,
        score: Number(Math.min(1, grabbedPixels / totalPixels).toFixed(4)),
        zOrder: 1,
      },
      ...(updatedSourceImageUrl ? { updatedSourceImageUrl } : {}),
      cleanPlateStatus,
      ...(warning ? { warning } : {}),
    };
  }

  private async segmentRoiWithReplicate(
    roiDataUrl: string,
    roiProviderUrl: string,
    roiW: number,
    roiH: number,
    params: {
      points?: Array<{ x: number; y: number; label: 0 | 1 }>;
      box?: { xMin: number; yMin: number; xMax: number; yMax: number };
      prompt?: string;
    }
  ): Promise<Uint8Array | null> {
    // 1. Prompt-based path via Grounded-SAM/SAM3 if configured
    if (
      params.prompt &&
      (process.env.REPLICATE_MODEL_GROUNDED_SAM ||
        process.env.REPLICATE_MODEL_SAM3)
    ) {
      const seg = await this.deps.replicateService.segmentWithGroundedSam(
        roiProviderUrl.startsWith('http') ? roiProviderUrl : roiDataUrl,
        params.prompt
      );
      const buf = await this.deps.fetchImageBuffer(seg.maskUrl);
      return decodeMaskGrayscale(buf, roiW, roiH);
    }

    // 2. Point-based hit-testing over SAM 2 auto masks (works with official meta/sam-2)
    if (params.points && params.points.length > 0) {
      try {
        const auto = await this.deps.replicateService.segment(roiDataUrl, {
          pointsPerSide: 24,
          predIouThresh: 0.8,
          stabilityScoreThresh: 0.82,
        });
        const posPts = params.points.filter(p => p.label === 1);
        const negPts = params.points.filter(p => p.label === 0);

        let bestMask: Uint8Array | null = null;
        let bestScore = -Infinity;

        for (const m of auto.masks.slice(0, 12)) {
          const buf = await this.deps.fetchImageBuffer(m.url);
          const gray = await decodeMaskGrayscale(buf, roiW, roiH);

          let posHits = 0;
          for (const p of posPts) {
            if ((gray[p.y * roiW + p.x] ?? 0) > 127) posHits++;
          }
          if (posHits === 0) continue;

          let negHits = 0;
          for (const n of negPts) {
            if ((gray[n.y * roiW + n.x] ?? 0) > 127) negHits++;
          }

          let area = 0;
          for (let i = 0; i < gray.length; i++) {
            if ((gray[i] ?? 0) > 127) area++;
          }

          // Prefer masks hitting all positive clicks, avoiding negative clicks, and tightest area
          const score =
            posHits * 10 - negHits * 15 - area / Math.max(1, roiW * roiH);
          if (score > bestScore) {
            bestScore = score;
            bestMask = gray;
          }
        }
        if (bestMask) return bestMask;
      } catch (err) {
        logger.warn('[SmartDecompose] Replicate SAM2 ROI hit-test failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // 3. Final fallback: ROI foreground matting via bria/remove-background
    const mattedUrl =
      await this.deps.replicateService.removeBackground(roiDataUrl);
    const mattedBuf = await this.deps.fetchImageBuffer(mattedUrl);
    return decodeMaskGrayscale(mattedBuf, roiW, roiH);
  }

  // ===========================================================================
  // TIER 3: Grab Text (OCR -> Native PR #38 TextLayer + Clean-Plate Text Erase)
  // ===========================================================================

  async grabText(
    imageBase64: string,
    options: {
      eraseFromSource?: boolean;
      maxBlocks?: number;
      userId: string;
    }
  ): Promise<GrabTextResult> {
    const originalBuf = base64ToBuffer(imageBase64);
    const {
      rgba: originalRgba,
      width: origWidth,
      height: origHeight,
    } = await decodeImageRgba(originalBuf);
    const sourceHasAlpha = hasMeaningfulAlpha(
      originalRgba,
      origWidth,
      origHeight
    );

    const textBlocks = await this.enrichTextBlocks(
      imageBase64,
      originalRgba,
      origWidth,
      origHeight,
      options.maxBlocks ?? 12
    );

    const eraseFromSource = options.eraseFromSource !== false;
    const canErase =
      this.deps.falService.isConfigured() ||
      this.deps.replicateService.isConfigured();

    if (!eraseFromSource || textBlocks.length === 0 || !canErase) {
      return {
        provider: 'openrouter',
        sourceSize: { width: origWidth, height: origHeight },
        textBlocks,
        cleanPlateStatus: 'skipped',
      };
    }

    const provider = this.getActiveProvider();
    try {
      const textMask = this.buildCombinedTextMask(
        textBlocks,
        origWidth,
        origHeight
      )!;
      const maskPng = await encodeBinaryMaskPng(
        textMask,
        origWidth,
        origHeight
      );
      const providerImageUrl = await this.deps.uploadEphemeralUrl(imageBase64);
      const erased = await this.runEraser(
        provider,
        providerImageUrl,
        imageBase64,
        maskPng,
        origWidth,
        origHeight,
        { preserveAlpha: sourceHasAlpha }
      );

      let finalRgba = erased.rgba;
      if (sourceHasAlpha) {
        const srcAlpha = extractAlphaChannel(
          originalRgba,
          origWidth,
          origHeight
        );
        finalRgba = restoreSourceAlpha(
          erased.rgba,
          srcAlpha,
          origWidth,
          origHeight
        );
      }

      const outBuf = sourceHasAlpha
        ? await encodeRgbaPngBuffer(finalRgba, origWidth, origHeight)
        : await encodeOpaqueJpegBuffer(finalRgba, origWidth, origHeight, 92);
      const updatedSourceImageUrl = await this.deps.uploadBuffer(
        outBuf,
        `grab_text_src_${options.userId}_${Date.now()}`,
        sourceHasAlpha ? 'image/png' : 'image/jpeg'
      );

      return {
        provider,
        sourceSize: { width: origWidth, height: origHeight },
        textBlocks,
        updatedSourceImageUrl,
        cleanPlateStatus: 'clean',
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn('[SmartDecompose] Grab Text clean-plate erase failed', {
        error: msg,
      });
      return {
        provider,
        sourceSize: { width: origWidth, height: origHeight },
        textBlocks,
        cleanPlateStatus: 'fallback',
        warning:
          'Text blocks were extracted, but erasing baked text from the image failed.',
      };
    }
  }
}

export const smartDecomposeService = new SmartDecomposeService();
