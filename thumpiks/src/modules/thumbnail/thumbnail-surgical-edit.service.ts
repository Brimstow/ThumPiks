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
import fs from 'fs';
import os from 'os';
import path from 'path';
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
import {
  getTypographyEntitlements,
  isPaidSubscriptionActive,
} from '../subscription/subscription.config';
import { getStorageService } from '../storage';
import { getTypographyFeatureFlags } from '../../config/feature-flags.config';
import { getBrandKitService } from '../brand-kit/brand-kit.service';
import { TextFillTextureSchema } from './text-texture.util';
import {
  CUSTOM_FONT_ALIAS_RE,
  CUSTOM_FONT_MAX_BYTES,
} from './custom-font-sfnt.util';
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
  BUNDLED_FONT_FILES,
  CANVAS_HEIGHT,
  CANVAS_WIDTH,
  TEXT_PRESET_STYLES,
  buildHeadlineTypographySpec,
  buildSubBadgeLayer,
  clampRectOutOfDurationCorner,
  computeDefaultSocialCardRect,
  computeHeadlineFontSize,
  computeLogoBox,
  computeScreenshotBox,
  makeBaseLayerFields,
  measureHeadlineSubjectOcclusion,
  reflowOverlaySiblings,
  renderLayeredPreviewPng,
  resolveHeadlineMaxChars,
  sanitizeFaceBoxList,
  scrimSpecForLane,
  textBoxForLane,
  wrapHeadlineLines,
  type BackingCardConfig,
  type BoxRect,
  type BundledFontFamily,
} from './thumbnail-layered-compositor.service';
import {
  computePlateHash,
  extractForegroundSubjectMatte,
} from './foreground-matte.service';
import { falService } from './thumbnail.shared';
import { checkScreenshotLegibilityWarning } from './thumbnail-variant-generation.service';
import type {
  EmphasisStrategy,
  GraphicFrameStyle,
  HeadlineAccentDecoration,
  HeadlineCaseStyle,
  HeadlineFillStyle,
  HeadlineFontChoice,
  HeadlineShadowStyle,
  HeadlineStrokeStyle,
  HeadlineStrokeWeight,
  HeadlineTextDepth,
  PlannedBet,
  SubBadgeStyle,
  TextLane,
  TextPresetId,
  ThumbnailThemeMode,
  TypographyDna,
} from './thumbnail-planner.service';
import { stripNulBytes, type CanvasDocument } from './types';

export type DeterministicEditScope =
  | 'text'
  | 'scrim'
  | 'logo'
  | 'screenshot'
  | 'callout'
  | 'social-card';
export type PixelEditScope = 'expression' | 'bg' | 'relight';
export type SurgicalEditScope = DeterministicEditScope | PixelEditScope;

export type CalloutStyleId =
  | 'arrow-bold'
  | 'arrow-curved'
  | 'arrow-hand-drawn'
  | 'circle-highlight'
  | 'strikethrough'
  | 'marker-box';

