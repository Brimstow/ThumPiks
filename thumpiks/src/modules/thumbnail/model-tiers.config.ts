/**
 * Model Tier Configuration — Backend Single Source of Truth
 *
 * This file is the ONLY place where tier metadata lives. The frontend
 * fetches it via GET /api/thumbnails/ai/models. There is no duplicate
 * config in the frontend codebase.
 *
 * Pattern: LibreChat's server-config-driven model specs — the backend
 * owns model IDs, labels, credits, estimated times, and badges. The
 * frontend renders whatever the backend returns.
 *
 * To swap a model: change ONE line here. Zero frontend changes.
 *
 * Naming convention:
 *   - Tier names are YOUR brand  → "ThumPiks Flash", "ThumPiks Standard", "ThumPiks Pro"
 *   - Model names are the engine → "FLUX.2 Klein", "Gemini 2.5 Flash Image", etc.
 */

// ============================================
// TYPES
// ============================================

export type ModelTierId = 'flash' | 'standard' | 'pro';

export const VALID_TIERS: readonly ModelTierId[] = [
  'flash',
  'standard',
  'pro',
] as const;

export type TierValidationResult =
  | {
      ok: true;
      tier: ModelTierId;
      wasExplicit: boolean;
      allowedTiers: readonly ModelTierId[];
    }
  | {
      ok: false;
      code: 'INVALID_TIER';
      error: string;
      allowedTiers: readonly ModelTierId[];
    };

export type TieredToolId =
  | 'generate'
  | 'generate-text'
  | 'inpaint'
  | 'face-swap'
  | 'upscale';

export type FlatToolId =
  | 'remove-bg'
  | 'enhance'
  | 'expand'
  | 'segment'
  | 'decompose'
  | 'decompose-multi'
  | 'decompose-full'
  | 'magic-grab'
  | 'magic-grab-cutout'
  | 'grab-text'
  | 'grab-text-ocr'
  | 'vision';

/**
 * Configuration for a non-tiered AI tool that uses a single fixed model
 * and flat credit cost.
 */
export interface FlatToolConfig {
  toolId: FlatToolId;
  credits: number;
  modelLabel: string;
  estimatedTime: string;
}

/**
 * A single tier definition with all UI metadata.
 * This is exactly what the frontend receives and renders.
 */
export interface TierDefinition {
  /** Tier identifier */
  id: ModelTierId;
  /** User-facing tier name (e.g. "ThumPiks Flash") */
  label: string;
  /** Emoji/icon for the tier */
  icon: string;
  /** Short tagline shown below the tier name */
  tagline: string;
  /** The actual model ID sent to the AI provider */
  modelId: string;
  /** Human-readable model name — the "Intel Inside" label */
  modelLabel: string;
  /** Credit cost per generation */
  credits: number;
  /** Human-readable estimated time (e.g. "~3s") */
  estimatedTime: string;
  /** Whether this is the default selection */
  isDefault?: boolean;
  /** Optional badge text (e.g. "Most Popular") */
  badge?: string;
  /** Optional capability metadata (e.g. { maxScale: '4x' } for upscale) */
  capabilities?: Record<string, unknown>;
  /** Vision-capable model ID for multimodal requests (image + text). When set,
   *  the controller auto-selects this model if the request includes an image. */
  visionModelId?: string;
  /** Human-readable label for the vision model (e.g. "Qwen 3.5 Flash VL") */
  visionModelLabel?: string;
}

/**
 * Complete tier configuration for one AI tool.
 */
export interface ToolTierConfig {
  toolId: TieredToolId;
  tiers: TierDefinition[];
  defaultTierId: ModelTierId;
}

/**
 * Shape of the full API response from GET /api/thumbnails/ai/models
 */
export interface AIToolModelsAPIResponse {
  /** Per-tool tier configurations (the primary payload) */
  tiers: Record<TieredToolId, ToolTierConfig>;
  /** Non-tiered AI tools with fixed model and flat credit cost */
  flatTools: Record<FlatToolId, FlatToolConfig>;
  /** Whether the AI service is configured (has API key) */
  configured: boolean;
  /** Set of tool IDs that support tier selection */
  tieredToolIds: TieredToolId[];
}

// ============================================
// PROVIDER MODEL CATALOGS (DRY - Single Source of Truth)
// ============================================

