/**
 * Surgical Edit Service (Dogfood Completion PR).
 *
 * - Deterministic canvas scopes (`text`, `scrim`, `logo`, `screenshot`, `callout`):
 *   mutate `parameters.canvasDocument` directly + re-composite preview PNG via
 *   @resvg/resvg-js + Sharp at **0 image credits** and zero grain frying.
 * - Edit-clean pixel scopes (`expression`, `bg`, `relight`):
 *   route strictly to the edit-clean inpaint model tier (`MAI-Image 2.7 Flash` /
 *   `Seedream 5.5` / `Nano Banana 3`), deduct credits upfront, refund on error,
 *   watermark base plate for free-tier users before embedding in `canvasDocument`,
 *   and preserve all overlay layers intact.
 */

import crypto from 'crypto';
import type { Prisma } from '@prisma/client';
import { v4 as uuidv4 } from 'uuid';
import { getPrisma } from '../../utils/prisma-factory';
import { logger } from '../../utils/logger';
import { safeFetchBuffer } from '../../utils/safe-fetch.util';
import { CacheService } from '../../services/cache.service';
import { bumpUserProjectCacheVersion } from '../project/project-cache.util';
import {
  getBalance,
  type CreditDeductionReceipt,
} from '../credit/credit.service';
import { getCurrentSubscription } from '../subscription/subscription.service';
import { isPaidSubscriptionActive } from '../subscription/subscription.config';
import { getStorageService } from '../storage';
import {
  getCreditCostForTier,
  resolveModelFromTier,
  validateModelTier,
  type ModelTierId,
} from './model-tiers.config';
import { openRouterService } from './thumbnail.shared';
import {
  detectImageMimeFromBuffer,
  isAllowedRedirectImageUrl,
  isDataUri,
  normalizeThumbnailImageUrl,
  parseAndValidateInlineImage,
} from './thumbnail-image.util';
import { buildStudioPath, buildStudioUrl } from '../../utils/studio-url.util';
import { watermarkImageUrls } from './watermark.service';
import {
  chargeCreditsWithIdempotency,
  completeIdempotencyWithRetry,
  getSharedApiIdempotencyStore,
  normalizeIdempotencyKey,
  refundFullWithIdempotency,
  releaseIdempotencyClaimWithRetry,
  settlePendingRefund,
  startIdempotencyHeartbeat,
  type ApiIdempotencyStore,
  type IdempotencyScope,
} from './thumbnail-idempotency.service';
import {
  AssetValidationError,
  sanitizeAndRasterizeUploadedAsset,
} from './youtube-inspire.util';
import {
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  TEXT_PRESET_STYLES,
  clampRectOutOfDurationCorner,
  computeLogoBox,
  computeScreenshotBox,
  makeBaseLayerFields,
  reflowOverlaySiblings,
  renderLayeredPreviewPng,
  sanitizeFaceBoxList,
  scrimSpecForLane,
  textBoxForLane,
  type BoxRect,
} from './thumbnail-layered-compositor.service';
import { checkScreenshotLegibilityWarning } from './thumbnail-variant-generation.service';
import type {
  PlannedBet,
  TextLane,
  TextPresetId,
} from './thumbnail-planner.service';
import { stripNulBytes, type CanvasDocument } from './types';

export type DeterministicEditScope =
  | 'text'
  | 'scrim'
  | 'logo'
  | 'screenshot'
  | 'callout';
export type PixelEditScope = 'expression' | 'bg' | 'relight';
export type SurgicalEditScope = DeterministicEditScope | PixelEditScope;

export type CalloutStyleId =
  | 'arrow-bold'
  | 'circle-highlight'
  | 'strikethrough'
  | 'marker-box';

export interface SurgicalEditInput {
  scope?: unknown;
  text?: unknown;
  preset?: unknown;
  lane?: unknown;
  scrimOpacity?: unknown;
  scrimDirection?: unknown;
  scrimColor?: unknown;
  asset?: unknown;
  remove?: unknown;
  calloutStyle?: unknown;
  color?: unknown;
  x?: unknown;
  y?: unknown;
  width?: unknown;
  height?: unknown;
  prompt?: unknown;
  tier?: unknown;
}

export interface ValidatedSurgicalEdit {
  scope: SurgicalEditScope;
  text?: string | undefined;
  preset?: TextPresetId | undefined;
  lane?: TextLane | undefined;
  scrimOpacity?: number | undefined;
  scrimDirection?: 'left' | 'right' | 'top' | 'bottom' | undefined;
  scrimColor?: string | undefined;
  asset?: string | undefined;
  remove?: boolean | undefined;
  calloutStyle?: CalloutStyleId | undefined;
  color?: string | undefined;
  x?: number | undefined;
  y?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  prompt?: string | undefined;
  tier: ModelTierId;
}