export interface SurgicalEditInput {
  scope?: unknown;
  text?: unknown;
  preset?: unknown;
  lane?: unknown;
  accentWord?: unknown;
  accentColor?: unknown;
  pillColor?: unknown;
  tilt?: unknown;
  italic?: unknown;
  liftShadow?: unknown;
  strokeWeight?: unknown;
  fillStyle?: unknown;
  emphasisStrategy?: unknown;
  shadowStyle?: unknown;
  strokeStyle?: unknown;
  caseStyle?: unknown;
  textDepth?: unknown;
  fontFamily?: unknown;
  accentDecoration?: unknown;
  subBadgeStyle?: unknown;
  frameStyle?: unknown;
  frameColor?: unknown;
  theme?: unknown;
  textMode?: unknown;
  subBadge?: unknown;
  quote?: unknown;
  author?: unknown;
  handle?: unknown;
  badgeLabel?: unknown;
  verified?: unknown;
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
  accentWord?: string | undefined;
  accentColor?: string | undefined;
  pillColor?: string | undefined;
  tilt?: number | undefined;
  italic?: boolean | undefined;
  liftShadow?: boolean | undefined;
  strokeWeight?: HeadlineStrokeWeight | undefined;
  fillStyle?: HeadlineFillStyle | undefined;
  emphasisStrategy?: EmphasisStrategy | undefined;
  shadowStyle?: HeadlineShadowStyle | undefined;
  strokeStyle?: HeadlineStrokeStyle | undefined;
  caseStyle?: HeadlineCaseStyle | undefined;
  textDepth?: HeadlineTextDepth | undefined;
  fontFamily?: HeadlineFontChoice | undefined;
  accentDecoration?: HeadlineAccentDecoration | undefined;
  subBadgeStyle?: SubBadgeStyle | undefined;
  frameStyle?: GraphicFrameStyle | undefined;
  frameColor?: string | undefined;
  theme?: ThumbnailThemeMode | undefined;
  textMode?: 'headline' | 'none' | undefined;
  subBadge?: string | undefined;
  quote?: string | undefined;
  author?: string | undefined;
  handle?: string | undefined;
  badgeLabel?: string | undefined;
  verified?: boolean | undefined;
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
  extractForegroundMatte?: typeof extractForegroundSubjectMatte;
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
  'header-bar',
  'screenshot-card',
  'brand-logo',
  'callout-shape',
  'headline-text',
  'foreground-subject',
  'sub-badge',
  'social-card',
  'frame-border',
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
    ...(validated.accentWord !== undefined
      ? { accentWord: validated.accentWord }
      : {}),
    ...(validated.accentColor !== undefined
      ? { accentColor: validated.accentColor }
      : {}),
    ...(validated.pillColor !== undefined
      ? { pillColor: validated.pillColor }
      : {}),
    ...(validated.tilt !== undefined ? { tilt: validated.tilt } : {}),
    ...(validated.italic !== undefined ? { italic: validated.italic } : {}),
    ...(validated.liftShadow !== undefined
      ? { liftShadow: validated.liftShadow }
      : {}),
    ...(validated.strokeWeight !== undefined
      ? { strokeWeight: validated.strokeWeight }
      : {}),
    ...(validated.fillStyle !== undefined
      ? { fillStyle: validated.fillStyle }
      : {}),
    ...(validated.emphasisStrategy !== undefined
      ? { emphasisStrategy: validated.emphasisStrategy }
      : {}),
    ...(validated.shadowStyle !== undefined
      ? { shadowStyle: validated.shadowStyle }
      : {}),
    ...(validated.strokeStyle !== undefined
      ? { strokeStyle: validated.strokeStyle }
      : {}),
    ...(validated.caseStyle !== undefined
      ? { caseStyle: validated.caseStyle }
      : {}),
    ...(validated.textDepth !== undefined
      ? { textDepth: validated.textDepth }
      : {}),
    ...(validated.fontFamily !== undefined
      ? { fontFamily: validated.fontFamily }
      : {}),
    ...(validated.accentDecoration !== undefined
      ? { accentDecoration: validated.accentDecoration }
      : {}),
    ...(validated.subBadgeStyle !== undefined
      ? { subBadgeStyle: validated.subBadgeStyle }
      : {}),
    ...(validated.frameStyle !== undefined
      ? { frameStyle: validated.frameStyle }
      : {}),
    ...(validated.frameColor !== undefined
      ? { frameColor: validated.frameColor }
      : {}),
    ...(validated.theme !== undefined ? { theme: validated.theme } : {}),
    ...(validated.textMode !== undefined
      ? { textMode: validated.textMode }
      : {}),
    ...(validated.subBadge !== undefined
      ? { subBadge: validated.subBadge }
      : {}),
    ...(validated.quote !== undefined ? { quote: validated.quote } : {}),
    ...(validated.author !== undefined ? { author: validated.author } : {}),
    ...(validated.handle !== undefined ? { handle: validated.handle } : {}),
    ...(validated.badgeLabel !== undefined
      ? { badgeLabel: validated.badgeLabel }
      : {}),
    ...(validated.verified !== undefined
      ? { verified: validated.verified }
      : {}),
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
      const rec = layer as {
        id?: unknown;
        visible?: unknown;
        socialCardConfig?: unknown;
      };
      if (rec.visible === false) continue;
      const id = typeof rec.id === 'string' ? rec.id : '(unnamed)';
      const isSupportedSocialCard =
        Boolean(rec.socialCardConfig) &&
        typeof rec.socialCardConfig === 'object';
      if (!SUPPORTED_LAYER_IDS.has(id) && !isSupportedSocialCard) {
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
  'social-card',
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
const VALID_STROKE_WEIGHTS = new Set<string>([
  'none',
  'hairline',
  'thin',
  'bold',
  'heavy',
]);
const VALID_FILL_STYLES = new Set<string>([
  'solid',
  'gold-gradient',
  'fire-gradient',
  'ice-gradient',
]);
const VALID_EMPHASIS_STRATEGIES = new Set<string>([
  'accent-word-color',
  'accent-word-pill',
  'scale-hierarchy',
  'line-split',
  'weight-hierarchy',
  'multi-line-rhythm',
  'clean-impact',
]);
const VALID_SHADOW_STYLES = new Set<string>([
  'hard-sticker',
  'soft-lift',
  'dual',
  'extrude-3d',
]);
const VALID_STROKE_STYLES = new Set<string>(['dark', 'white-sticker']);
const VALID_CASE_STYLES = new Set<string>(['uppercase', 'mixed']);
const VALID_TEXT_DEPTHS = new Set<string>(['front', 'behind-subject']);
const VALID_FONT_CHOICES = new Map<string, HeadlineFontChoice>([
  ['auto', 'auto'],
  ['anton', 'Anton'],
  ['bebas neue', 'Bebas Neue'],
  ['montserrat', 'Montserrat'],
  ['bangers', 'Bangers'],
  ['playfair display', 'Playfair Display'],
  ['black ops one', 'Black Ops One'],
  ['chakra petch', 'Chakra Petch'],
  ['jetbrains mono', 'JetBrains Mono'],
  ['permanent marker', 'Permanent Marker'],
]);
const VALID_ACCENT_DECORATIONS = new Set<string>(['none', 'brush-underline']);
const VALID_SUB_BADGE_STYLES = new Set<string>([
  'pill',
  'jagged-brush',
  'editorial-card',
]);
const VALID_FRAME_STYLES = new Set<string>([
  'none',
  'outer-border',
  'header-bar',
  'editorial-card',
]);
const VALID_THEMES = new Set<string>(['dark', 'light']);
const VALID_CALLOUTS = new Set<string>([
  'arrow-bold',
  'arrow-curved',
  'arrow-hand-drawn',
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
    const accentWord =
      typeof raw.accentWord === 'string' && raw.accentWord.trim().length > 0
        ? raw.accentWord.trim().slice(0, 32)
        : undefined;
    const accentColor =
      typeof raw.accentColor === 'string' && raw.accentColor.trim().length > 0
        ? raw.accentColor.trim()
        : undefined;
    if (accentColor !== undefined && !HEX_COLOR_RE.test(accentColor)) {
      return errRes(
        400,
        'INVALID_EDIT',
        'accentColor must be a #RRGGBB hex string'
      );
    }
    const pillColor =
      typeof raw.pillColor === 'string' && raw.pillColor.trim().length > 0
        ? raw.pillColor.trim()
        : undefined;
    if (pillColor !== undefined && !HEX_COLOR_RE.test(pillColor)) {
      return errRes(
        400,
        'INVALID_EDIT',
        'pillColor must be a #RRGGBB hex string'
      );
    }
    let tilt: number | undefined;
    if (raw.tilt !== undefined) {
      if (
        raw.tilt === null ||
        typeof raw.tilt === 'boolean' ||
        (typeof raw.tilt === 'string' && raw.tilt.trim() === '')
      ) {
        return errRes(
          400,
          'INVALID_EDIT',
          'tilt must be a number between -15 and 15 degrees'
        );
      }
      const n = Number(raw.tilt);
      if (!Number.isFinite(n) || n < -15 || n > 15) {
        return errRes(
          400,
          'INVALID_EDIT',
          'tilt must be a number between -15 and 15 degrees'
        );
      }
      tilt = n;
    }
    const italic = typeof raw.italic === 'boolean' ? raw.italic : undefined;
    const liftShadow =
      typeof raw.liftShadow === 'boolean' ? raw.liftShadow : undefined;
    const strokeWeightRaw =
      raw.strokeWeight !== undefined
        ? String(raw.strokeWeight).trim().toLowerCase()
        : undefined;
    if (
      strokeWeightRaw !== undefined &&
      !VALID_STROKE_WEIGHTS.has(strokeWeightRaw)
    ) {
      return errRes(
        400,
        'INVALID_EDIT',
        'strokeWeight must be one of: none, hairline, thin, bold, heavy'
      );
    }
    const fillStyleRaw =
      raw.fillStyle !== undefined
        ? String(raw.fillStyle).trim().toLowerCase()
        : undefined;
    if (fillStyleRaw !== undefined && !VALID_FILL_STYLES.has(fillStyleRaw)) {
      return errRes(
        400,
        'INVALID_EDIT',
        'fillStyle must be one of: solid, gold-gradient, fire-gradient, ice-gradient'
      );
    }
    const emphasisStrategyRaw =
      raw.emphasisStrategy !== undefined
        ? String(raw.emphasisStrategy).trim().toLowerCase()
        : undefined;
    if (
      emphasisStrategyRaw !== undefined &&
      !VALID_EMPHASIS_STRATEGIES.has(emphasisStrategyRaw)
    ) {
      return errRes(
        400,
        'INVALID_EDIT',
        'emphasisStrategy must be one of: accent-word-color, accent-word-pill, scale-hierarchy, line-split, weight-hierarchy, multi-line-rhythm, clean-impact'
      );
    }
    const shadowStyleRaw =
      raw.shadowStyle !== undefined
        ? String(raw.shadowStyle).trim().toLowerCase()
        : undefined;
    if (
      shadowStyleRaw !== undefined &&
      !VALID_SHADOW_STYLES.has(shadowStyleRaw)
    ) {
      return errRes(
        400,
        'INVALID_EDIT',
        'shadowStyle must be one of: hard-sticker, soft-lift, dual, extrude-3d'
      );
    }
    const strokeStyleRaw =
      raw.strokeStyle !== undefined
        ? String(raw.strokeStyle).trim().toLowerCase()
        : undefined;
    if (
      strokeStyleRaw !== undefined &&
      !VALID_STROKE_STYLES.has(strokeStyleRaw)
    ) {
      return errRes(
        400,
        'INVALID_EDIT',
        'strokeStyle must be one of: dark, white-sticker'
      );
    }
    const caseStyleRaw =
      raw.caseStyle !== undefined
        ? String(raw.caseStyle).trim().toLowerCase()
        : undefined;
    if (caseStyleRaw !== undefined && !VALID_CASE_STYLES.has(caseStyleRaw)) {
      return errRes(
        400,
        'INVALID_EDIT',
        'caseStyle must be one of: uppercase, mixed'
      );
    }
    const textDepthRaw =
      raw.textDepth !== undefined
        ? String(raw.textDepth).trim().toLowerCase()
        : undefined;
    if (textDepthRaw !== undefined && !VALID_TEXT_DEPTHS.has(textDepthRaw)) {
      return errRes(
        400,
        'INVALID_TEXT_DEPTH',
        'textDepth must be one of: front, behind-subject'
      );
    }
    let fontFamily: HeadlineFontChoice | undefined;
    if (raw.fontFamily !== undefined) {
      const normalizedFont = String(raw.fontFamily).trim().toLowerCase();
      const mapped = VALID_FONT_CHOICES.get(normalizedFont);
      if (!mapped) {
        return errRes(
          400,
          'INVALID_FONT_FAMILY',
          'fontFamily must be one of: auto, Anton, Bebas Neue, Montserrat, Bangers, Playfair Display, Black Ops One, Chakra Petch, JetBrains Mono, Permanent Marker'
        );
      }
      fontFamily = mapped;
    }
    const accentDecorationRaw =
      raw.accentDecoration !== undefined
        ? String(raw.accentDecoration).trim().toLowerCase()
        : undefined;
    if (
      accentDecorationRaw !== undefined &&
      !VALID_ACCENT_DECORATIONS.has(accentDecorationRaw)
    ) {
      return errRes(
        400,
        'INVALID_EDIT',
        'accentDecoration must be one of: none, brush-underline'
      );
    }
    const subBadgeStyleRaw =
      raw.subBadgeStyle !== undefined
        ? String(raw.subBadgeStyle).trim().toLowerCase()
        : undefined;
    if (
      subBadgeStyleRaw !== undefined &&
      !VALID_SUB_BADGE_STYLES.has(subBadgeStyleRaw)
    ) {
      return errRes(
        400,
        'INVALID_EDIT',
        'subBadgeStyle must be one of: pill, jagged-brush, editorial-card'
      );
    }
    const frameStyleRaw =
      raw.frameStyle !== undefined
        ? String(raw.frameStyle).trim().toLowerCase()
        : undefined;
    if (frameStyleRaw !== undefined && !VALID_FRAME_STYLES.has(frameStyleRaw)) {
      return errRes(
        400,
        'INVALID_EDIT',
        'frameStyle must be one of: none, outer-border, header-bar, editorial-card'
      );
    }
    const frameColor =
      typeof raw.frameColor === 'string' && raw.frameColor.trim().length > 0
        ? raw.frameColor.trim()
        : undefined;
    if (frameColor !== undefined && !HEX_COLOR_RE.test(frameColor)) {
      return errRes(
        400,
        'INVALID_EDIT',
        'frameColor must be a #RRGGBB hex string'
      );
    }
    const themeRaw =
      raw.theme !== undefined
        ? String(raw.theme).trim().toLowerCase()
        : undefined;
    if (themeRaw !== undefined && !VALID_THEMES.has(themeRaw)) {
      return errRes(400, 'INVALID_THEME', 'theme must be one of: dark, light');
    }
    let subBadge: string | undefined;
    if (raw.subBadge !== undefined) {
      if (typeof raw.subBadge !== 'string') {
        return errRes(400, 'INVALID_EDIT', 'subBadge must be a string');
      }
      const trimmedBadge = raw.subBadge.trim();
      if (trimmedBadge.length > 36) {
        return errRes(
          400,
          'INVALID_EDIT',
          'subBadge must be at most 36 characters'
        );
      }
      subBadge = trimmedBadge;
    }

    const textModeRaw =
      raw.textMode !== undefined
        ? String(raw.textMode).trim().toLowerCase()
        : undefined;
    if (
      textModeRaw !== undefined &&
      textModeRaw !== 'headline' &&
      textModeRaw !== 'none'
    ) {
      return errRes(
        400,
        'INVALID_EDIT',
        'textMode must be one of: headline, none'
      );
    }
    if (
      !remove &&
      text === undefined &&
      presetRaw === undefined &&
      laneRaw === undefined &&
      accentWord === undefined &&
      accentColor === undefined &&
      pillColor === undefined &&
      tilt === undefined &&
      italic === undefined &&
      liftShadow === undefined &&
      strokeWeightRaw === undefined &&
      fillStyleRaw === undefined &&
      emphasisStrategyRaw === undefined &&
      shadowStyleRaw === undefined &&
      strokeStyleRaw === undefined &&
      caseStyleRaw === undefined &&
      textDepthRaw === undefined &&
      fontFamily === undefined &&
      accentDecorationRaw === undefined &&
      subBadgeStyleRaw === undefined &&
      frameStyleRaw === undefined &&
      frameColor === undefined &&
      themeRaw === undefined &&
      textModeRaw === undefined &&
      subBadge === undefined
    ) {
      return errRes(
        400,
        'INVALID_EDIT',
        'text scope requires text, preset, lane, typography option, or remove: true'
      );
    }
    return {
      scope,
      tier,
      remove,
      text,
      preset: presetRaw as TextPresetId | undefined,
      lane: laneRaw as TextLane | undefined,
      accentWord,
      accentColor,
      pillColor,
      tilt,
      italic,
      liftShadow,
      strokeWeight: strokeWeightRaw as HeadlineStrokeWeight | undefined,
      fillStyle: fillStyleRaw as HeadlineFillStyle | undefined,
      emphasisStrategy: emphasisStrategyRaw as EmphasisStrategy | undefined,
      shadowStyle: shadowStyleRaw as HeadlineShadowStyle | undefined,
      strokeStyle: strokeStyleRaw as HeadlineStrokeStyle | undefined,
      caseStyle: caseStyleRaw as HeadlineCaseStyle | undefined,
      textDepth: textDepthRaw as HeadlineTextDepth | undefined,
      fontFamily,
      accentDecoration: accentDecorationRaw as
        | HeadlineAccentDecoration
        | undefined,
      subBadgeStyle: subBadgeStyleRaw as SubBadgeStyle | undefined,
      frameStyle: frameStyleRaw as GraphicFrameStyle | undefined,
      frameColor,
      theme: themeRaw as ThumbnailThemeMode | undefined,
      textMode: textModeRaw as 'headline' | 'none' | undefined,
      subBadge,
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
        'calloutStyle must be arrow-bold, arrow-curved, arrow-hand-drawn, circle-highlight, strikethrough, or marker-box'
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

  if (scope === 'social-card') {
    const quote =
      typeof raw.quote === 'string'
        ? stripNulBytes(raw.quote).trim()
        : undefined;
    const author =
      typeof raw.author === 'string'
        ? stripNulBytes(raw.author).trim()
        : undefined;
    const handle =
      typeof raw.handle === 'string'
        ? stripNulBytes(raw.handle).trim()
        : undefined;
    const badgeLabel =
      typeof raw.badgeLabel === 'string'
        ? stripNulBytes(raw.badgeLabel).trim()
        : undefined;
    const themeRaw =
      raw.theme !== undefined
        ? String(raw.theme).trim().toLowerCase()
        : undefined;
    if (themeRaw !== undefined && themeRaw !== 'light' && themeRaw !== 'dark') {
      return errRes(400, 'INVALID_EDIT', 'theme must be light or dark');
    }
    const accentColor =
      typeof raw.color === 'string'
        ? raw.color.trim()
        : typeof raw.accentColor === 'string'
          ? raw.accentColor.trim()
          : undefined;
    if (accentColor !== undefined && !HEX_COLOR_RE.test(accentColor)) {
      return errRes(400, 'INVALID_EDIT', 'color must be a #RRGGBB hex string');
    }
    const xCheck = parseOptionalNorm(raw.x, 'x');
    const yCheck = parseOptionalNorm(raw.y, 'y');
    const wCheck = parseOptionalNorm(raw.width, 'width');
    const hCheck = parseOptionalNorm(raw.height, 'height');
    const coordErr =
      xCheck.error || yCheck.error || wCheck.error || hCheck.error;
    if (coordErr) return errRes(400, 'INVALID_EDIT', coordErr);
    if (
      !remove &&
      !quote &&
      !author &&
      handle === undefined &&
      badgeLabel === undefined &&
      themeRaw === undefined &&
      raw.verified === undefined &&
      accentColor === undefined &&
      xCheck.value === undefined &&
      yCheck.value === undefined &&
      wCheck.value === undefined &&
      hCheck.value === undefined
    ) {
      return errRes(
        400,
        'INVALID_EDIT',
        'social-card scope requires quote/author/options/geometry or remove: true'
      );
    }
    return {
      scope,
      tier,
      remove,
      quote: quote ? quote.slice(0, 90) : undefined,
      author: author ? author.slice(0, 28) : undefined,
      handle: handle !== undefined ? handle.slice(0, 28) : undefined,
      badgeLabel:
        badgeLabel !== undefined ? badgeLabel.slice(0, 16) : undefined,
      theme: themeRaw as ThumbnailThemeMode | undefined,
      verified: typeof raw.verified === 'boolean' ? raw.verified : undefined,
      color: accentColor,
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
      // Pixel edit changed the base plate, so any cached foreground matte is stale
      delete manifest.foregroundMatteUrl;
      delete manifest.foregroundMattePlateHash;
      removeLayer(doc, 'foreground-subject');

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
      if (validated.remove || validated.textMode === 'none') {
        removeLayer(doc, 'headline-text');
        removeLayer(doc, 'sub-badge');
        if (validated.textMode === 'none') {
          removeLayer(doc, 'adaptive-scrim');
          removeLayer(doc, 'callout-shape');
          removeLayer(doc, 'header-bar');
          // Also remove primary social-card and any duplicated card layers
          const cardIds = doc.layers
            .filter(
              l =>
                (l as { id?: string; socialCardConfig?: unknown }).id ===
                  'social-card' ||
                Boolean((l as { socialCardConfig?: unknown }).socialCardConfig)
            )
            .map(l => String((l as { id?: string }).id ?? ''));
          for (const cid of cardIds) {
            if (cid) removeLayer(doc, cid);
          }
          manifest.textMode = 'none';
        }
        delete manifest.headline;
        delete manifest.subBadge;
      } else {
        const existingText = doc.layers.find(
          l => (l as { id?: string }).id === 'headline-text'
        ) as Record<string, unknown> | undefined;
        const preset = TEXT_PRESET_STYLES[pseudoBet.textPreset];
        const { rect, align } = textBoxForLane(pseudoBet.textLane);
        const clampedRect = clampRectOutOfDurationCorner(rect);
        const existingTextTransform =
          existingText?.textTransform === 'none' ? 'none' : 'uppercase';
        const effectiveCaseStyle: HeadlineCaseStyle =
          validated.caseStyle ??
          (validated.emphasisStrategy === 'weight-hierarchy' ||
          existingTextTransform === 'none'
            ? 'mixed'
            : 'uppercase');
        const isZeroTextDoc =
          manifest.textMode === 'none' || (!existingText && !manifest.headline);
        const rawContent =
          validated.text !== undefined
            ? validated.text.trim()
            : isZeroTextDoc
              ? ''
              : String(existingText?.content ?? manifest.headline ?? '').trim();
        if (rawContent.length === 0) {
          await releaseClaim();
          return errRes(
            400,
            'INVALID_EDIT',
            'Provide non-empty text when restoring headline mode on a zero-text thumbnail'
          );
        }
        manifest.textMode = 'headline';
        // Recreate adaptive-scrim when restoring headline on a zero-text doc
        const hasScrim = doc.layers.some(
          l => (l as { id?: string }).id === 'adaptive-scrim'
        );
        if (!hasScrim) {
          const restoredScrim = scrimSpecForLane(pseudoBet);
          const scrimLayer = {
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
            fill: restoredScrim.color,
            stroke: 'transparent',
            strokeWidth: 0,
            scrimConfig: restoredScrim,
          } as unknown as Prisma.InputJsonObject;
          doc.layers.push(scrimLayer);
          const bgIdx = doc.layerOrder.indexOf('bg-plate');
          const insertIdx = bgIdx >= 0 ? bgIdx + 1 : 0;
          doc.layerOrder.splice(insertIdx, 0, 'adaptive-scrim');
        }
        const content =
          effectiveCaseStyle === 'mixed'
            ? rawContent
            : rawContent.toUpperCase();
        const hasTypoOverride =
          validated.accentWord !== undefined ||
          validated.accentColor !== undefined ||
          validated.pillColor !== undefined ||
          validated.tilt !== undefined ||
          validated.italic !== undefined ||
          validated.liftShadow !== undefined ||
          validated.strokeWeight !== undefined ||
          validated.fillStyle !== undefined ||
          validated.emphasisStrategy !== undefined ||
          validated.shadowStyle !== undefined ||
          validated.strokeStyle !== undefined ||
          validated.caseStyle !== undefined ||
          validated.fontFamily !== undefined ||
          validated.accentDecoration !== undefined ||
          validated.frameStyle !== undefined ||
          validated.frameColor !== undefined ||
          validated.theme !== undefined;
        // Validate explicit accentWord against headline tokens before mutating doc
        // so typos fail loudly instead of silently highlighting an unrelated word.
        if (
          validated.accentWord !== undefined &&
          validated.accentWord.trim().length > 0
        ) {
          const cleanedTarget = validated.accentWord.trim().toUpperCase();
          const bareTarget = cleanedTarget.replace(/[^A-Za-z0-9]/g, '');
          const contentTokens = [...content.matchAll(/\S+/g)].map(m => ({
            upper: m[0].toUpperCase(),
            bare: m[0].replace(/[^A-Za-z0-9]/g, '').toUpperCase(),
          }));
          const accentFound = contentTokens.some(
            t =>
              t.upper === cleanedTarget ||
              (bareTarget.length > 0 && t.bare === bareTarget)
          );
          if (!accentFound) {
            return errRes(
              400,
              'INVALID_EDIT',
              `accentWord "${validated.accentWord}" was not found in headline "${content}"`
            );
          }
        }
        const isAccentColorForText =
          validated.accentColor !== undefined &&
          validated.accentDecoration !== 'brush-underline' &&
          validated.frameStyle !== 'header-bar' &&
          validated.frameStyle !== 'editorial-card' &&
          validated.frameStyle !== 'outer-border';
        const hasStructuralTypoOverride =
          validated.emphasisStrategy !== undefined ||
          validated.accentWord !== undefined ||
          validated.pillColor !== undefined ||
          validated.fillStyle !== undefined ||
          validated.strokeStyle !== undefined ||
          validated.strokeWeight !== undefined ||
          validated.shadowStyle !== undefined ||
          validated.theme !== undefined ||
          isAccentColorForText;
        const existingTransform = existingText?.transform as
          | { rotation?: number }
          | undefined;
        const existingFill =
          typeof existingText?.fill === 'string' &&
          HEX_COLOR_RE.test(existingText.fill)
            ? existingText.fill
            : undefined;
        const existingFillGradient =
          existingText?.fillGradient &&
          typeof existingText.fillGradient === 'object'
            ? (existingText.fillGradient as { top: string; bottom: string })
            : undefined;
        const existingStroke =
          typeof existingText?.stroke === 'string' &&
          HEX_COLOR_RE.test(existingText.stroke)
            ? existingText.stroke
            : undefined;
        const existingStrokeWidth =
          typeof existingText?.strokeWidth === 'number' &&
          Number.isFinite(existingText.strokeWidth)
            ? existingText.strokeWidth
            : undefined;
        const existingHardShadow =
          existingText?.hardShadow &&
          typeof existingText.hardShadow === 'object'
            ? (existingText.hardShadow as {
                offsetX: number;
                offsetY: number;
                color: string;
              })
            : existingText?.hardShadow === null
              ? null
              : undefined;
        const existingExtrude3d =
          existingText?.extrude3d && typeof existingText.extrude3d === 'object'
            ? (existingText.extrude3d as {
                depth: number;
                dx: number;
                dy: number;
                color?: string;
              })
            : null;
        const existingRuns = Array.isArray(existingText?.styleRuns)
          ? existingText.styleRuns
          : undefined;
        const existingBg =
          typeof existingText?.backgroundColor === 'string'
            ? existingText.backgroundColor
            : undefined;
        const existingBgPad =
          typeof existingText?.backgroundPadding === 'number'
            ? existingText.backgroundPadding
            : undefined;
        const existingFontStyle =
          existingText?.fontStyle === 'italic' ? 'italic' : 'normal';
        const existingLiftShadow = existingText?.liftShadow === true;
        const existingTextDepth: HeadlineTextDepth =
          existingText?.textDepth === 'behind-subject'
            ? 'behind-subject'
            : 'front';
        const nextTextDepth: HeadlineTextDepth =
          validated.textDepth ?? existingTextDepth;
        const existingTheme: ThumbnailThemeMode =
          existingText?.theme === 'light' ? 'light' : 'dark';
        const nextTheme: ThumbnailThemeMode = validated.theme ?? existingTheme;
        const existingAccentDecoration: HeadlineAccentDecoration | undefined =
          existingText?.accentDecoration === 'brush-underline'
            ? 'brush-underline'
            : undefined;
        const existingAccentDecorationColor =
          typeof existingText?.accentDecorationColor === 'string' &&
          HEX_COLOR_RE.test(existingText.accentDecorationColor)
            ? existingText.accentDecorationColor
            : undefined;
        const existingBackingCard =
          existingText?.backingCard &&
          typeof existingText.backingCard === 'object'
            ? (existingText.backingCard as BackingCardConfig)
            : null;

        const existingFontFamilyRaw = existingText?.fontFamily;
        const allowedBundledFonts: readonly BundledFontFamily[] = [
          'Anton',
          'Bebas Neue',
          'Montserrat',
          'Bangers',
          'Playfair Display',
          'Black Ops One',
          'Chakra Petch',
          'JetBrains Mono',
          'Permanent Marker',
        ];
        const existingFontFamily: string | undefined =
          typeof existingFontFamilyRaw === 'string' &&
          ((allowedBundledFonts as readonly string[]).includes(
            existingFontFamilyRaw
          ) ||
            CUSTOM_FONT_ALIAS_RE.test(existingFontFamilyRaw))
            ? existingFontFamilyRaw
            : undefined;
        const existingFontWeight =
          typeof existingText?.fontWeight === 'number' &&
          Number.isFinite(existingText.fontWeight) &&
          existingText.fontWeight > 0
            ? existingText.fontWeight
            : undefined;
        let nextFontFamily: string =
          validated.fontFamily !== undefined && validated.fontFamily !== 'auto'
            ? (validated.fontFamily as BundledFontFamily)
            : validated.preset === undefined && existingFontFamily
              ? existingFontFamily
              : preset.fontFamily;
        let nextFontWeight =
          validated.preset === undefined &&
          (validated.fontFamily === undefined ||
            validated.fontFamily === 'auto' ||
            validated.fontFamily === existingFontFamily) &&
          existingFontWeight
            ? existingFontWeight
            : nextFontFamily === 'Montserrat'
              ? 900
              : nextFontFamily === 'Playfair Display'
                ? 900
                : nextFontFamily === 'JetBrains Mono'
                  ? 800
                  : nextFontFamily === 'Chakra Petch'
                    ? 700
                    : 400;
        let nextAccentDecoration: HeadlineAccentDecoration | undefined =
          validated.accentDecoration === 'none'
            ? undefined
            : (validated.accentDecoration ?? existingAccentDecoration);
        let nextAccentDecorationColor: string | undefined = nextAccentDecoration
          ? (validated.accentColor ??
            validated.frameColor ??
            existingAccentDecorationColor ??
            '#10B981')
          : undefined;
        let nextBackingCard: BackingCardConfig | null =
          validated.frameStyle === undefined
            ? existingBackingCard && validated.frameColor !== undefined
              ? { ...existingBackingCard, color: validated.frameColor }
              : existingBackingCard
            : validated.frameStyle === 'editorial-card'
              ? nextTheme === 'light'
                ? {
                    color: validated.frameColor ?? '#FFFFFF',
                    opacity: 0.96,
                    radius: 24,
                    borderColor: validated.accentColor ?? 'rgba(15,23,42,0.14)',
                  }
                : {
                    color: validated.frameColor ?? '#05070B',
                    opacity: 0.92,
                    radius: 24,
                    borderColor:
                      validated.accentColor ?? 'rgba(255,255,255,0.16)',
                  }
              : null;
        let nextTextTransform: 'uppercase' | 'none' =
          effectiveCaseStyle === 'mixed' ? 'none' : 'uppercase';
        let nextFill =
          validated.preset === undefined && existingFill
            ? existingFill
            : preset.fill;
        let nextFillGradient: { top: string; bottom: string } | undefined =
          validated.preset === undefined && validated.text === undefined
            ? existingFillGradient
            : undefined;
        let nextStroke =
          validated.preset === undefined && existingStroke
            ? existingStroke
            : preset.stroke;
        let nextStrokeWidth =
          validated.preset === undefined && existingStrokeWidth !== undefined
            ? existingStrokeWidth
            : preset.strokeWidth;
        let nextFontStyle: 'normal' | 'italic' =
          validated.italic !== undefined
            ? validated.italic
              ? 'italic'
              : 'normal'
            : existingFontStyle;
        let nextLiftShadow =
          validated.liftShadow !== undefined
            ? validated.liftShadow
            : existingLiftShadow;
        let nextHardShadow: {
          offsetX: number;
          offsetY: number;
          color: string;
        } | null =
          validated.preset === undefined && existingHardShadow !== undefined
            ? existingHardShadow
            : preset.hardShadow;
        let nextExtrude3d: {
          depth: number;
          dx: number;
          dy: number;
          color?: string | undefined;
        } | null = validated.preset === undefined ? existingExtrude3d : null;
        let nextSlabFit =
          validated.preset === undefined && existingText?.slabFit === true;
        let nextRotation =
          validated.tilt ??
          (typeof existingTransform?.rotation === 'number'
            ? existingTransform.rotation
            : 0);
        let nextBg: string | undefined =
          validated.preset === undefined ? existingBg : preset.highlightBg;
        let nextBgPad: number | undefined =
          validated.preset === undefined
            ? existingBgPad
            : preset.highlightBg
              ? 14
              : undefined;
        let nextStyleRuns: unknown[] | undefined =
          validated.preset === undefined && validated.text === undefined
            ? existingRuns
            : undefined;

        const headlineLineHeight = 0.88;
        const wrappedLines = wrapHeadlineLines(
          content,
          resolveHeadlineMaxChars(clampedRect.width, pseudoBet.textLane)
        );

        if (
          validated.preset === undefined &&
          existingFill &&
          !hasTypoOverride
        ) {
          // Preserve prior high-contrast palette choice (e.g. #38BDF8) when only editing text or lane
          nextFill = existingFill;
          nextFillGradient =
            validated.text === undefined ? existingFillGradient : undefined;
          nextBg = existingBg;
          nextBgPad = existingBgPad;
          nextStyleRuns =
            validated.text === undefined ? existingRuns : undefined;
        }

        if (
          validated.frameStyle === 'header-bar' ||
          validated.frameStyle === 'editorial-card'
        ) {
          nextRotation = validated.tilt ?? 0;
        }

        if (hasStructuralTypoOverride || validated.preset !== undefined) {
          const defaultCleanShadow: HeadlineShadowStyle =
            validated.strokeWeight === 'none' ||
            validated.strokeWeight === 'hairline' ||
            validated.strokeStyle === 'white-sticker' ||
            validated.emphasisStrategy === 'weight-hierarchy'
              ? 'soft-lift'
              : existingExtrude3d
                ? 'extrude-3d'
                : existingHardShadow && nextLiftShadow
                  ? 'dual'
                  : existingHardShadow
                    ? 'hard-sticker'
                    : nextLiftShadow
                      ? 'dual'
                      : 'hard-sticker';
          const inferredFillStyle = existingFillGradient
            ? 'gold-gradient'
            : 'solid';
          const inferredStrokeStyle =
            existingStroke?.toUpperCase() === '#FFFFFF'
              ? 'white-sticker'
              : 'dark';
          const overrideDna: TypographyDna = {
            emphasisStrategy:
              validated.emphasisStrategy ??
              (validated.pillColor
                ? 'accent-word-pill'
                : validated.accentWord || isAccentColorForText
                  ? 'accent-word-color'
                  : 'clean-impact'),
            emphasisWord: validated.accentWord ?? '',
            scaleBoost:
              validated.pillColor || validated.emphasisStrategy === 'line-split'
                ? 'uniform'
                : 'punch-boost',
            tilt: 'none',
            shadowStyle: validated.shadowStyle ?? defaultCleanShadow,
            strokeWeight:
              validated.strokeWeight ??
              (validated.strokeStyle === 'white-sticker' ? 'bold' : 'heavy'),
            italic: nextFontStyle === 'italic',
            fillStyle: validated.fillStyle ?? inferredFillStyle,
            strokeStyle: validated.strokeStyle ?? inferredStrokeStyle,
            caseStyle: effectiveCaseStyle,
            fontFamily:
              validated.fontFamily ??
              (validated.preset === undefined &&
              existingFontFamily &&
              !CUSTOM_FONT_ALIAS_RE.test(existingFontFamily)
                ? (existingFontFamily as HeadlineFontChoice)
                : 'auto'),
            accentDecoration: nextAccentDecoration ?? 'none',
            frameStyle:
              validated.frameStyle ??
              (existingBackingCard ? 'editorial-card' : 'none'),
            theme: nextTheme,
          };
          const scrim = scrimSpecForLane(pseudoBet);
          const typo = buildHeadlineTypographySpec({
            headline: content,
            preset,
            dna: overrideDna,
            wrappedLines,
            textAlign: align,
            palettePrimary:
              validated.preset === undefined && existingFill
                ? existingFill
                : preset.fill,
            paletteAccent: validated.pillColor ?? validated.accentColor,
            scrimColor: scrim.color,
            scrimOpacity: scrim.opacity,
          });
          const rebuildAll =
            validated.preset !== undefined || validated.theme !== undefined;
          const updateFill = rebuildAll || validated.fillStyle !== undefined;
          const updateStroke =
            rebuildAll ||
            validated.strokeStyle !== undefined ||
            validated.strokeWeight !== undefined;
          const updateShadow =
            rebuildAll ||
            validated.shadowStyle !== undefined ||
            validated.liftShadow !== undefined ||
            validated.strokeStyle !== undefined ||
            validated.strokeWeight !== undefined;
          const updateRuns =
            rebuildAll ||
            validated.emphasisStrategy !== undefined ||
            validated.accentWord !== undefined ||
            validated.pillColor !== undefined ||
            isAccentColorForText ||
            validated.text !== undefined;
          const updateBg = rebuildAll || validated.pillColor !== undefined;

          if (
            validated.fontFamily !== undefined ||
            rebuildAll ||
            (validated.emphasisStrategy !== undefined &&
              typo.fontFamilyOverride !== undefined)
          ) {
            const keepExistingCustomFont =
              validated.preset === undefined &&
              (validated.fontFamily === undefined ||
                validated.fontFamily === 'auto') &&
              existingFontFamily !== undefined &&
              CUSTOM_FONT_ALIAS_RE.test(existingFontFamily);
            nextFontFamily = keepExistingCustomFont
              ? existingFontFamily
              : (typo.fontFamilyOverride ?? preset.fontFamily);
            nextFontWeight =
              validated.preset === undefined &&
              validated.fontFamily === undefined &&
              existingFontFamily === nextFontFamily &&
              existingFontWeight
                ? existingFontWeight
                : (typo.fontWeightOverride ??
                  (nextFontFamily === 'Montserrat' ? 900 : 400));
          }
          nextFontStyle = typo.fontStyle;
          nextTextTransform = typo.textTransform ?? nextTextTransform;
          if (
            validated.tilt === undefined &&
            typo.rotation !== 0 &&
            rebuildAll
          ) {
            nextRotation = typo.rotation;
          }
          if (updateFill) {
            nextFill = typo.fill;
            nextFillGradient = typo.fillGradient;
          }
          if (updateStroke) {
            nextStroke = typo.stroke;
            nextStrokeWidth = typo.strokeWidth;
          }
          if (updateShadow) {
            nextHardShadow = typo.hardShadow;
            nextLiftShadow = typo.liftShadow;
            nextExtrude3d = typo.extrude3d ?? null;
          }
          if (updateRuns) {
            nextSlabFit = Boolean(typo.slabFit);
            nextStyleRuns = typo.styleRuns;
          }
          if (typo.accentDecoration) {
            nextAccentDecoration = typo.accentDecoration;
            nextAccentDecorationColor =
              validated.accentColor ??
              validated.frameColor ??
              typo.accentDecorationColor ??
              '#10B981';
          }
          if (validated.frameStyle === 'header-bar') {
            nextRotation = validated.tilt ?? 0;
          }
          if (validated.frameStyle === 'editorial-card') {
            nextRotation = validated.tilt ?? 0;
            nextBackingCard =
              nextTheme === 'light'
                ? {
                    color: validated.frameColor ?? '#FFFFFF',
                    opacity: 0.96,
                    radius: 24,
                    borderColor: validated.accentColor ?? 'rgba(15,23,42,0.14)',
                  }
                : {
                    color: validated.frameColor ?? '#05070B',
                    opacity: 0.92,
                    radius: 24,
                    borderColor:
                      validated.accentColor ?? 'rgba(255,255,255,0.16)',
                  };
          } else if (validated.frameStyle !== undefined) {
            nextBackingCard = null;
          }
          if (updateBg) {
            nextBg = typo.backgroundColor;
            nextBgPad = typo.backgroundPadding;
          }
        }

        const computedFontSize = computeHeadlineFontSize(
          content,
          pseudoBet.textLane,
          clampedRect,
          nextFontFamily,
          nextFontWeight,
          -1
        );

        upsertLayer(doc, 'headline-text', {
          ...makeBaseLayerFields(
            'headline-text',
            'Headline Text',
            'text',
            clampedRect
          ),
          transform: {
            ...clampedRect,
            rotation: nextRotation,
            scaleX: 1,
            scaleY: 1,
            skewX: 0,
            skewY: 0,
          },
          content,
          fontFamily: nextFontFamily,
          fontSize: computedFontSize,
          fontWeight: nextFontWeight,
          fontStyle: nextFontStyle,
          textAlign: align,
          verticalAlign: 'middle',
          fill: nextFill,
          ...(nextFillGradient ? { fillGradient: nextFillGradient } : {}),
          stroke: nextStroke,
          strokeWidth: nextStrokeWidth,
          outerStroke: nextStrokeWidth > 0,
          letterSpacing: -1,
          lineHeight: headlineLineHeight,
          textDecoration: 'none',
          textTransform: nextTextTransform,
          ...(nextBg
            ? { backgroundColor: nextBg, backgroundPadding: nextBgPad ?? 14 }
            : {}),
          ...(nextStyleRuns && nextStyleRuns.length > 0
            ? { styleRuns: nextStyleRuns }
            : {}),
          ...(nextExtrude3d ? { extrude3d: nextExtrude3d } : {}),
          ...(nextSlabFit ? { slabFit: true } : {}),
          ...(nextAccentDecoration
            ? {
                accentDecoration: nextAccentDecoration,
                accentDecorationColor: nextAccentDecorationColor ?? '#10B981',
              }
            : {}),
          ...(nextBackingCard ? { backingCard: nextBackingCard } : {}),
          theme: nextTheme,
          textDepth: nextTextDepth,
          hardShadow: nextHardShadow,
          liftShadow: nextLiftShadow,
        } as unknown as Prisma.InputJsonObject);
        const { effectiveLane } = reflowOverlaySiblings(doc, {
          pinnedLayerId: 'headline-text',
          lane: pseudoBet.textLane,
          faceBoxes: storedFaceBoxes,
          ...(storedAssetSlot ? { assetSlot: storedAssetSlot } : {}),
          allowFaceReflow:
            validated.lane === undefined && nextTextDepth !== 'behind-subject',
        });

        if (
          validated.subBadge !== undefined ||
          validated.subBadgeStyle !== undefined
        ) {
          const existingBadge = doc.layers.find(
            l => (l as { id?: string }).id === 'sub-badge'
          ) as
            | {
                content?: string;
                badgeStyle?: SubBadgeStyle;
                backgroundColor?: string;
              }
            | undefined;
          const targetBadgeText =
            validated.subBadge !== undefined
              ? validated.subBadge
              : (existingBadge?.content ?? '');
          if (targetBadgeText.length === 0) {
            removeLayer(doc, 'sub-badge');
            delete manifest.subBadge;
          } else {
            const hlAfter = doc.layers.find(
              l => (l as { id?: string }).id === 'headline-text'
            ) as
              | {
                  transform?: BoxRect;
                  fontSize?: number;
                  textAlign?: 'left' | 'center' | 'right';
                }
              | undefined;
            const hlRect = hlAfter?.transform ?? clampedRect;
            const hlAlign = hlAfter?.textAlign ?? align;
            const obstacles: BoxRect[] = [];
            for (const lid of ['screenshot-card', 'brand-logo']) {
              const lyr = doc.layers.find(
                l => (l as { id?: string }).id === lid
              ) as { transform?: BoxRect } | undefined;
              if (lyr?.transform) obstacles.push(lyr.transform);
            }
            const nextBadgeStyle: SubBadgeStyle =
              validated.subBadgeStyle ?? existingBadge?.badgeStyle ?? 'pill';
            const badge = buildSubBadgeLayer({
              badgeText: targetBadgeText,
              headlineRect: hlRect,
              headlineLineCount: Math.max(1, wrappedLines.length),
              headlineFontSize: hlAfter?.fontSize ?? computedFontSize,
              headlineLineHeight,
              align: hlAlign,
              accentColor:
                validated.pillColor ??
                validated.accentColor ??
                validated.frameColor ??
                (nextTheme === 'light' ? '#10B981' : '#F43F5E'),
              badgeStyle: nextBadgeStyle,
              obstacles,
              faceBoxes: storedFaceBoxes,
            });
            if (badge) {
              upsertLayer(doc, 'sub-badge', badge.layer);
              manifest.subBadge = targetBadgeText;
            } else {
              removeLayer(doc, 'sub-badge');
              warnings.push(
                'Sub-badge omitted because no collision-free space remained below the headline.'
              );
            }
          }
        }

        // Keep canvas background and adaptive scrim synced with theme
        doc.canvas = {
          width: doc.canvas?.width ?? CANVAS_WIDTH,
          height: doc.canvas?.height ?? CANVAS_HEIGHT,
          backgroundColor: nextTheme === 'light' ? '#FFFFFF' : '#0F1117',
        };
        if (validated.theme !== undefined) {
          const scrimLayer = doc.layers.find(
            l => (l as { id?: string }).id === 'adaptive-scrim'
          ) as
            | { scrimConfig?: Record<string, unknown>; fill?: string }
            | undefined;
          const hasOpaqueLightFrame =
            nextTheme === 'light' &&
            (validated.frameStyle === 'header-bar' ||
              validated.frameStyle === 'editorial-card');
          const nextScrimCol = nextTheme === 'light' ? '#FFFFFF' : '#05070B';
          const nextScrimOp =
            nextTheme === 'light' ? (hasOpaqueLightFrame ? 0 : 0.92) : 0.85;
          if (scrimLayer?.scrimConfig) {
            scrimLayer.fill = nextScrimCol;
            scrimLayer.scrimConfig = {
              ...scrimLayer.scrimConfig,
              color: nextScrimCol,
              opacity: nextScrimOp,
            };
          }
        }

        // Give opaque editorial backing card clean >=24px breathing room above screenshot-card
        if (nextBackingCard) {
          const hlLayer = doc.layers.find(
            l => (l as { id?: string }).id === 'headline-text'
          ) as { transform?: BoxRect } | undefined;
          const shotLayer = doc.layers.find(
            l => (l as { id?: string }).id === 'screenshot-card'
          ) as { transform?: BoxRect } | undefined;
          if (hlLayer?.transform && shotLayer?.transform) {
            const hl = hlLayer.transform;
            const sh = shotLayer.transform;
            const horizOverlap =
              sh.x < hl.x + hl.width + 24 && sh.x + sh.width + 24 > hl.x;
            const minShotY = hl.y + hl.height + 24;
            if (horizOverlap && sh.y < minShotY) {
              sh.y = Math.max(
                0,
                Math.min(CANVAS_HEIGHT - sh.height - 24, minShotY)
              );
            }
          }
        }

        // Apply Wave 2B frame styles (header-bar / outer-border / editorial-card / none)
        if (validated.frameStyle === 'outer-border') {
          removeLayer(doc, 'header-bar');
          const borderCol =
            validated.frameColor ?? validated.accentColor ?? '#F97316';
          upsertLayer(doc, 'frame-border', {
            ...makeBaseLayerFields('frame-border', 'Frame Border', 'shape', {
              x: 0,
              y: 0,
              width: CANVAS_WIDTH,
              height: CANVAS_HEIGHT,
            }),
            shapeType: 'rectangle',
            fill: borderCol,
            stroke: 'transparent',
            strokeWidth: 0,
            frameBorderConfig: {
              color: borderCol,
              thickness: 18,
              radius: 20,
            },
          } as unknown as Prisma.InputJsonObject);
          doc.layerOrder = [
            ...doc.layerOrder.filter(id => id !== 'frame-border'),
            'frame-border',
          ];
        } else if (validated.frameStyle === 'header-bar') {
          removeLayer(doc, 'frame-border');
          const barCol =
            validated.frameColor ??
            (nextTheme === 'light' ? '#FFFFFF' : '#090D16');
          const barH = 224;
          upsertLayer(
            doc,
            'header-bar',
            {
              ...makeBaseLayerFields('header-bar', 'Header Bar', 'shape', {
                x: 0,
                y: 0,
                width: CANVAS_WIDTH,
                height: barH,
              }),
              shapeType: 'rectangle',
              fill: barCol,
              stroke: 'transparent',
              strokeWidth: 0,
              headerBarConfig: {
                color: barCol,
                height: barH,
                accentLineColor:
                  validated.accentColor ??
                  (nextTheme === 'light' ? '#10B981' : '#EF4444'),
              },
            } as unknown as Prisma.InputJsonObject,
            Math.min(2, doc.layerOrder.length)
          );
        } else if (
          validated.frameStyle === 'editorial-card' ||
          validated.frameStyle === 'none'
        ) {
          removeLayer(doc, 'frame-border');
          removeLayer(doc, 'header-bar');
        } else if (validated.frameColor !== undefined) {
          const existingBorder = doc.layers.find(
            l => (l as { id?: string }).id === 'frame-border'
          ) as
            | { fill?: string; frameBorderConfig?: { color?: string } }
            | undefined;
          if (existingBorder?.frameBorderConfig) {
            existingBorder.fill = validated.frameColor;
            existingBorder.frameBorderConfig.color = validated.frameColor;
          }
          const existingHeader = doc.layers.find(
            l => (l as { id?: string }).id === 'header-bar'
          ) as
            | { fill?: string; headerBarConfig?: { color?: string } }
            | undefined;
          if (existingHeader?.headerBarConfig) {
            existingHeader.fill = validated.frameColor;
            existingHeader.headerBarConfig.color = validated.frameColor;
          }
        }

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
        const existingCallout = doc.layers.find(
          l => (l as { id?: string }).id === 'callout-shape'
        ) as
          | {
              transform?: {
                x: number;
                y: number;
                width: number;
                height: number;
              };
              calloutDirection?: 'left-to-right' | 'right-to-left';
              curveBend?: number;
            }
          | undefined;
        const w =
          validated.width !== undefined
            ? Math.max(
                60,
                Math.min(
                  CANVAS_WIDTH - 32,
                  Math.round(validated.width * CANVAS_WIDTH)
                )
              )
            : (existingCallout?.transform?.width ??
              Math.round(0.18 * CANVAS_WIDTH));
        const h =
          validated.height !== undefined
            ? Math.max(
                40,
                Math.min(
                  CANVAS_HEIGHT - 32,
                  Math.round(validated.height * CANVAS_HEIGHT)
                )
              )
            : (existingCallout?.transform?.height ??
              Math.round(0.18 * CANVAS_HEIGHT));
        const rawX =
          validated.x !== undefined
            ? Math.round(validated.x * CANVAS_WIDTH)
            : (existingCallout?.transform?.x ??
              Math.round(0.42 * CANVAS_WIDTH));
        const rawY =
          validated.y !== undefined
            ? Math.round(validated.y * CANVAS_HEIGHT)
            : (existingCallout?.transform?.y ??
              Math.round(0.32 * CANVAS_HEIGHT));
        const rect = clampRectOutOfDurationCorner({
          x: Math.max(16, Math.min(CANVAS_WIDTH - w - 16, rawX)),
          y: Math.max(16, Math.min(CANVAS_HEIGHT - h - 16, rawY)),
          width: w,
          height: h,
        });
        const col =
          validated.color ??
          (validated.calloutStyle === 'arrow-hand-drawn'
            ? '#FFD600'
            : '#EF4444');
        const isPointerArrow =
          validated.calloutStyle === 'arrow-curved' ||
          validated.calloutStyle === 'arrow-hand-drawn';
        upsertLayer(doc, 'callout-shape', {
          ...makeBaseLayerFields('callout-shape', 'Callout', 'shape', rect),
          shapeType:
            validated.calloutStyle === 'circle-highlight'
              ? 'ellipse'
              : validated.calloutStyle === 'arrow-bold' || isPointerArrow
                ? 'arrow'
                : 'rectangle',
          fill: col,
          stroke: isPointerArrow ? '#0A0A0A' : col,
          strokeWidth: isPointerArrow ? 4 : 8,
          calloutStyle: validated.calloutStyle,
          ...(isPointerArrow
            ? {
                calloutDirection:
                  existingCallout?.calloutDirection ?? 'left-to-right',
                curveBend: existingCallout?.curveBend ?? 0.36,
              }
            : {}),
        } as unknown as Prisma.InputJsonObject);
      }
    } else if (validated.scope === 'social-card') {
      if (validated.remove) {
        removeLayer(doc, 'social-card');
      } else {
        const existingCard = doc.layers.find(
          l => (l as { id?: string }).id === 'social-card'
        ) as
          | {
              transform?: {
                x: number;
                y: number;
                width: number;
                height: number;
                rotation?: number;
              };
              socialCardConfig?: {
                author: string;
                handle?: string;
                quote: string;
                theme: 'light' | 'dark';
                badgeLabel?: string;
                verified?: boolean;
                accentColor?: string;
              };
            }
          | undefined;
        const prevCfg = existingCard?.socialCardConfig;
        const nextQuote = validated.quote ?? prevCfg?.quote ?? '';
        if (!nextQuote.trim()) {
          await releaseClaim();
          return errRes(
            400,
            'INVALID_EDIT',
            'social-card requires a non-empty quote when creating a new card'
          );
        }
        const nextTheme: 'light' | 'dark' =
          validated.theme ?? prevCfg?.theme ?? 'light';
        const w =
          validated.width !== undefined
            ? Math.max(
                240,
                Math.min(820, Math.round(validated.width * CANVAS_WIDTH))
              )
            : (existingCard?.transform?.width ?? 520);
        const h =
          validated.height !== undefined
            ? Math.max(
                140,
                Math.min(440, Math.round(validated.height * CANVAS_HEIGHT))
              )
            : (existingCard?.transform?.height ?? 230);
        const defaultRect =
          !existingCard &&
          validated.x === undefined &&
          validated.y === undefined
            ? computeDefaultSocialCardRect(doc, w, h, storedFaceBoxes)
            : null;
        const x =
          validated.x !== undefined
            ? Math.max(
                16,
                Math.min(
                  CANVAS_WIDTH - w - 16,
                  Math.round(validated.x * CANVAS_WIDTH)
                )
              )
            : (existingCard?.transform?.x ??
              defaultRect?.x ??
              Math.round((CANVAS_WIDTH - w) / 2));
        const y =
          validated.y !== undefined
            ? Math.max(
                16,
                Math.min(
                  CANVAS_HEIGHT - h - 16,
                  Math.round(validated.y * CANVAS_HEIGHT)
                )
              )
            : (existingCard?.transform?.y ??
              defaultRect?.y ??
              Math.round((CANVAS_HEIGHT - h) / 2));
        const rect = clampRectOutOfDurationCorner({
          x,
          y,
          width: w,
          height: h,
        });
        upsertLayer(doc, 'social-card', {
          ...makeBaseLayerFields(
            'social-card',
            'Social Quote Card',
            'shape',
            rect
          ),
          transform: {
            ...rect,
            rotation: existingCard?.transform?.rotation ?? -2,
            scaleX: 1,
            scaleY: 1,
            skewX: 0,
            skewY: 0,
          },
          shapeType: 'rectangle',
          fill: nextTheme === 'light' ? '#FFFFFF' : '#0F1419',
          stroke: nextTheme === 'light' ? '#E2E8F0' : '#2F3336',
          strokeWidth: 2,
          cornerRadius: 20,
          socialCardConfig: {
            author: validated.author ?? prevCfg?.author ?? 'Creator',
            ...(validated.handle !== undefined
              ? validated.handle
                ? { handle: validated.handle }
                : {}
              : prevCfg?.handle
                ? { handle: prevCfg.handle }
                : {}),
            quote: nextQuote,
            theme: nextTheme,
            ...(validated.badgeLabel !== undefined
              ? validated.badgeLabel
                ? { badgeLabel: validated.badgeLabel }
                : {}
              : prevCfg?.badgeLabel
                ? { badgeLabel: prevCfg.badgeLabel }
                : {}),
            verified: validated.verified ?? prevCfg?.verified ?? false,
            accentColor: validated.color ?? prevCfg?.accentColor ?? '#0EA5E9',
          },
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

    // Lazy-cached foreground subject matte for "Text Behind Subject" depth sandwiching
    let foregroundSubjectBuffer: Buffer | undefined;
    const currentPlateHash = computePlateHash(basePlateBuffer);
    const headlineLayerAfter = doc.layers.find(
      l => (l as { id?: string }).id === 'headline-text'
    ) as { textDepth?: HeadlineTextDepth } | undefined;
    const effectiveTextDepth: HeadlineTextDepth =
      headlineLayerAfter?.textDepth === 'behind-subject'
        ? 'behind-subject'
        : 'front';

    if (effectiveTextDepth === 'behind-subject' && headlineLayerAfter) {
      const existingFgLayer = doc.layers.find(
        l => (l as { id?: string }).id === 'foreground-subject'
      ) as { src?: string; plateHash?: string } | undefined;
      const cachedSrc =
        !isPixelScope(validated.scope) &&
        existingFgLayer?.src &&
        existingFgLayer.plateHash === currentPlateHash
          ? existingFgLayer.src
          : !isPixelScope(validated.scope) &&
              typeof manifest.foregroundMatteUrl === 'string' &&
              manifest.foregroundMattePlateHash === currentPlateHash
            ? manifest.foregroundMatteUrl
            : undefined;

      let fgSrc = cachedSrc;
      if (cachedSrc) {
        const cachedBuf = await resolveBuffer(cachedSrc);
        if (cachedBuf && cachedBuf.length > 0) {
          foregroundSubjectBuffer = cachedBuf;
        } else {
          fgSrc = undefined;
        }
      }

      if (!foregroundSubjectBuffer) {
        if (deps.extractForegroundMatte || falService.isConfigured()) {
          try {
            const matteFn =
              deps.extractForegroundMatte ?? extractForegroundSubjectMatte;
            const matte = await matteFn({
              basePlateBuffer,
              cacheScope: userId,
            });
            const fgDataUri = `data:image/png;base64,${matte.cutoutBuffer.toString('base64')}`;
            const fgUpload = await uploadImageBuffer(
              matte.cutoutBuffer,
              `fg-matte-${uuidv4()}`,
              fgDataUri
            );
            cleanupIds.push(fgUpload.publicId);
            fgSrc = fgUpload.imageUrl;
            foregroundSubjectBuffer = matte.cutoutBuffer;
            if (!isDataUri(fgUpload.imageUrl)) {
              manifest.foregroundMatteUrl = fgUpload.imageUrl;
              manifest.foregroundMattePlateHash = currentPlateHash;
            }
          } catch (matteErr) {
            logger.warn(
              'Surgical edit foreground matting failed; falling back to front text depth',
              {
                userId,
                thumbnailId,
                error:
                  matteErr instanceof Error
                    ? matteErr.message
                    : String(matteErr),
              }
            );
            headlineLayerAfter.textDepth = 'front';
            warnings.push(
              'Foreground subject matting failed; kept headline text in front.'
            );
          }
        } else {
          headlineLayerAfter.textDepth = 'front';
          warnings.push(
            'Foreground subject matting is not configured; kept headline text in front.'
          );
        }
      }

      if (foregroundSubjectBuffer && fgSrc) {
        upsertLayer(doc, 'foreground-subject', {
          ...makeBaseLayerFields(
            'foreground-subject',
            'Subject Foreground',
            'image',
            {
              x: 0,
              y: 0,
              width: CANVAS_WIDTH,
              height: CANVAS_HEIGHT,
            }
          ),
          visible: true,
          src: fgSrc,
          plateHash: currentPlateHash,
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
        } as unknown as Prisma.InputJsonObject);
        // Position foreground-subject immediately after headline-text in layerOrder
        const orderWithoutFg = doc.layerOrder.filter(
          id => id !== 'foreground-subject'
        );
        const hlIdx = orderWithoutFg.indexOf('headline-text');
        if (hlIdx >= 0) {
          orderWithoutFg.splice(hlIdx + 1, 0, 'foreground-subject');
        } else {
          orderWithoutFg.push('foreground-subject');
        }
        doc.layerOrder = orderWithoutFg;

        try {
          const metrics = await measureHeadlineSubjectOcclusion(
            doc,
            foregroundSubjectBuffer
          );
          if (
            metrics.subjectCoverageRatio < 0.02 ||
            metrics.subjectCoverageRatio > 0.95
          ) {
            headlineLayerAfter.textDepth = 'front';
            const fgLayerRef = doc.layers.find(
              l => (l as { id?: string }).id === 'foreground-subject'
            ) as { visible?: boolean } | undefined;
            if (fgLayerRef) fgLayerRef.visible = false;
            foregroundSubjectBuffer = undefined;
            warnings.push(
              'Could not isolate a clean foreground subject for behind-subject depth; kept text in front.'
            );
          } else if (metrics.totalOverlapRatio > 0.3) {
            warnings.push(
              `Subject covers ${Math.round(metrics.totalOverlapRatio * 100)}% of headline glyphs — consider moving the headline lane or nudging text position in Studio.`
            );
          }
        } catch (occErr) {
          logger.warn('Surgical edit occlusion measurement failed', {
            userId,
            thumbnailId,
            error: occErr instanceof Error ? occErr.message : String(occErr),
          });
        }
      }
    } else if (effectiveTextDepth === 'front') {
      const existingFgLayer = doc.layers.find(
        l => (l as { id?: string }).id === 'foreground-subject'
      ) as { visible?: boolean } | undefined;
      if (existingFgLayer) {
        existingFgLayer.visible = false;
      }
    }

    const textureBase64ByLayerId: Record<string, string> = {};
    if (getTypographyFeatureFlags().textureFills) {
      const hlLayer = doc.layers.find(
        l => (l as { id?: string }).id === 'headline-text'
      ) as { visible?: boolean; fillTexture?: unknown } | undefined;
      if (hlLayer?.visible !== false && hlLayer?.fillTexture) {
        const parsedTex = TextFillTextureSchema.safeParse(hlLayer.fillTexture);
        if (
          parsedTex.success &&
          parsedTex.data.kind === 'custom' &&
          parsedTex.data.assetId
        ) {
          try {
            const record = await getBrandKitService().getTextTextureForUser(
              parsedTex.data.assetId,
              userId
            );
            if (record?.url) {
              const texBuf = await safeFetchBuffer(record.url, {
                maxBytes: 2 * 1024 * 1024,
                timeoutMs: 10_000,
              });
              textureBase64ByLayerId['headline-text'] =
                texBuf.toString('base64');
            }
          } catch (texErr) {
            logger.warn(
              'Custom text texture fetch failed during surgical edit; falling back to base fill',
              {
                userId,
                thumbnailId,
                assetId: parsedTex.data.assetId,
                error:
                  texErr instanceof Error ? texErr.message : String(texErr),
              }
            );
          }
        }
      }
    }

    const customFontTempPaths: string[] = [];
    const customFontPathsByAlias: Record<string, string> = {};
    if (getTypographyFeatureFlags().customFonts) {
      const requestedAliases = new Set<string>();
      for (const layer of doc.layers) {
        const l = layer as { visible?: boolean; fontFamily?: unknown };
        if (
          l?.visible !== false &&
          typeof l?.fontFamily === 'string' &&
          CUSTOM_FONT_ALIAS_RE.test(l.fontFamily)
        ) {
          requestedAliases.add(l.fontFamily);
        }
      }

      if (requestedAliases.size > 0) {
        const fontSub = await getCurrentSubscription(userId);
        const fontPaidActive = fontSub
          ? isPaidSubscriptionActive(fontSub)
          : false;
        const fontEntitlements = getTypographyEntitlements(
          fontSub?.planType,
          fontPaidActive
        );
        if (fontEntitlements.customFontUploads > 0) {
          const brandKitSvc = getBrandKitService();
          const fetchResults = await Promise.allSettled(
            Array.from(requestedAliases).map(async alias => {
              const fontRecord = await brandKitSvc.getCustomFontByAliasForUser(
                alias,
                userId
              );
              if (!fontRecord) return null;
              const downloadUrl =
                typeof brandKitSvc.resolveCustomFontDownloadUrl === 'function'
                  ? brandKitSvc.resolveCustomFontDownloadUrl(fontRecord)
                  : fontRecord.fileUrl;
              if (!downloadUrl) return null;
              const fontBuf = await safeFetchBuffer(downloadUrl, {
                maxBytes: CUSTOM_FONT_MAX_BYTES,
                timeoutMs: 5_000,
              });
              const ext = fontRecord.fontFormat === 'otf' ? 'otf' : 'ttf';
              const tempPath = path.join(
                os.tmpdir(),
                `tp-render-font-${uuidv4()}.${ext}`
              );
              await fs.promises.writeFile(tempPath, fontBuf, {
                mode: 0o600,
              });
              return { alias, tempPath };
            })
          );
          const aliasesList = Array.from(requestedAliases);
          fetchResults.forEach((result, idx) => {
            if (result.status === 'fulfilled' && result.value) {
              customFontTempPaths.push(result.value.tempPath);
              customFontPathsByAlias[result.value.alias] =
                result.value.tempPath;
            } else if (result.status === 'rejected') {
              logger.warn(
                'Custom font fetch failed during surgical edit; falling back to bundled fonts',
                {
                  userId,
                  thumbnailId,
                  alias: aliasesList[idx],
                  error:
                    result.reason instanceof Error
                      ? result.reason.message
                      : String(result.reason),
                }
              );
            }
          });
        }
      }
    }

    const renderer = deps.renderPreview ?? renderLayeredPreviewPng;
    let composited: Buffer;
    try {
      composited = await renderer({
        basePlateBuffer,
        doc,
        ...(screenshotBuffer ? { screenshotBuffer } : {}),
        ...(logoBuffer ? { logoBuffer } : {}),
        ...(foregroundSubjectBuffer ? { foregroundSubjectBuffer } : {}),
        ...(Object.keys(textureBase64ByLayerId).length > 0
          ? { textureBase64ByLayerId }
          : {}),
        ...(customFontTempPaths.length > 0
          ? {
              fontFiles: [...BUNDLED_FONT_FILES, ...customFontTempPaths],
              customFontPathsByAlias,
            }
          : {}),
      });
    } finally {
      await Promise.allSettled(
        customFontTempPaths.map(p => fs.promises.unlink(p))
      );
    }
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