/**
 * Available AI providers and their model offerings.
 * Each provider has models mapped to quality tiers (flash/standard/pro).
 */
type AIProvider = 'comet' | 'zenmux' | 'openrouter';

/**
 * Provider-specific model catalogs.
 * IMPORTANT: This is the ONLY place where model IDs are defined.
 * Do NOT hardcode model IDs anywhere else in tier configurations.
 */
const PROVIDER_MODELS: Record<AIProvider, Record<ModelTierId, string>> = {
  comet: {
    flash: 'flux-schnell',
    standard: 'flux-dev',
    pro: 'flux-pro',
  },
  zenmux: {
    flash: 'google/gemini-2.5-flash-image',
    standard: 'google/gemini-2.5-flash-image',
    pro: 'google/gemini-3-pro-image-preview',
  },
  openrouter: {
    flash: 'black-forest-labs/flux-3-1-image',
    standard: 'bytedance-seed/seedream-5-5',
    pro: 'google/gemini-nano-banana-3',
  },
};

/**
 * Human-readable model labels for each provider's models.
 * Displayed in the UI as "Powered by {label}"
 */
const PROVIDER_MODEL_LABELS: Record<AIProvider, Record<ModelTierId, string>> = {
  comet: {
    flash: 'FLUX Schnell',
    standard: 'FLUX Dev',
    pro: 'FLUX Pro',
  },
  zenmux: {
    flash: 'Gemini 2.5 Flash Image',
    standard: 'Gemini 2.5 Flash Image',
    pro: 'Gemini 3 Pro Image',
  },
  openrouter: {
    flash: 'FLUX 3.1 Fast',
    standard: 'Seedream 5.5',
    pro: 'Nano Banana 3',
  },
};

/**
 * Global tier-to-provider mapping (SINGLE SOURCE OF TRUTH)
 *
 * Change ONE line here to switch ALL tools using that tier to a different provider.
 * All three tiers run through OpenRouter's unified API (single OPENROUTER_API_KEY).
 */
const TIER_PROVIDER_MAP: Record<ModelTierId, AIProvider> = {
  flash: 'openrouter', // Fast, low-cost - FLUX 3.1 Image (low quality)
  standard: 'openrouter', // Balanced - ByteDance Seedream 5.5
  pro: 'openrouter', // Frontier quality - Google Nano Banana 3
};

// ============================================
// VISION TEXT MODELS (for generate-text with image input)
// ============================================

/**
 * Vision-capable models for text generation when an image is provided.
 * These models can analyze images and generate text suggestions in a single call.
 *
 * Flash    → Qwen 3.7 Flash VL: ultra-low-cost multimodal ($0.03/$0.13 per 1M)
 * Standard → DeepSeek V4.1 Flash: native vision + strong reasoning ($0.13/$0.59 per 1M)
 * Pro      → Qwen 3.8 Flash VL: flagship fast multimodal ($0.15/$0.47 per 1M)
 */
const VISION_TEXT_MODELS: Record<ModelTierId, string> = {
  flash: 'qwen/qwen3.7-flash',
  standard: 'deepseek/deepseek-v4.1-flash',
  pro: 'qwen/qwen3.8-flash',
};

const VISION_TEXT_MODEL_LABELS: Record<ModelTierId, string> = {
  flash: 'Qwen 3.7 Flash VL',
  standard: 'DeepSeek V4.1 Flash',
  pro: 'Qwen 3.8 Flash VL',
};

/**
 * Resolve the model ID for a specific tier.
 * This is the centralized lookup that prevents model ID duplication.
 */
function getModelForTier(tierId: ModelTierId): string {
  const provider = TIER_PROVIDER_MAP[tierId];
  return PROVIDER_MODELS[provider][tierId];
}

/**
 * Resolve the model label for a specific tier.
 * Returns the human-readable model name for UI display.
 */
function getModelLabelForTier(tierId: ModelTierId): string {
  const provider = TIER_PROVIDER_MAP[tierId];
  return PROVIDER_MODEL_LABELS[provider][tierId];
}

/**
 * Get the provider that will handle requests for a specific tier.
 * Used by the controller to route requests to the correct AI service.
 */
export function getProviderForTier(tierId: ModelTierId): AIProvider {
  return TIER_PROVIDER_MAP[tierId];
}

