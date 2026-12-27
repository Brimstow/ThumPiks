/**
 * AI Tools Feature - Type Definitions
 *
 * Defines the "Intel Inside" model tier system where each AI tool
 * exposes branded quality tiers (ThumPiks Flash / Standard / Pro)
 * with transparent model attribution underneath.
 */

// ============================================
// TIER SYSTEM
// ============================================

/**
 * Quality tier identifiers - these are YOUR brand names.
 * Users see "ThumPiks Flash", not "flux.2-klein-4b".
 */
export type ModelTierId = 'flash' | 'standard' | 'pro';

/**
 * AI tool identifiers that support tier selection.
 * Non-tiered AI tools (remove-bg, enhance, expand, segment, decompose)
 * use a single fixed AI model and flat credit cost via `flatTools`.
 */
export type TieredToolId = 'generate' | 'generate-text' | 'inpaint' | 'face-swap' | 'upscale';

/**
 * Non-tiered AI tool identifiers with a fixed model and flat credit cost.
 */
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
 * Configuration for a non-tiered AI tool returned by the backend.
 */
export interface FlatToolConfig {
  toolId: FlatToolId;
  credits: number;
  modelLabel: string;
  estimatedTime: string;
}

/**
 * All AI tool identifiers (including non-tiered flat-cost AI tools).
 */
export type AIToolId = TieredToolId | FlatToolId;

// ============================================
// MODEL TIER DEFINITION
// ============================================

/**
 * A single model tier configuration.
 *
 * This is the core of the "Intel Inside" pattern:
 * - `id` + `label` + `icon` = YOUR brand (ThumPiks Flash)
 * - `modelId` + `modelLabel` = the engine underneath (FLUX.2 Klein)
 * - `credits` + `estimatedTime` = cost justification for the user
 */
export interface ModelTier {
  /** Tier identifier */
  id: ModelTierId;

  /** User-facing tier name (e.g. "ThumPiks Flash") */
  label: string;

  /** Emoji/icon for the tier */
  icon: string;

  /** Short tagline shown below the tier name */
  tagline: string;

  /** The actual model ID sent to the backend (e.g. "black-forest-labs/flux.2-klein-4b") */
  modelId: string;

  /**
   * Human-readable model name for transparency
   * (e.g. "FLUX.2 Klein" — the "Intel Inside" label)
   */
  modelLabel: string;

  /** Credit cost per generation for this tier */
  credits: number;

  /** Estimated generation time in human-readable form (e.g. "~3s") */
  estimatedTime: string;

  /** Whether this tier is the default selection */
  isDefault?: boolean;

  /** Optional badge text (e.g. "Most Popular", "Best Quality") */
  badge?: string;

  /** Optional capability metadata (e.g. { maxScale: '4x' } for upscale) */
  capabilities?: Record<string, unknown>;

  /** Vision-capable model ID for multimodal requests (image + text) */
  visionModelId?: string;

  /** Human-readable label for the vision model */
  visionModelLabel?: string;
}

// ============================================
// TOOL → TIER MAPPING
// ============================================

/**
 * Complete tier configuration for one AI tool.
 * Each tiered tool has 2–3 tiers with different quality/cost tradeoffs.
 */
export interface ToolTierConfig {
  /** Which AI tool this config belongs to */
  toolId: TieredToolId;

  /** Ordered list of tiers (cheapest → most expensive) */
  tiers: ModelTier[];

  /** The tier ID selected by default */
  defaultTierId: ModelTierId;
}

// ============================================
// API REQUEST / RESPONSE
// ============================================

/**
 * Extended generate request that includes the tier/model selection.
 * This is what the frontend sends to the backend.
 */
export interface TieredGenerateRequest {
  prompt: string;
  style?: string;
  projectId?: string;
  /** The quality tier the user selected */
  tier?: ModelTierId;
  /** Direct model override (for power users / Layer 3) */
  model?: string;
}

/**
 * Response shape from GET /api/thumbnails/ai/models
 *
 * This mirrors the backend's AIToolModelsAPIResponse from model-tiers.config.ts.
 * The backend is the single source of truth — the frontend renders whatever
 * this endpoint returns. Zero hardcoded model data on the frontend.
 */
export interface AIToolModelsResponse {
  /** Per-tool tier configurations (the primary payload) */
  tiers: Record<TieredToolId, ToolTierConfig>;
  /** Non-tiered AI tools with fixed model and flat credit cost */
  flatTools?: Record<FlatToolId, FlatToolConfig>;
  /** Whether the AI service is configured (has API key) */
  configured: boolean;
  /** Set of tool IDs that support tier selection */
  tieredToolIds: TieredToolId[];
}

// ============================================
// COMPONENT PROPS
// ============================================

// ModelTierSelectorProps is defined in the component file itself
// (components/ModelTierSelector.tsx) since it now accepts `tierConfig`
// as a prop from the useModelTiers hook rather than importing hardcoded data.