export interface SurgicalEditResult {
  statusCode: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

export interface SurgicalEditDeps {
  editBasePlate?: (params: {
    basePlateDataUri: string;
    prompt: string;
    model: string;
    tier: ModelTierId;
  }) => Promise<string>;
  renderPreview?: typeof renderLayeredPreviewPng;
  detectFaces?: (
    imageBase64: string
  ) => Promise<BoxRect[] | { ok: boolean; faces: BoxRect[] }>;
  idempotencyKey?: string;
  idempotencyKeyPresent?: boolean;
  idempotencyStore?: ApiIdempotencyStore<SurgicalEditResult>;
}

const SURGICAL_EDIT_ROUTE = 'POST:/api/thumbnails/:id/surgical-edit';
const SUPPORTED_LAYER_IDS = new Set<string>([
  'bg-plate',
  'adaptive-scrim',
  'screenshot-card',
  'brand-logo',
  'callout-shape',
  'headline-text',
]);

function buildSurgicalRequestHash(
  thumbnailId: string,
  validated: ValidatedSurgicalEdit
): string {
  const canonical = JSON.stringify({
    thumbnailId,
    scope: validated.scope,
    tier: validated.tier,
    ...(validated.remove ? { remove: true } : {}),
    ...(validated.text !== undefined ? { text: validated.text } : {}),
    ...(validated.preset !== undefined ? { preset: validated.preset } : {}),
    ...(validated.lane !== undefined ? { lane: validated.lane } : {}),
    ...(validated.scrimOpacity !== undefined
      ? { scrimOpacity: validated.scrimOpacity }
      : {}),
    ...(validated.scrimDirection !== undefined
      ? { scrimDirection: validated.scrimDirection }
      : {}),
    ...(validated.scrimColor !== undefined
      ? { scrimColor: validated.scrimColor }
      : {}),
    ...(validated.asset !== undefined
      ? {
          assetHash: crypto
            .createHash('sha256')
            .update(validated.asset)
            .digest('hex'),
        }
      : {}),
    ...(validated.calloutStyle !== undefined
      ? { calloutStyle: validated.calloutStyle }
      : {}),
    ...(validated.color !== undefined ? { color: validated.color } : {}),
    ...(validated.x !== undefined ? { x: validated.x } : {}),
    ...(validated.y !== undefined ? { y: validated.y } : {}),
    ...(validated.width !== undefined ? { width: validated.width } : {}),
    ...(validated.height !== undefined ? { height: validated.height } : {}),
    ...(validated.prompt !== undefined ? { prompt: validated.prompt } : {}),
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function resolveSourceUrl(
  displayImageUrl: string | null | undefined,
  imageUrl: string
): string {
  return displayImageUrl && !displayImageUrl.startsWith('/api/thumbnails/')
    ? displayImageUrl
    : imageUrl;
}

function hasNonDefaultStudioEdits(edits: unknown): boolean {
  if (!edits || typeof edits !== 'object' || Array.isArray(edits)) {
    return false;
  }
  for (const val of Object.values(edits as Record<string, unknown>)) {
    if (val === undefined || val === null || val === false || val === '') {
      continue;
    }
    if (typeof val === 'number' && val === 0) continue;
    if (typeof val === 'string' && val.toLowerCase() === 'none') continue;
    if (typeof val === 'object' && !Array.isArray(val)) {
      if (hasNonDefaultStudioEdits(val)) return true;
      continue;
    }
    if (Array.isArray(val) && val.length === 0) continue;
    return true;
  }
  return false;
}

function findUnsupportedLayers(
  existingParams: Record<string, unknown>
): string[] {
  const unsupported: string[] = [];
  const rawDoc = existingParams.canvasDocument;
  if (
    rawDoc &&
    typeof rawDoc === 'object' &&
    Array.isArray((rawDoc as { layers?: unknown }).layers)
  ) {
    for (const layer of (rawDoc as { layers: unknown[] }).layers) {
      if (!layer || typeof layer !== 'object') continue;
      const rec = layer as { id?: unknown; visible?: unknown };
      if (rec.visible === false) continue;
      const id = typeof rec.id === 'string' ? rec.id : '(unnamed)';
      if (!SUPPORTED_LAYER_IDS.has(id)) {
        unsupported.push(id);
      }
    }
  }
  if (hasNonDefaultStudioEdits(existingParams.edits)) {
    unsupported.push('parameters.edits');
  }
  return unsupported;
}

const DETERMINISTIC_SCOPES = new Set<string>([
  'text',
  'scrim',
  'logo',
  'screenshot',
  'callout',
]);
const PIXEL_SCOPES = new Set<string>(['expression', 'bg', 'relight']);
const VALID_PRESETS = new Set<string>([
  'beast',
  'fire',
  'neon',
  'clean',
  'marker',
]);
const VALID_LANES = new Set<string>([
  'left-third',
  'right-third',
  'top-band',
  'bottom-band',
]);
const VALID_DIRECTIONS = new Set<string>(['left', 'right', 'top', 'bottom']);
const VALID_CALLOUTS = new Set<string>([
  'arrow-bold',
  'circle-highlight',
  'strikethrough',
  'marker-box',
]);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const MAX_FETCH_BYTES = 25 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;

function errRes(
  statusCode: number,
  code: string,
  error: string
): SurgicalEditResult {
  return { statusCode, body: { code, error } };
}

function isPixelScope(scope: SurgicalEditScope): scope is PixelEditScope {
  return PIXEL_SCOPES.has(scope);
}

function parseOptionalNorm(
  raw: unknown,
  field: string
): { value?: number | undefined; error?: string } {
  if (raw === undefined) return {};
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    return { error: `${field} must be a number between 0 and 1` };
  }
  return { value: n };
}

export function validateSurgicalEditInput(
  raw: SurgicalEditInput
): ValidatedSurgicalEdit | SurgicalEditResult {
  const scopeRaw =
    typeof raw.scope === 'string' ? raw.scope.trim().toLowerCase() : '';
  if (!DETERMINISTIC_SCOPES.has(scopeRaw) && !PIXEL_SCOPES.has(scopeRaw)) {
    return errRes(
      400,
      'INVALID_SCOPE',
      'scope must be one of: text, scrim, logo, screenshot, callout, expression, bg, relight'
    );
  }
  const scope = scopeRaw as SurgicalEditScope;

  const tierCheck = validateModelTier(raw.tier, 'inpaint');
  if (!tierCheck.ok) {
    return errRes(400, tierCheck.code, tierCheck.error);
  }
  const tier = tierCheck.tier;

  const remove = raw.remove === true;

  if (scope === 'text') {
    const text = typeof raw.text === 'string' ? raw.text.trim() : undefined;
    if (text !== undefined && (text.length === 0 || text.length > 80)) {
      return errRes(
        400,
        'INVALID_TEXT',
        'text must be between 1 and 80 characters'
      );
    }
    const presetRaw =
      raw.preset !== undefined ? String(raw.preset).toLowerCase() : undefined;
    if (presetRaw !== undefined && !VALID_PRESETS.has(presetRaw)) {
      return errRes(
        400,
        'INVALID_PRESET',
        'preset must be one of: beast, fire, neon, clean, marker'
      );
    }
    const laneRaw =
      raw.lane !== undefined ? String(raw.lane).toLowerCase() : undefined;
    if (laneRaw !== undefined && !VALID_LANES.has(laneRaw)) {
      return errRes(
        400,
        'INVALID_LANE',
        'lane must be one of: left-third, right-third, top-band, bottom-band'
      );
    }
    if (
      !remove &&
      text === undefined &&
      presetRaw === undefined &&
      laneRaw === undefined
    ) {
      return errRes(
        400,
        'INVALID_EDIT',
        'text scope requires text, preset, lane, or remove: true'
      );
    }
    return {
      scope,
      tier,
      remove,
      text,
      preset: presetRaw as TextPresetId | undefined,
      lane: laneRaw as TextLane | undefined,
    };
  }

  if (scope === 'scrim') {
    const opacityCheck = parseOptionalNorm(raw.scrimOpacity, 'scrimOpacity');
    if (opacityCheck.error)
      return errRes(400, 'INVALID_SCRIM', opacityCheck.error);
    const dirRaw =
      raw.scrimDirection !== undefined
        ? String(raw.scrimDirection).toLowerCase()
        : undefined;
    if (dirRaw !== undefined && !VALID_DIRECTIONS.has(dirRaw)) {
      return errRes(
        400,
        'INVALID_SCRIM',
        'scrimDirection must be left, right, top, or bottom'
      );
    }
    const scrimColor =
      typeof raw.scrimColor === 'string' ? raw.scrimColor.trim() : undefined;
    if (scrimColor !== undefined && !HEX_COLOR_RE.test(scrimColor)) {
      return errRes(
        400,
        'INVALID_SCRIM',
        'scrimColor must be a #RRGGBB hex string'
      );
    }
    if (
      !remove &&
      opacityCheck.value === undefined &&
      dirRaw === undefined &&
      scrimColor === undefined
    ) {
      return errRes(
        400,
        'INVALID_EDIT',
        'scrim scope requires scrimOpacity, scrimDirection, scrimColor, or remove: true'
      );
    }
    return {
      scope,
      tier,
      remove,
      scrimOpacity: opacityCheck.value,
      scrimDirection: dirRaw as 'left' | 'right' | 'top' | 'bottom' | undefined,
      scrimColor,
    };
  }

  if (scope === 'logo' || scope === 'screenshot') {
    const asset = typeof raw.asset === 'string' ? raw.asset.trim() : undefined;
    if (!remove && !asset) {
      return errRes(
        400,
        'INVALID_ASSETS',
        `${scope} scope requires asset data URI or remove: true`
      );
    }
    return { scope, tier, remove, asset };
  }

  if (scope === 'callout') {
    const styleRaw =
      raw.calloutStyle !== undefined
        ? String(raw.calloutStyle).toLowerCase()
        : undefined;
    if (styleRaw !== undefined && !VALID_CALLOUTS.has(styleRaw)) {
      return errRes(
        400,
        'INVALID_CALLOUT',
        'calloutStyle must be arrow-bold, circle-highlight, strikethrough, or marker-box'
      );
    }
    const color = typeof raw.color === 'string' ? raw.color.trim() : undefined;
    if (color !== undefined && !HEX_COLOR_RE.test(color)) {
      return errRes(
        400,
        'INVALID_CALLOUT',
        'color must be a #RRGGBB hex string'
      );
    }
    const xCheck = parseOptionalNorm(raw.x, 'x');
    const yCheck = parseOptionalNorm(raw.y, 'y');
    const wCheck = parseOptionalNorm(raw.width, 'width');
    const hCheck = parseOptionalNorm(raw.height, 'height');
    const coordErr =
      xCheck.error || yCheck.error || wCheck.error || hCheck.error;
    if (coordErr) return errRes(400, 'INVALID_CALLOUT', coordErr);
    if (!remove && !styleRaw) {
      return errRes(
        400,
        'INVALID_EDIT',
        'callout scope requires calloutStyle or remove: true'
      );
    }
    return {
      scope,
      tier,
      remove,
      calloutStyle: styleRaw as CalloutStyleId | undefined,
      color,
      x: xCheck.value,
      y: yCheck.value,
      width: wCheck.value,
      height: hCheck.value,
    };
  }

  // Pixel scopes: expression | bg | relight
  const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
  if (prompt.length === 0 || prompt.length > 500) {
    return errRes(
      400,
      'INVALID_PROMPT',
      `${scope} scope requires a prompt between 1 and 500 characters`
    );
  }
  return { scope, tier, prompt };
}

async function resolveBuffer(src: string | undefined): Promise<Buffer | null> {
  if (!src) return null;
  if (isDataUri(src)) {
    const parsed = parseAndValidateInlineImage(src);
    if (parsed) return parsed.buffer;
    const body = src.includes(',') ? src.slice(src.indexOf(',') + 1) : src;
    return Buffer.from(body, 'base64');
  }
  if (isAllowedRedirectImageUrl(src)) {
    return safeFetchBuffer(src, {
      maxBytes: MAX_FETCH_BYTES,
      timeoutMs: FETCH_TIMEOUT_MS,
      maxRedirects: 2,
    });
  }
  return null;
}

async function uploadImageBuffer(
  buffer: Buffer,
  fileName: string,
  inlineFallback: string
): Promise<{ imageUrl: string; publicId?: string }> {
  const storage = getStorageService();
  try {
    const available =
      typeof storage.isAvailable === 'function'
        ? await storage.isAvailable()
        : true;
    if (!available) return { imageUrl: inlineFallback };
    const uploaded = await storage.uploadThumbnail(buffer, {
      folder: 'thumpiks/thumbnails',
      tags: ['surgical-edit'],
      publicId: fileName,
    });
    return {
      imageUrl: uploaded.secureUrl,
      ...(uploaded.publicId ? { publicId: uploaded.publicId } : {}),
    };
  } catch (err) {
    logger.warn('Surgical edit upload failed; keeping inline fallback', {
      fileName,
      error: err instanceof Error ? err.message : String(err),
    });
    return { imageUrl: inlineFallback };
  }
}

async function deleteStorageAssetsBestEffort(
  publicIds: Array<string | undefined>
): Promise<void> {
  const unique = Array.from(
    new Set(
      publicIds.filter((id): id is string => Boolean(id && id.length > 0))
    )
  );
  if (unique.length === 0) return;
  const storage = getStorageService();
  await Promise.allSettled(
    unique.map(id => storage.delete(id).catch(() => {}))
  );
}

function buildSurgicalPixelPrompt(
  scope: PixelEditScope,
  userPrompt: string
): string {
  const base = userPrompt.trim();
  const textFree =
    'No text, no letters, no numbers, no readable UI labels, no captions, no watermark.';
  if (scope === 'expression') {
    return `Surgical edit: change ONLY the subject's facial expression to "${base}". Keep exact facial identity, hair, clothing, lighting, background, and composition unchanged. ${textFree}`;
  }
  if (scope === 'bg') {
    return `Surgical edit: replace or refine ONLY the background scene to "${base}". Keep the foreground subject, pose, face, and framing completely intact with natural edge blending. ${textFree}`;
  }
  return `Surgical edit: adjust ONLY the lighting and color grade to "${base}" (key light, rim light, atmosphere). Preserve the exact subject, face, clothing, objects, and composition. ${textFree}`;
}

function ensureCanvasDocument(
  existing: unknown,
  fallbackImageUrl: string
): CanvasDocument {
  if (
    existing &&
    typeof existing === 'object' &&
    Array.isArray((existing as { layers?: unknown }).layers) &&
    Array.isArray((existing as { layerOrder?: unknown }).layerOrder)
  ) {
    const doc = existing as CanvasDocument;
    return {
      schemaVersion: doc.schemaVersion || 1,
      canvas: doc.canvas ?? {
        width: CANVAS_WIDTH,
        height: CANVAS_HEIGHT,
        backgroundColor: '#0F1117',
      },
      layers: doc.layers.map(l => ({
        ...(l as Record<string, unknown>),
      })) as Prisma.InputJsonObject[],
      layerOrder: [...doc.layerOrder],
      updatedAt: new Date().toISOString(),
    };
  }

  return {
    schemaVersion: 1,
    canvas: {
      width: CANVAS_WIDTH,
      height: CANVAS_HEIGHT,
      backgroundColor: '#0F1117',
    },
    layers: [
      {
        ...makeBaseLayerFields('bg-plate', 'Background Plate', 'image', {
          x: 0,
          y: 0,
          width: CANVAS_WIDTH,
          height: CANVAS_HEIGHT,
        }),
        src: fallbackImageUrl,
        originalWidth: CANVAS_WIDTH,
        originalHeight: CANVAS_HEIGHT,
        filters: {
          brightness: 100,
          contrast: 100,
          saturation: 100,
          hue: 0,
          blur: 0,
          sharpen: 0,
        },
      } as unknown as Prisma.InputJsonObject,
    ],
    layerOrder: ['bg-plate'],
    updatedAt: new Date().toISOString(),
  };
}

function upsertLayer(
  doc: CanvasDocument,
  id: string,
  layer: Prisma.InputJsonObject,
  insertIndex?: number
): void {
  const existingIdx = doc.layers.findIndex(
    l => (l as { id?: string }).id === id
  );
  if (existingIdx >= 0) {
    doc.layers[existingIdx] = layer;
    if (!doc.layerOrder.includes(id)) doc.layerOrder.push(id);
    return;
  }
  doc.layers.push(layer);
  if (!doc.layerOrder.includes(id)) {
    if (
      insertIndex !== undefined &&
      insertIndex >= 0 &&
      insertIndex <= doc.layerOrder.length
    ) {
      doc.layerOrder.splice(insertIndex, 0, id);
    } else {
      doc.layerOrder.push(id);
    }
  }
}

function removeLayer(doc: CanvasDocument, id: string): void {
  doc.layers = doc.layers.filter(l => (l as { id?: string }).id !== id);
  doc.layerOrder = doc.layerOrder.filter(lid => lid !== id);
}

export async function performSurgicalEdit(
  userId: string,
  thumbnailId: string,
  rawInput: SurgicalEditInput,
  deps: SurgicalEditDeps = {}
): Promise<SurgicalEditResult> {
  const validated = validateSurgicalEditInput(rawInput);
  if ('statusCode' in validated) {
    return validated;
  }

  // Validate newly supplied image asset upfront BEFORE any credit deduction
  let normalizedAsset:
    | Awaited<ReturnType<typeof sanitizeAndRasterizeUploadedAsset>>
    | undefined;
  if (
    (validated.scope === 'logo' || validated.scope === 'screenshot') &&
    validated.asset
  ) {
    try {
      normalizedAsset = await sanitizeAndRasterizeUploadedAsset(
        validated.asset,
        validated.scope
      );
    } catch (assetErr) {
      const code =
        assetErr instanceof AssetValidationError
          ? assetErr.code
          : 'INVALID_ASSETS';
      return errRes(
        400,
        code,
        assetErr instanceof Error ? assetErr.message : String(assetErr)
      );
    }
  }

  // Durable claim-first idempotency check
  const hasIdempotencyHeader =
    deps.idempotencyKeyPresent === true || deps.idempotencyKey !== undefined;
  const normalizedKey = hasIdempotencyHeader
    ? normalizeIdempotencyKey(deps.idempotencyKey)
    : null;
  if (hasIdempotencyHeader && !normalizedKey) {
    return errRes(
      400,
      'INVALID_IDEMPOTENCY_KEY',
      'Idempotency-Key must be a non-empty printable ASCII string up to 255 characters'
    );
  }
  const idemStore: ApiIdempotencyStore<SurgicalEditResult> =
    deps.idempotencyStore ?? getSharedApiIdempotencyStore<SurgicalEditResult>();
  const idemScope: IdempotencyScope | null = normalizedKey
    ? {
        userId,
        route: SURGICAL_EDIT_ROUTE,
        idempotencyKey: normalizedKey,
      }
    : null;
  let lockToken: string | null = null;

  if (idemScope) {
    const requestHash = buildSurgicalRequestHash(thumbnailId, validated);
    const claim = await idemStore.claim(idemScope, requestHash);
    if (claim.status === 'mismatch') {
      return errRes(
        422,
        'IDEMPOTENCY_PAYLOAD_MISMATCH',
        'Idempotency-Key was already used with a different request payload'
      );
    }
    if (claim.status === 'in_flight') {
      return errRes(
        409,
        'IDEMPOTENCY_IN_PROGRESS',
        'A request with this Idempotency-Key is currently in progress'
      );
    }
    if (claim.status === 'completed') {
      return {
        statusCode: claim.result.statusCode,
        body: claim.result.body,
        headers: {
          ...(claim.result.headers ?? {}),
          'Idempotent-Replayed': 'true',
        },
      };
    }
    if (claim.status === 'refund_pending') {
      const settled = await settlePendingRefund(
        userId,
        idemScope,
        claim.lockToken,
        claim.settlement,
        idemStore
      );
      if (settled.body.refundPending !== true) {
        return {
          statusCode: settled.statusCode,
          body: {
            ...settled.body,
            refundPending: false,
            creditsCharged: 0,
            creditsRefunded: claim.settlement.amount,
            idempotencyStatus: 'saved',
          },
          ...(settled.headers ? { headers: settled.headers } : {}),
        };
      }
      return {
        statusCode: settled.statusCode,
        body: settled.body,
        ...(settled.headers ? { headers: settled.headers } : {}),
      };
    }
    lockToken = claim.lockToken;
  }

  const releaseClaim = async (
    allowChargedAfterFullRefund = false
  ): Promise<void> => {
    if (!idemScope || !lockToken) return;
    const released = await releaseIdempotencyClaimWithRetry(
      idemStore,
      idemScope,
      lockToken,
      allowChargedAfterFullRefund,
      userId
    );
    if (released) {
      lockToken = null;
    }
  };

  let receipt: CreditDeductionReceipt | null = null;
  let creditCost = 0;
  let usedModel: string | undefined;
  let inMemoryPlateBuffer: Buffer | null = null;
  let nextPlateWatermarked: boolean | undefined;
  const warnings: string[] = [];
  const cleanupIds: Array<string | undefined> = [];

  try {
    const prisma = getPrisma();
    const thumbnail = await prisma.thumbnail.findFirst({
      where: { id: thumbnailId, userId, deletedAt: null },
      select: {
        id: true,
        title: true,
        projectId: true,
        imageUrl: true,
        displayImageUrl: true,
        originalImageUrl: true,
        storagePublicId: true,
        originalPublicId: true,
        editCount: true,
        parameters: true,
      },
    });
    if (!thumbnail) {
      await releaseClaim();
      return errRes(404, 'THUMBNAIL_NOT_FOUND', 'Thumbnail not found');
    }

    const existingParams = (
      thumbnail.parameters && typeof thumbnail.parameters === 'object'
        ? (thumbnail.parameters as Record<string, unknown>)
        : {}
    ) as Record<string, unknown>;

    // Fail closed if Studio-only layers or adjustments would be silently dropped
    const unsupportedLayers = findUnsupportedLayers(existingParams);
    if (unsupportedLayers.length > 0) {
      await releaseClaim();
      return {
        statusCode: 409,
        body: {
          code: 'UNSUPPORTED_LAYERS',
          error:
            'This thumbnail contains Studio layers or adjustments that cannot be safely re-composited via surgical edit. Open it in Studio to preserve all layers.',
          unsupportedLayers,
          studioPath: buildStudioPath(thumbnail.id),
          studioUrl: buildStudioUrl(thumbnail.id),
        },
      };
    }

    const sourceImageUrl = resolveSourceUrl(
      thumbnail.displayImageUrl,
      thumbnail.imageUrl
    );
    const doc = ensureCanvasDocument(
      existingParams.canvasDocument,
      sourceImageUrl
    );
    const existingBgLayer = doc.layers.find(
      l => (l as { id?: string }).id === 'bg-plate'
    ) as { src?: string } | undefined;
    const initialPlateSrc = existingBgLayer?.src || sourceImageUrl;
    const initialPlateBuffer = await resolveBuffer(initialPlateSrc);
    if (!initialPlateBuffer) {
      await releaseClaim();
      return errRes(
        400,
        'DISALLOWED_IMAGE_URL',
        'Could not load allowed background plate image for surgical edit'
      );
    }

    const subscription = await getCurrentSubscription(userId);
    const needsWatermark = !isPaidSubscriptionActive(subscription);

    const manifest = (
      existingParams.generationManifest &&
      typeof existingParams.generationManifest === 'object'
        ? (existingParams.generationManifest as Record<string, unknown>)
        : {}
    ) as Record<string, unknown>;
    const activeLane: TextLane = VALID_LANES.has(
      String(manifest.textLane ?? '')
    )
      ? (manifest.textLane as TextLane)
      : 'left-third';
    const activePreset: TextPresetId = VALID_PRESETS.has(
      String(manifest.textPreset ?? '')
    )
      ? (manifest.textPreset as TextPresetId)
      : 'beast';
    let storedFaceBoxes: BoxRect[] = sanitizeFaceBoxList(manifest.faceBoxes);
    const rawSlot = manifest.assetSlot as
      | Partial<{ x: number; y: number; width: number; height: number }>
      | undefined;
    const storedAssetSlot =
      rawSlot &&
      typeof rawSlot === 'object' &&
      typeof rawSlot.x === 'number' &&
      typeof rawSlot.y === 'number' &&
      typeof rawSlot.width === 'number' &&
      typeof rawSlot.height === 'number' &&
      Number.isFinite(rawSlot.x) &&
      Number.isFinite(rawSlot.y) &&
      Number.isFinite(rawSlot.width) &&
      Number.isFinite(rawSlot.height) &&
      rawSlot.x >= 0 &&
      rawSlot.x <= 1 &&
      rawSlot.y >= 0 &&
      rawSlot.y <= 1 &&
      rawSlot.width > 0 &&
      rawSlot.width <= 1 &&
      rawSlot.height > 0 &&
      rawSlot.height <= 1
        ? {
            x: rawSlot.x,
            y: rawSlot.y,
            width: rawSlot.width,
            height: rawSlot.height,
          }
        : undefined;
    const pseudoBet: PlannedBet = {
      textLane: validated.lane ?? activeLane,
      archetype: 'emotion-reaction',
      headline:
        validated.text ??
        String(manifest.headline ?? thumbnail.title ?? 'WATCH THIS'),
      textPreset: validated.preset ?? activePreset,
      palette: { primary: '#FACC15', accent: '#EF4444', scrimColor: '#090B10' },
      scenePrompt: '',
    };

    // Pixel scope: atomic upfront credit deduction -> edit-clean inpaint -> watermark plate
    if (isPixelScope(validated.scope)) {
      usedModel =
        resolveModelFromTier(validated.tier, 'inpaint') ||
        openRouterService.getModelForTool('inpaint');
      creditCost = getCreditCostForTier(validated.tier, 'inpaint');
      receipt = await chargeCreditsWithIdempotency({
        userId,
        amount: creditCost,
        description: `Surgical edit (${validated.scope}, ${validated.tier})`,
        idemScope,
        lockToken,
        idemStore,
      });
      if (!receipt) {
        await releaseClaim();
        const available = await getBalance(userId);
        return {
          statusCode: 402,
          body: {
            code: 'INSUFFICIENT_CREDITS',
            error: 'Insufficient credits',
            required: creditCost,
            available,
          },
        };
      }

      const plateMime = detectImageMimeFromBuffer(initialPlateBuffer);
      const plateDataUri = `data:${plateMime};base64,${initialPlateBuffer.toString('base64')}`;
      const surgicalPrompt = buildSurgicalPixelPrompt(
        validated.scope,
        validated.prompt!
      );

      const editFn =
        deps.editBasePlate ??
        (async p => {
          const urls = await openRouterService.inpaintImage(
            p.basePlateDataUri,
            '',
            p.prompt,
            p.model
          );
          if (!urls[0]) throw new Error('AI provider returned no edited image');
          return urls[0];
        });

      const stopHeartbeat = startIdempotencyHeartbeat(
        userId,
        idemScope,
        lockToken,
        idemStore
      );
      let editedRaw: string;
      try {
        editedRaw = await editFn({
          basePlateDataUri: plateDataUri,
          prompt: surgicalPrompt,
          model: usedModel,
          tier: validated.tier,
        });
      } finally {
        stopHeartbeat();
      }

      const cleanEditedBuffer = await resolveBuffer(editedRaw);
      if (!cleanEditedBuffer) {
        throw new Error('Could not load edited image from AI provider');
      }
      // Keep the CLEAN edited buffer in memory so the composited preview is watermarked at most ONCE
      inMemoryPlateBuffer = cleanEditedBuffer;

      // Run best-effort face detection CONCURRENTLY with plate watermark & upload
      // so face detection overlaps with storage I/O instead of blocking sequentially.
      const faceDetectTask = (async () => {
        try {
          const detector =
            deps.detectFaces ??
            (b64 => openRouterService.detectFaceRegionsResult(b64));
          const editedMime = detectImageMimeFromBuffer(cleanEditedBuffer);
          const rawDetection = await detector(
            `data:${editedMime};base64,${cleanEditedBuffer.toString('base64')}`
          );
          return Array.isArray(rawDetection)
            ? { ok: true, faces: rawDetection }
            : rawDetection;
        } catch (faceErr) {
          logger.warn(
            'Surgical edit face refresh failed; keeping prior boxes',
            {
              userId,
              thumbnailId,
              error:
                faceErr instanceof Error ? faceErr.message : String(faceErr),
            }
          );
          return { ok: false, faces: [] as BoxRect[] };
        }
      })();

      const plateUploadTask = (async () => {
        const plateWm = await watermarkImageUrls(userId, [editedRaw], {
          skipCleanOriginalUpload: true,
        });
        const wmFlag = Boolean(plateWm.watermarked);
        const plateCandidate = plateWm.displayUrls[0] ?? editedRaw;
        cleanupIds.push(plateWm.displayPublicIds?.[0]);
        const plateBufNew = await resolveBuffer(plateCandidate);
        if (!plateBufNew) {
          throw new Error('Could not load watermarked base plate image');
        }
        const plateUpload = isAllowedRedirectImageUrl(plateCandidate)
          ? { imageUrl: plateCandidate }
          : await uploadImageBuffer(
              plateBufNew,
              `plate-${uuidv4()}`,
              plateCandidate
            );
        cleanupIds.push(plateUpload.publicId);
        return { plateUpload, wmFlag };
      })();

      const [{ plateUpload, wmFlag }, detectionResult] = await Promise.all([
        plateUploadTask,
        faceDetectTask,
      ]);
      nextPlateWatermarked = wmFlag;

      if (detectionResult?.ok === true) {
        const sanitized = sanitizeFaceBoxList(detectionResult.faces);
        storedFaceBoxes = sanitized;
        if (sanitized.length > 0) {
          manifest.faceBoxes = storedFaceBoxes;
        } else {
          delete manifest.faceBoxes;
        }
      }

      if (storedFaceBoxes.length > 0) {
        const { effectiveLane } = reflowOverlaySiblings(doc, {
          pinnedLayerId: 'bg-plate',
          lane: activeLane,
          faceBoxes: storedFaceBoxes,
          ...(storedAssetSlot ? { assetSlot: storedAssetSlot } : {}),
        });
        manifest.textLane = effectiveLane;
      }

      upsertLayer(
        doc,
        'bg-plate',
        {
          ...makeBaseLayerFields('bg-plate', 'Background Plate', 'image', {
            x: 0,
            y: 0,
            width: CANVAS_WIDTH,
            height: CANVAS_HEIGHT,
          }),
          src: plateUpload.imageUrl,
          originalWidth: CANVAS_WIDTH,
          originalHeight: CANVAS_HEIGHT,
          filters: {
            brightness: 100,
            contrast: 100,
            saturation: 100,
            hue: 0,
            blur: 0,
            sharpen: 0,
          },
        } as unknown as Prisma.InputJsonObject,
        0
      );
    } else if (validated.scope === 'text') {
      if (validated.remove) {
        removeLayer(doc, 'headline-text');
        delete manifest.headline;
      } else {
        const existingText = doc.layers.find(
          l => (l as { id?: string }).id === 'headline-text'
        ) as Record<string, unknown> | undefined;
        const preset = TEXT_PRESET_STYLES[pseudoBet.textPreset];
        const { rect, align } = textBoxForLane(pseudoBet.textLane);
        const clampedRect = clampRectOutOfDurationCorner(rect);
        const content = (
          validated.text ?? String(existingText?.content ?? pseudoBet.headline)
        )
          .trim()
          .toUpperCase();
        upsertLayer(doc, 'headline-text', {
          ...makeBaseLayerFields(
            'headline-text',
            'Headline Text',
            'text',
            clampedRect
          ),
          content,
          fontFamily: preset.fontFamily,
          fontSize:
            pseudoBet.textLane === 'top-band' ||
            pseudoBet.textLane === 'bottom-band'
              ? 92
              : 90,
          fontWeight: preset.fontFamily === 'Montserrat' ? 900 : 400,
          fontStyle: 'normal',
          textAlign: align,
          verticalAlign: 'middle',
          fill: preset.fill,
          stroke: preset.stroke,
          strokeWidth: preset.strokeWidth,
          letterSpacing: -1,
          lineHeight: 0.96,
          textDecoration: 'none',
          textTransform: 'uppercase',
          ...(preset.highlightBg
            ? { backgroundColor: preset.highlightBg, backgroundPadding: 14 }
            : {}),
          hardShadow: preset.hardShadow,
          liftShadow: false,
        } as unknown as Prisma.InputJsonObject);
        const { effectiveLane } = reflowOverlaySiblings(doc, {
          pinnedLayerId: 'headline-text',
          lane: pseudoBet.textLane,
          faceBoxes: storedFaceBoxes,
          ...(storedAssetSlot ? { assetSlot: storedAssetSlot } : {}),
          allowFaceReflow: validated.lane === undefined,
        });
        manifest.textLane = effectiveLane;
        manifest.textPreset = pseudoBet.textPreset;
        manifest.headline = content;
      }
    } else if (validated.scope === 'scrim') {
      if (validated.remove) {
        removeLayer(doc, 'adaptive-scrim');
      } else {
        const existingScrim = doc.layers.find(
          l => (l as { id?: string }).id === 'adaptive-scrim'
        ) as { scrimConfig?: Record<string, unknown> } | undefined;
        const baseSpec = scrimSpecForLane(pseudoBet);
        const nextSpec = {
          direction:
            validated.scrimDirection ??
            existingScrim?.scrimConfig?.direction ??
            baseSpec.direction,
          color:
            validated.scrimColor ??
            existingScrim?.scrimConfig?.color ??
            baseSpec.color,
          opacity:
            validated.scrimOpacity ??
            existingScrim?.scrimConfig?.opacity ??
            baseSpec.opacity,
          coverage: existingScrim?.scrimConfig?.coverage ?? baseSpec.coverage,
          targetContrast: 7.0,
        };
        upsertLayer(
          doc,
          'adaptive-scrim',
          {
            ...makeBaseLayerFields(
              'adaptive-scrim',
              'Contrast Scrim',
              'shape',
              {
                x: 0,
                y: 0,
                width: CANVAS_WIDTH,
                height: CANVAS_HEIGHT,
              }
            ),
            shapeType: 'rectangle',
            fill: nextSpec.color,
            stroke: 'transparent',
            strokeWidth: 0,
            scrimConfig: nextSpec,
          } as unknown as Prisma.InputJsonObject,
          1
        );
      }
    } else if (validated.scope === 'logo') {
      if (validated.remove) {
        removeLayer(doc, 'brand-logo');
        manifest.hasLogo = false;
      } else if (normalizedAsset) {
        const uploaded = await uploadImageBuffer(
          normalizedAsset.buffer,
          `logo-${uuidv4()}`,
          normalizedAsset.dataUri
        );
        cleanupIds.push(uploaded.publicId);
        const rect = computeLogoBox(
          pseudoBet,
          normalizedAsset.height > 0
            ? normalizedAsset.width / normalizedAsset.height
            : 1
        );
        upsertLayer(doc, 'brand-logo', {
          ...makeBaseLayerFields('brand-logo', 'Brand Logo', 'image', rect),
          src: uploaded.imageUrl,
          originalWidth: rect.width,
          originalHeight: rect.height,
          filters: {
            brightness: 100,
            contrast: 100,
            saturation: 100,
            hue: 0,
            blur: 0,
            sharpen: 0,
          },
        } as unknown as Prisma.InputJsonObject);
        reflowOverlaySiblings(doc, {
          pinnedLayerId: 'brand-logo',
          lane: pseudoBet.textLane,
          faceBoxes: storedFaceBoxes,
          ...(storedAssetSlot ? { assetSlot: storedAssetSlot } : {}),
          logoAspectRatio:
            normalizedAsset.height > 0
              ? normalizedAsset.width / normalizedAsset.height
              : 1,
        });
        manifest.hasLogo = true;
      }
    } else if (validated.scope === 'screenshot') {
      if (validated.remove) {
        removeLayer(doc, 'screenshot-card');
        manifest.hasScreenshot = false;
      } else if (normalizedAsset) {
        const uploaded = await uploadImageBuffer(
          normalizedAsset.buffer,
          `shot-${uuidv4()}`,
          normalizedAsset.dataUri
        );
        cleanupIds.push(uploaded.publicId);
        const rect = computeScreenshotBox(
          pseudoBet,
          normalizedAsset.height > 0
            ? normalizedAsset.width / normalizedAsset.height
            : 16 / 10
        );
        upsertLayer(doc, 'screenshot-card', {
          ...makeBaseLayerFields(
            'screenshot-card',
            'UI Screenshot',
            'image',
            rect
          ),
          src: uploaded.imageUrl,
          originalWidth: rect.width,
          originalHeight: rect.height,
          filters: {
            brightness: 100,
            contrast: 100,
            saturation: 100,
            hue: 0,
            blur: 0,
            sharpen: 0,
          },
          cardFrame: {
            enabled: true,
            cornerRadius: 16,
            borderColor: 'rgba(255,255,255,0.22)',
            borderWidth: 2,
            shadow: true,
          },
        } as unknown as Prisma.InputJsonObject);
        const shotAspect =
          normalizedAsset.height > 0
            ? normalizedAsset.width / normalizedAsset.height
            : 16 / 10;
        const shotWarn = checkScreenshotLegibilityWarning(
          normalizedAsset.width,
          normalizedAsset.height
        );
        if (shotWarn) warnings.push(shotWarn);
        reflowOverlaySiblings(doc, {
          pinnedLayerId: 'screenshot-card',
          lane: pseudoBet.textLane,
          faceBoxes: storedFaceBoxes,
          ...(storedAssetSlot ? { assetSlot: storedAssetSlot } : {}),
          screenshotAspectRatio: shotAspect,
        });
        manifest.hasScreenshot = true;
      }
    } else if (validated.scope === 'callout') {
      if (validated.remove) {
        removeLayer(doc, 'callout-shape');
      } else if (validated.calloutStyle) {
        const rawW = Math.round((validated.width ?? 0.18) * CANVAS_WIDTH);
        const rawH = Math.round((validated.height ?? 0.18) * CANVAS_HEIGHT);
        const w = Math.max(60, Math.min(CANVAS_WIDTH - 32, rawW));
        const h = Math.max(40, Math.min(CANVAS_HEIGHT - 32, rawH));
        const rawX = Math.round((validated.x ?? 0.42) * CANVAS_WIDTH);
        const rawY = Math.round((validated.y ?? 0.32) * CANVAS_HEIGHT);
        const rect = clampRectOutOfDurationCorner({
          x: Math.max(16, Math.min(CANVAS_WIDTH - w - 16, rawX)),
          y: Math.max(16, Math.min(CANVAS_HEIGHT - h - 16, rawY)),
          width: w,
          height: h,
        });
        const col = validated.color ?? '#EF4444';
        upsertLayer(doc, 'callout-shape', {
          ...makeBaseLayerFields('callout-shape', 'Callout', 'shape', rect),
          shapeType:
            validated.calloutStyle === 'circle-highlight'
              ? 'ellipse'
              : 'rectangle',
          fill: col,
          stroke: col,
          strokeWidth: 8,
          calloutStyle: validated.calloutStyle,
        } as unknown as Prisma.InputJsonObject);
      }
    }

    // Re-composite deterministic preview PNG from updated canvasDocument
    const shotLayer = doc.layers.find(
      l => (l as { id?: string }).id === 'screenshot-card'
    ) as { src?: string } | undefined;
    const logoLayer = doc.layers.find(
      l => (l as { id?: string }).id === 'brand-logo'
    ) as { src?: string } | undefined;

    const basePlateBuffer = inMemoryPlateBuffer ?? initialPlateBuffer;
    const screenshotBuffer =
      validated.scope === 'screenshot' && normalizedAsset
        ? normalizedAsset.buffer
        : ((await resolveBuffer(shotLayer?.src)) ?? undefined);
    const logoBuffer =
      validated.scope === 'logo' && normalizedAsset
        ? normalizedAsset.buffer
        : ((await resolveBuffer(logoLayer?.src)) ?? undefined);
    const renderer = deps.renderPreview ?? renderLayeredPreviewPng;
    const composited = await renderer({
      basePlateBuffer,
      doc,
      ...(screenshotBuffer ? { screenshotBuffer } : {}),
      ...(logoBuffer ? { logoBuffer } : {}),
    });
    const previewDataUri = `data:image/png;base64,${composited.toString('base64')}`;

    // Single-watermark invariant:
    // - On pixel scopes, `basePlateBuffer` is clean in-memory, so watermark preview ONCE here
    //   and save clean preview strictly in server-side `originalImageUrl`.
    // - On deterministic scopes, only skip watermarking when the saved layered
    //   base plate itself is explicitly marked `plateWatermarked: true` (never
    //   rely on `layered: true`, which is also true for clean paid-tier plates),
    //   or when `surgicalEditWatermarked` / separated unedited original proves it.
    const hasCurrentSurgicalWatermark =
      existingParams.surgicalEditWatermarked === true &&
      typeof existingParams.surgicalEditWatermarkedEditCount === 'number' &&
      existingParams.surgicalEditWatermarkedEditCount ===
        (thumbnail.editCount ?? 0);
    const plateAlreadyWatermarked =
      !isPixelScope(validated.scope) &&
      needsWatermark &&
      (existingParams.plateWatermarked === true ||
        hasCurrentSurgicalWatermark ||
        (Boolean(thumbnail.originalImageUrl) &&
          thumbnail.originalImageUrl !== sourceImageUrl &&
          (thumbnail.editCount ?? 0) === 0));

    let previewUpload: { imageUrl: string; publicId?: string };
    let displayPublicId: string | undefined;
    let nextOriginalImageUrl: string | null | undefined;
    let nextOriginalPublicId: string | null | undefined;
    let previewMarkedWatermarked = false;

    if (plateAlreadyWatermarked) {
      previewUpload = await uploadImageBuffer(
        composited,
        `edit-${uuidv4()}`,
        previewDataUri
      );
      displayPublicId = previewUpload.publicId;
      cleanupIds.push(previewUpload.publicId);
      nextOriginalImageUrl = null;
      nextOriginalPublicId = null;
      previewMarkedWatermarked = true;
    } else {
      const previewWm = await watermarkImageUrls(userId, [previewDataUri]);
      const displayCandidate = previewWm.displayUrls[0] ?? previewDataUri;
      const originalCandidate = previewWm.originalUrls[0];
      const wmDisplayPublicId = previewWm.displayPublicIds?.[0] || undefined;
      const cleanOriginalPublicId = previewWm.watermarked
        ? previewWm.originalPublicIds?.[0] || undefined
        : undefined;
      cleanupIds.push(wmDisplayPublicId, cleanOriginalPublicId);

      const previewBuf = await resolveBuffer(displayCandidate);
      if (!previewBuf) {
        throw new Error('Could not load composited preview image');
      }
      previewUpload = isAllowedRedirectImageUrl(displayCandidate)
        ? { imageUrl: displayCandidate }
        : await uploadImageBuffer(
            previewBuf,
            `edit-${uuidv4()}`,
            displayCandidate
          );
      displayPublicId = previewUpload.publicId ?? wmDisplayPublicId;
      cleanupIds.push(previewUpload.publicId, displayPublicId);

      if (previewWm.watermarked) {
        previewMarkedWatermarked = true;
        if (originalCandidate) {
          nextOriginalImageUrl = originalCandidate;
          nextOriginalPublicId = cleanOriginalPublicId ?? null;
        }
      } else if (
        existingParams.surgicalEditWatermarked === true ||
        thumbnail.originalImageUrl ||
        thumbnail.originalPublicId
      ) {
        nextOriginalImageUrl = null;
        nextOriginalPublicId = null;
      }
    }

    const displayImageUrl = isDataUri(previewUpload.imageUrl)
      ? `/api/thumbnails/${thumbnail.id}/image`
      : previewUpload.imageUrl;

    const prevEditCount = thumbnail.editCount ?? 0;
    const nextEditCount = prevEditCount + 1;

    const nextParamsRaw: Record<string, unknown> = {
      ...existingParams,
      layered: true,
      canvasDocument: doc,
      ...(Object.keys(manifest).length > 0
        ? { generationManifest: manifest }
        : {}),
    };
    if (nextPlateWatermarked === true) {
      nextParamsRaw.plateWatermarked = true;
    } else if (nextPlateWatermarked === false) {
      delete nextParamsRaw.plateWatermarked;
    }
    if (previewMarkedWatermarked) {
      nextParamsRaw.surgicalEditWatermarked = true;
      nextParamsRaw.surgicalEditWatermarkedEditCount = nextEditCount;
    } else {
      delete nextParamsRaw.surgicalEditWatermarked;
      delete nextParamsRaw.surgicalEditWatermarkedEditCount;
    }
    const nextParams = stripNulBytes(nextParamsRaw);

    const updateData: Prisma.ThumbnailUpdateManyMutationInput = {
      imageUrl: previewUpload.imageUrl,
      displayImageUrl,
      parameters: nextParams as unknown as Prisma.InputJsonValue,
      editCount: nextEditCount,
      ...(displayPublicId ? { storagePublicId: displayPublicId } : {}),
      ...(nextOriginalImageUrl !== undefined
        ? { originalImageUrl: nextOriginalImageUrl }
        : {}),
      ...(nextOriginalPublicId !== undefined
        ? { originalPublicId: nextOriginalPublicId }
        : {}),
    };

    const updated = await prisma.thumbnail.updateMany({
      where: {
        id: thumbnail.id,
        userId,
        deletedAt: null,
        editCount: prevEditCount,
        storagePublicId: thumbnail.storagePublicId ?? null,
        displayImageUrl: thumbnail.displayImageUrl ?? null,
        ...(!isDataUri(thumbnail.imageUrl)
          ? { imageUrl: thumbnail.imageUrl }
          : {}),
      },
      data: updateData,
    });

    if (updated.count === 0) {
      await deleteStorageAssetsBestEffort(cleanupIds);
      let refundMeta: {
        creditsCharged?: number;
        creditsRefunded?: number;
        refundPending?: boolean;
        idempotencyStatus?: 'saved' | 'unknown';
      } = {};
      if (receipt && creditCost > 0) {
        const activeReceipt = receipt;
        const buildConflictPending = (): SurgicalEditResult => ({
          statusCode: 409,
          body: {
            code: 'CONFLICT',
            error: 'Thumbnail was modified concurrently; please retry.',
            creditsCharged: creditCost,
            creditsRefunded: 0,
            refundPending: true,
          },
        });
        const outcome = await refundFullWithIdempotency({
          userId,
          amount: creditCost,
          reason: `Surgical edit conflict (${validated.scope})`,
          receipt: activeReceipt,
          idemScope,
          lockToken,
          idemStore,
          buildPendingResult: buildConflictPending,
          context: { thumbnailId, scope: validated.scope, phase: 'occ-miss' },
        });
        if (outcome.consumedLockToken) {
          lockToken = null;
        }
        refundMeta = {
          creditsCharged: outcome.refunded ? 0 : creditCost,
          creditsRefunded: outcome.creditsRefunded,
          refundPending: outcome.refundPending,
          ...(outcome.idempotencyStatus
            ? { idempotencyStatus: outcome.idempotencyStatus }
            : {}),
        };
      } else {
        await releaseClaim();
      }
      return {
        statusCode: 409,
        body: {
          code: 'CONFLICT',
          error: 'Thumbnail was modified concurrently; please retry.',
          ...refundMeta,
        },
      };
    }

    // Best-effort cleanup of replaced storage assets after OCC commit succeeds
    const keepIds = new Set<string>(
      [displayPublicId, nextOriginalPublicId ?? undefined].filter(
        (v): v is string => Boolean(v && v.length > 0)
      )
    );
    const staleIds = [
      thumbnail.storagePublicId ?? undefined,
      thumbnail.originalPublicId ?? undefined,
    ].filter((id): id is string => Boolean(id && !keepIds.has(id)));
    if (staleIds.length > 0) {
      void deleteStorageAssetsBestEffort(staleIds);
    }

    await bumpUserProjectCacheVersion(CacheService.getInstance(), userId).catch(
      () => {}
    );

    const safeImageUrl = normalizeThumbnailImageUrl(
      thumbnail.id,
      displayImageUrl,
      undefined,
      0
    );

    const responseBody: Record<string, unknown> = {
      id: thumbnail.id,
      scope: validated.scope,
      creditsCharged: creditCost,
      ...(usedModel ? { model: usedModel } : {}),
      imageUrl: safeImageUrl,
      exportUrl: `/api/thumbnails/${encodeURIComponent(thumbnail.id)}/export`,
      studioPath: buildStudioPath(thumbnail.id),
      studioUrl: buildStudioUrl(thumbnail.id),
      ...(warnings.length > 0 ? { warnings } : {}),
      canvasDocument: doc,
    };

    if (idemScope && lockToken) {
      const persisted = await completeIdempotencyWithRetry(
        idemStore,
        idemScope,
        lockToken,
        {
          statusCode: 200,
          body: responseBody,
        },
        userId
      );
      if (persisted) {
        lockToken = null;
      } else {
        responseBody.idempotencyStatus = 'unknown';
      }
    }

    return {
      statusCode: 200,
      body: responseBody,
    };
  } catch (err) {
    await deleteStorageAssetsBestEffort(cleanupIds);
    const errMessage =
      err instanceof Error ? err.message : 'Surgical edit failed';
    let refundMeta: {
      creditsCharged?: number;
      creditsRefunded?: number;
      refundPending?: boolean;
      idempotencyStatus?: 'saved' | 'unknown';
    } = {};
    if (receipt && creditCost > 0) {
      const activeReceipt = receipt;
      const buildFailPending = (): SurgicalEditResult => ({
        statusCode: 502,
        body: {
          code: 'SURGICAL_EDIT_FAILED',
          error: errMessage,
          creditsCharged: creditCost,
          creditsRefunded: 0,
          refundPending: true,
        },
      });
      const outcome = await refundFullWithIdempotency({
        userId,
        amount: creditCost,
        reason: `Surgical edit failed (${validated.scope})`,
        receipt: activeReceipt,
        idemScope,
        lockToken,
        idemStore,
        buildPendingResult: buildFailPending,
        context: { thumbnailId, scope: validated.scope, phase: 'catch-502' },
      });
      if (outcome.consumedLockToken) {
        lockToken = null;
      }
      refundMeta = {
        creditsCharged: outcome.refunded ? 0 : creditCost,
        creditsRefunded: outcome.creditsRefunded,
        refundPending: outcome.refundPending,
        ...(outcome.idempotencyStatus
          ? { idempotencyStatus: outcome.idempotencyStatus }
          : {}),
      };
    } else {
      await releaseClaim();
    }
    logger.error(
      'Surgical edit failed',
      err instanceof Error ? err : new Error(String(err)),
      { userId, thumbnailId, scope: validated.scope }
    );
    return {
      statusCode: 502,
      body: {
        code: 'SURGICAL_EDIT_FAILED',
        error: errMessage,
        ...refundMeta,
      },
    };
  }
}