// ============================================
// TIER BASE TEMPLATES
// ============================================

const TIER_BASE: Record<
  ModelTierId,
  Pick<TierDefinition, 'id' | 'label' | 'icon'>
> = {
  flash: {
    id: 'flash',
    label: 'ThumPiks Flash',
    icon: '⚡',
  },
  standard: {
    id: 'standard',
    label: 'ThumPiks Standard',
    icon: '⭐',
  },
  pro: {
    id: 'pro',
    label: 'ThumPiks Pro',
    icon: '💎',
  },
};

// ============================================
// TOOL TIER CONFIGURATIONS
// ============================================

/**
 * Text-to-image generation tiers.
 *
 * Flash    → FLUX 3.1 Fast (OpenRouter): fastest, low-cost, quick iterations
 * Standard → Seedream 5.5 (OpenRouter): balanced quality and speed (default)
 * Pro      → Nano Banana 3 (OpenRouter): frontier quality, 2K/4K support
 *
 * NOTE: Model IDs are resolved via TIER_PROVIDER_MAP. To change providers,
 * update TIER_PROVIDER_MAP at the top of this file.
 */
const generateTiers: ToolTierConfig = {
  toolId: 'generate',
  defaultTierId: 'standard',
  tiers: [
    {
      ...TIER_BASE.flash,
      tagline: 'Fast iterations, good quality',
      modelId: getModelForTier('flash'),
      modelLabel: getModelLabelForTier('flash'),
      credits: 4,
      estimatedTime: '~3s',
    },
    {
      ...TIER_BASE.standard,
      tagline: 'Balanced quality and speed',
      modelId: getModelForTier('standard'),
      modelLabel: getModelLabelForTier('standard'),
      credits: 10,
      estimatedTime: '~8s',
      isDefault: true,
      badge: 'Most Popular',
    },
    {
      ...TIER_BASE.pro,
      tagline: 'Best quality, 2K/4K output',
      modelId: getModelForTier('pro'),
      modelLabel: getModelLabelForTier('pro'),
      credits: 20,
      estimatedTime: '~15s',
      badge: 'Best Quality',
    },
  ],
};

/**
 * Inpainting / image editing tiers.
 *
 * Flash    → MAI-Image 2.7 Flash (OpenRouter): #8 Editing Elo at ~$0.01/img
 * Standard → Seedream 5.5 (OpenRouter): cinematic blending & lighting (default)
 * Pro      → Nano Banana 3 (OpenRouter): frontier precision + typography
 *
 * NOTE: Standard/Pro model IDs are resolved via TIER_PROVIDER_MAP.
 */
const inpaintTiers: ToolTierConfig = {
  toolId: 'inpaint',
  defaultTierId: 'standard',
  tiers: [
    {
      ...TIER_BASE.flash,
      tagline: 'Quick edits, good for text overlays',
      modelId: 'microsoft/mai-image-2.7-flash', // Special case: #8 Editing Elo at $0.01/img
      modelLabel: 'MAI-Image 2.7 Flash',
      credits: 4,
      estimatedTime: '~5s',
    },
    {
      ...TIER_BASE.standard,
      tagline: 'Context-aware, natural blending',
      modelId: getModelForTier('standard'),
      modelLabel: getModelLabelForTier('standard'),
      credits: 10,
      estimatedTime: '~10s',
      isDefault: true,
      badge: 'Recommended',
    },
    {
      ...TIER_BASE.pro,
      tagline: 'Premium precision editing',
      modelId: getModelForTier('pro'),
      modelLabel: getModelLabelForTier('pro'),
      credits: 20,
      estimatedTime: '~15s',
      badge: 'Most Precise',
    },
  ],
};

/**
 * Face swap tiers.
 *
 * Flash    → InsightFace inswapper (Replicate): fast landmark-based swap, ~3s
 * Standard → Seedream 5.5 (OpenRouter multi-ref): natural lighting & expressions (default)
 * Pro      → Nano Banana 3 (OpenRouter multi-ref): frontier likeness & rim lighting
 */
const faceSwapTiers: ToolTierConfig = {
  toolId: 'face-swap',
  defaultTierId: 'standard',
  tiers: [
    {
      ...TIER_BASE.flash,
      tagline: 'Fast landmark-based face swap',
      modelId: 'mertguvencli/face-swap-with-indexes', // Special case: pixel swap via Replicate
      modelLabel: 'InsightFace inswapper',
      credits: 4,
      estimatedTime: '~3s',
    },
    {
      ...TIER_BASE.standard,
      tagline: 'Natural lighting and expression transfer',
      modelId: getModelForTier('standard'),
      modelLabel: getModelLabelForTier('standard'),
      credits: 10,
      estimatedTime: '~8s',
      isDefault: true,
      badge: 'Best for Faces',
    },
    {
      ...TIER_BASE.pro,
      tagline: 'Frontier likeness & cinematic blending',
      modelId: getModelForTier('pro'),
      modelLabel: getModelLabelForTier('pro'),
      credits: 20,
      estimatedTime: '~13s',
      badge: 'Most Realistic',
    },
  ],
};

/**
 * AI upscaling tiers.
 *
 * Standard → Seedream 5.5 (OpenRouter): fast upscaling, good detail preservation (default)
 * Pro      → Nano Banana 3 (OpenRouter): native 2K/4K, maximum detail
 *
 * NOTE: Upscale does not have a Flash tier. Only Standard and Pro.
 */
const upscaleTiers: ToolTierConfig = {
  toolId: 'upscale',
  defaultTierId: 'standard',
  tiers: [
    {
      ...TIER_BASE.standard,
      tagline: 'Fast upscaling, good detail',
      modelId: getModelForTier('standard'),
      modelLabel: getModelLabelForTier('standard'),
      credits: 8,
      estimatedTime: '~5s',
      isDefault: true,
      capabilities: { maxScale: '2x' },
    },
    {
      ...TIER_BASE.pro,
      tagline: 'Native 2K/4K, maximum detail',
      modelId: getModelForTier('pro'),
      modelLabel: getModelLabelForTier('pro'),
      credits: 25,
      estimatedTime: '~12s',
      badge: 'Sharpest',
      capabilities: { maxScale: '4x' },
    },
  ],
};

/**
 * AI text generation tiers (chat completions).
 *
 * Text-only models (default):
 *   Flash    → GPT-5 Nano: ultra-fast, strict JSON compliance ($0.05/$0.40 per 1M)
 *   Standard → GPT-5.4 Nano: strong creativity & JSON ($0.20/$1.25 per 1M)
 *   Pro      → GPT-5 Mini: premium quality & structured output ($0.25/$2.00 per 1M)
 *
 * Vision models (auto-selected when image is provided):
 *   Flash    → Qwen 3.7 Flash VL: ultra-low-cost multimodal ($0.03/$0.13 per 1M)
 *   Standard → DeepSeek V4.1 Flash: native vision + reasoning ($0.13/$0.59 per 1M)
 *   Pro      → Qwen 3.8 Flash VL: flagship fast multimodal ($0.15/$0.47 per 1M)
 */
const generateTextTiers: ToolTierConfig = {
  toolId: 'generate-text',
  defaultTierId: 'flash',
  tiers: [
    {
      ...TIER_BASE.flash,
      tagline: 'Quick text ideas',
      modelId: 'openai/gpt-5-nano',
      modelLabel: 'GPT-5 Nano',
      credits: 1,
      estimatedTime: '~2s',
      isDefault: true,
      visionModelId: VISION_TEXT_MODELS.flash,
      visionModelLabel: VISION_TEXT_MODEL_LABELS.flash,
      capabilities: { supportsVision: true },
    },
    {
      ...TIER_BASE.standard,
      tagline: 'Smarter, more creative suggestions',
      modelId: 'openai/gpt-5.4-nano',
      modelLabel: 'GPT-5.4 Nano',
      credits: 2,
      estimatedTime: '~4s',
      badge: 'More Creative',
      visionModelId: VISION_TEXT_MODELS.standard,
      visionModelLabel: VISION_TEXT_MODEL_LABELS.standard,
      capabilities: { supportsVision: true },
    },
    {
      ...TIER_BASE.pro,
      tagline: 'Premium AI, best text quality',
      modelId: 'openai/gpt-5-mini',
      modelLabel: 'GPT-5 Mini',
      credits: 4,
      estimatedTime: '~4s',
      badge: 'Best Quality',
      visionModelId: VISION_TEXT_MODELS.pro,
      visionModelLabel: VISION_TEXT_MODEL_LABELS.pro,
      capabilities: { supportsVision: true },
    },
  ],
};

// ============================================
// MASTER CONFIG (exported)
// ============================================

/**
 * The single source of truth for all tier configurations.
 * This map is used by:
 *   1. The controller's resolveModelFromTier() for request routing
 *   2. The getAIToolModels endpoint to serve the full config to the frontend
 */
export const TOOL_TIER_CONFIG: Record<TieredToolId, ToolTierConfig> = {
  generate: generateTiers,
  'generate-text': generateTextTiers,
  inpaint: inpaintTiers,
  'face-swap': faceSwapTiers,
  upscale: upscaleTiers,
};

/**
 * All tool IDs that support tier selection.
 * Tools NOT in this set use a single fixed AI model and flat credit cost (see FLAT_TOOL_CONFIG).
 */
export const TIERED_TOOL_IDS: TieredToolId[] = [
  'generate',
  'generate-text',
  'inpaint',
  'face-swap',
  'upscale',
];

/**
 * Single source of truth for non-tiered AI tools with a fixed model and flat credit cost.
 */
export const FLAT_TOOL_CONFIG: Record<FlatToolId, FlatToolConfig> = {
  'remove-bg': {
    toolId: 'remove-bg',
    credits: 4,
    modelLabel: 'RMBG 2.0',
    estimatedTime: '~4s',
  },
  enhance: {
    toolId: 'enhance',
    credits: 4,
    modelLabel: 'MAI-Image 2.7 Flash',
    estimatedTime: '~5s',
  },
  expand: {
    toolId: 'expand',
    credits: 10,
    modelLabel: 'FLUX Fill Outpaint',
    estimatedTime: '~10s',
  },
  segment: {
    toolId: 'segment',
    credits: 3,
    modelLabel: 'SAM 2',
    estimatedTime: '~5s',
  },
  decompose: {
    toolId: 'decompose',
    credits: 14,
    modelLabel: 'Smart Decompose (Matting + Clean Plate)',
    estimatedTime: '~12s',
  },
  'decompose-multi': {
    toolId: 'decompose-multi',
    credits: 16,
    modelLabel: 'VLM Multi-Object Decompose',
    estimatedTime: '~15s',
  },
  'decompose-full': {
    toolId: 'decompose-full',
    credits: 18,
    modelLabel: 'Full Smart Decompose + Grab Text',
    estimatedTime: '~16s',
  },
  'magic-grab': {
    toolId: 'magic-grab',
    credits: 12,
    modelLabel: 'Magic Grab (Sub-Grab + Erase)',
    estimatedTime: '~10s',
  },
  'magic-grab-cutout': {
    toolId: 'magic-grab-cutout',
    credits: 3,
    modelLabel: 'Magic Grab (Cutout Only)',
    estimatedTime: '~4s',
  },
  'grab-text': {
    toolId: 'grab-text',
    credits: 10,
    modelLabel: 'Grab Text (OCR + Text Erase)',
    estimatedTime: '~9s',
  },
  'grab-text-ocr': {
    toolId: 'grab-text-ocr',
    credits: 2,
    modelLabel: 'Grab Text (OCR Only)',
    estimatedTime: '~3s',
  },
  vision: {
    toolId: 'vision',
    credits: 2,
    modelLabel: 'Gemini 3.8 Flash',
    estimatedTime: '~2s',
  },
};

/**
 * Get the flat credit cost for a non-tiered AI tool.
 */
export function getFlatToolCreditCost(toolId: FlatToolId): number {
  return FLAT_TOOL_CONFIG[toolId].credits;
}

// ============================================
// HELPER FUNCTIONS
// ============================================

/**
 * Resolve a quality tier to a concrete model ID for a given tool.
 * Returns undefined if tier is missing/invalid (lets the service use its default).
 */
export function resolveModelFromTier(
  tier: string | undefined,
  tool: TieredToolId
): string | undefined {
  if (!tier) return undefined;

  const config = TOOL_TIER_CONFIG[tool];
  if (!config) return undefined;

  const tierDef = config.tiers.find(t => t.id === tier);
  return tierDef?.modelId ?? undefined;
}

/**
 * Resolve a quality tier to a vision-capable model ID for a given tool.
 * Returns undefined if tier is missing/invalid or the tier has no vision model.
 */
export function resolveVisionModelFromTier(
  tier: string | undefined,
  tool: TieredToolId
): string | undefined {
  if (!tier) {
    const defaultTier = getDefaultTier(tool);
    return defaultTier?.visionModelId ?? undefined;
  }

  const config = TOOL_TIER_CONFIG[tool];
  if (!config) return undefined;

  const tierDef = config.tiers.find(t => t.id === tier);
  return tierDef?.visionModelId ?? undefined;
}

/**
 * Get the default tier definition for a tool.
 */
export function getDefaultTier(tool: TieredToolId): TierDefinition | undefined {
  const config = TOOL_TIER_CONFIG[tool];
  if (!config) return undefined;
  return (
    config.tiers.find(t => t.id === config.defaultTierId) ?? config.tiers[0]
  );
}

/**
 * Validate a client-supplied model tier against the allowed tiers globally or
 * for a specific tool. Defaults when `rawTier` is `undefined`, `null`, or `''`.
 * Fails closed on non-strings, unknown tiers, and tool-unsupported tiers.
 */
export function validateModelTier(
  rawTier: unknown,
  toolId?: TieredToolId
): TierValidationResult {
  const config = toolId ? TOOL_TIER_CONFIG[toolId] : undefined;
  const allowedTiers: readonly ModelTierId[] = config
    ? config.tiers.map(t => t.id)
    : VALID_TIERS;
  const defaultTier: ModelTierId = config?.defaultTierId ?? 'standard';

  if (rawTier === undefined || rawTier === null || rawTier === '') {
    return {
      ok: true,
      tier: defaultTier,
      wasExplicit: false,
      allowedTiers,
    };
  }

  if (typeof rawTier !== 'string') {
    return {
      ok: false,
      code: 'INVALID_TIER',
      error: `Invalid tier. Must be one of: ${allowedTiers.join(', ')}`,
      allowedTiers,
    };
  }

  const normalized = rawTier.trim().toLowerCase();
  if (!allowedTiers.includes(normalized as ModelTierId)) {
    return {
      ok: false,
      code: 'INVALID_TIER',
      error: `Invalid tier "${rawTier}". Must be one of: ${allowedTiers.join(', ')}`,
      allowedTiers,
    };
  }

  return {
    ok: true,
    tier: normalized as ModelTierId,
    wasExplicit: true,
    allowedTiers,
  };
}

/**
 * Get credit cost for a tier/tool combination.
 * Fails closed by throwing RangeError when the tool or tier is invalid.
 */
export function getCreditCostForTier(
  tier: string | undefined,
  tool: TieredToolId
): number {
  const config = TOOL_TIER_CONFIG[tool];
  if (!config) {
    throw new RangeError(`Unknown tiered tool: "${String(tool)}"`);
  }
  if (!tier) {
    const defaultTier = getDefaultTier(tool);
    if (!defaultTier) {
      throw new RangeError(`No default tier configured for tool: "${tool}"`);
    }
    return defaultTier.credits;
  }
  const tierDef = config.tiers.find(t => t.id === tier);
  if (!tierDef) {
    throw new RangeError(`Invalid tier "${tier}" for tool "${tool}"`);
  }
  return tierDef.credits;
}

/**
 * Read a capability value from a tier definition.
 * Used for backend validation (e.g. maxScale for upscale).
 */
export function getTierCapability(
  tier: string | undefined,
  tool: TieredToolId,
  key: string
): unknown {
  if (!tier) {
    const defaultTier = getDefaultTier(tool);
    return defaultTier?.capabilities?.[key];
  }
  const config = TOOL_TIER_CONFIG[tool];
  if (!config) return undefined;
  const tierDef = config.tiers.find(t => t.id === tier);
  return tierDef?.capabilities?.[key];
}

/**
 * Build the full API response for GET /api/thumbnails/ai/models.
 * The controller calls this to produce the response payload.
 */
export function buildTierAPIResponse(
  isConfigured: boolean
): AIToolModelsAPIResponse {
  return {
    tiers: TOOL_TIER_CONFIG,
    flatTools: FLAT_TOOL_CONFIG,
    configured: isConfigured,
    tieredToolIds: TIERED_TOOL_IDS,
  };
}
