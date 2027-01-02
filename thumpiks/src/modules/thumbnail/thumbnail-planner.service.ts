/**
 * Two-Stage Thumbnail Planner Service (Editor PR 3).
 *
 * Converts a user prompt (+ optional brand context, face refs, logo/screenshot
 * flags, and vision-only inspiration thumbnail) into 1..4 orthogonal click bets
 * with explicit text-free negative-space lane reservations, committed 2–3 color
 * palettes, and anti-cliché rules.
 *
 * Guarantees:
 * - Uses OpenRouter strict JSON Schema structured outputs + `provider: { require_parameters: true }`.
 * - Enforces a tight 10s timeout and at most 1 retry.
 * - NEVER 502s the generation batch: degrades cleanly to deterministic fallback
 *   bets while loudly flagging `plannerFallback: true` + structured warning logs.
 * - `--inspire` images are passed ONLY to this planner VLM, never to the image renderer.
 */

import { z } from 'zod';
import { logger } from '../../utils/logger';
import type { BrandPromptContext } from './thumbnail-variant-generation.service';

export type TextLane =
  | 'left-third'
  | 'right-third'
  | 'top-band'
  | 'bottom-band';
export type BetArchetype =
  | 'emotion-reaction'
  | 'proof-closeup'
  | 'versus-contrast'
  | 'metaphor-scene';
export type TextPresetId = 'beast' | 'fire' | 'neon' | 'clean' | 'marker';
export type EmphasisStrategy =
  | 'accent-word-color'
  | 'accent-word-pill'
  | 'scale-hierarchy'
  | 'line-split'
  | 'weight-hierarchy'
  | 'multi-line-rhythm'
  | 'clean-impact';
export type ScaleBoostLevel = 'uniform' | 'punch-boost' | 'hero-word';
export type HeadlineTilt =
  | 'none'
  | 'subtle-ccw'
  | 'subtle-cw'
  | 'dynamic-ccw'
  | 'dynamic-cw';
export type HeadlineShadowStyle =
  | 'hard-sticker'
  | 'soft-lift'
  | 'dual'
  | 'extrude-3d';
export type HeadlineStrokeWeight =
  | 'none'
  | 'hairline'
  | 'thin'
  | 'bold'
  | 'heavy';
export type HeadlineStrokeStyle = 'dark' | 'white-sticker';
export type HeadlineCaseStyle = 'uppercase' | 'mixed';
export type HeadlineTextDepth = 'front' | 'behind-subject';
export type HeadlineFontChoice =
  | 'auto'
  | 'Anton'
  | 'Bebas Neue'
  | 'Montserrat'
  | 'Bangers'
  | 'Playfair Display'
  | 'Black Ops One'
  | 'Chakra Petch'
  | 'JetBrains Mono'
  | 'Permanent Marker';
export type CalloutArrowStyle = 'none' | 'curved' | 'hand-drawn';
export type HeadlineAccentDecoration = 'none' | 'brush-underline';
export type SubBadgeStyle = 'pill' | 'jagged-brush' | 'editorial-card';
export type GraphicFrameStyle =
  | 'none'
  | 'outer-border'
  | 'header-bar'
  | 'editorial-card';
export type ThumbnailThemeMode = 'dark' | 'light';
export type HeadlineTextMode = 'headline' | 'none';
export interface SocialCardSpec {
  author: string;
  handle?: string | undefined;
  quote: string;
  theme: 'light' | 'dark';
  badgeLabel?: string | undefined;
  verified?: boolean | undefined;
  accentColor?: string | undefined;
}
export type HeadlineFillStyle =
  | 'solid'
  | 'gold-gradient'
  | 'fire-gradient'
  | 'ice-gradient';

export interface TypographyDna {
  emphasisStrategy: EmphasisStrategy;
  emphasisWord: string;
  scaleBoost: ScaleBoostLevel;
  tilt: HeadlineTilt;
  shadowStyle: HeadlineShadowStyle;
  strokeWeight: HeadlineStrokeWeight;
  italic: boolean;
  fillStyle?: HeadlineFillStyle | undefined;
  strokeStyle?: HeadlineStrokeStyle | undefined;
  caseStyle?: HeadlineCaseStyle | undefined;
  textDepth?: HeadlineTextDepth | undefined;
  fontFamily?: HeadlineFontChoice | undefined;
  accentDecoration?: HeadlineAccentDecoration | undefined;
  subBadgeStyle?: SubBadgeStyle | undefined;
  frameStyle?: GraphicFrameStyle | undefined;
  theme?: ThumbnailThemeMode | undefined;
  calloutArrow?: CalloutArrowStyle | undefined;
  textMode?: HeadlineTextMode | undefined;
}

export interface AssetSlot {
  x: number; // normalized 0..1
  y: number; // normalized 0..1
  width: number; // normalized 0..1
  height: number; // normalized 0..1
}

export interface PlannedBet {
  textLane: TextLane;
  archetype: BetArchetype;
  headline: string;
  subBadge?: string | undefined;
  textPreset: TextPresetId;
  palette: {
    primary: string;
    accent: string;
    scrimColor: string;
  };
  typographyDna?: TypographyDna | undefined;
  socialCard?: SocialCardSpec | undefined;
  assetSlot?: AssetSlot | undefined;
  scenePrompt: string;
}

export interface PlanThumbnailBetsParams {
  prompt: string;
  style: string;
  variants: number;
  headlineOverride?: string;
  noText?: boolean | undefined;
  brandContext?: BrandPromptContext | null;
  hasFaceRefs?: boolean;
  faceRefCount?: number;
  hasLogo?: boolean;
  hasScreenshot?: boolean;
  inspireImageDataUri?: string;
  openRouterApiKey?: string;
  openRouterApiUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface PlanThumbnailBetsResult {
  bets: PlannedBet[];
  plannerFallback: boolean;
  plannerModel: string;
  fallbackReason?: string;
}

const TEXT_LANES: readonly TextLane[] = [
  'left-third',
  'right-third',
  'top-band',
  'bottom-band',
] as const;

const BET_ARCHETYPES: readonly BetArchetype[] = [
  'emotion-reaction',
  'proof-closeup',
  'versus-contrast',
  'metaphor-scene',
] as const;

const TEXT_PRESETS: readonly TextPresetId[] = [
  'beast',
  'fire',
  'neon',
  'clean',
  'marker',
] as const;

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

const AssetSlotSchema = z.object({
  x: z.number().min(0).max(0.9),
  y: z.number().min(0).max(0.9),
  width: z.number().min(0.1).max(0.65),
  height: z.number().min(0.1).max(0.7),
});

export const TypographyDnaSchema = z.object({
  emphasisStrategy: z.enum([
    'accent-word-color',
    'accent-word-pill',
    'scale-hierarchy',
    'line-split',
    'weight-hierarchy',
    'multi-line-rhythm',
    'clean-impact',
  ]),
  emphasisWord: z.string().max(32),
  scaleBoost: z.enum(['uniform', 'punch-boost', 'hero-word']),
  tilt: z.enum([
    'none',
    'subtle-ccw',
    'subtle-cw',
    'dynamic-ccw',
    'dynamic-cw',
  ]),
  shadowStyle: z.enum(['hard-sticker', 'soft-lift', 'dual', 'extrude-3d']),
  strokeWeight: z.enum(['none', 'hairline', 'thin', 'bold', 'heavy']),
  italic: z.boolean(),
  fillStyle: z
    .enum(['solid', 'gold-gradient', 'fire-gradient', 'ice-gradient'])
    .optional()
    .default('solid'),
  strokeStyle: z.enum(['dark', 'white-sticker']).optional().default('dark'),
  caseStyle: z.enum(['uppercase', 'mixed']).optional().default('uppercase'),
  textDepth: z.enum(['front', 'behind-subject']).optional().default('front'),
  fontFamily: z
    .enum([
      'auto',
      'Anton',
      'Bebas Neue',
      'Montserrat',
      'Bangers',
      'Playfair Display',
      'Black Ops One',
      'Chakra Petch',
      'JetBrains Mono',
      'Permanent Marker',
    ])
    .optional()
    .default('auto'),
  accentDecoration: z
    .enum(['none', 'brush-underline'])
    .optional()
    .default('none'),
  subBadgeStyle: z
    .enum(['pill', 'jagged-brush', 'editorial-card'])
    .optional()
    .default('pill'),
  frameStyle: z
    .enum(['none', 'outer-border', 'header-bar', 'editorial-card'])
    .optional()
    .default('none'),
  theme: z.enum(['dark', 'light']).optional().default('dark'),
  calloutArrow: z
    .enum(['none', 'curved', 'hand-drawn'])
    .optional()
    .default('none'),
  textMode: z.enum(['headline', 'none']).optional().default('headline'),
});

const SocialCardSchema = z.object({
  author: z
    .string()
    .default('')
    .transform(s => s.trim().slice(0, 40)),
  handle: z
    .string()
    .optional()
    .default('')
    .transform(s => s.trim().slice(0, 40)),
  quote: z
    .string()
    .default('')
    .transform(s => s.trim().slice(0, 120)),
  theme: z.enum(['light', 'dark']).optional().default('light'),
  badgeLabel: z
    .string()
    .optional()
    .default('')
    .transform(s => s.trim().slice(0, 24)),
  verified: z.boolean().optional().default(false),
  accentColor: z
    .string()
    .optional()
    .default('')
    .transform(s => (HEX_COLOR_RE.test(s.trim()) ? s.trim() : '')),
});

const NON_ZERO_TEXT_NICHE_RE =
  /\b(finance|stock|stocks|invest|investing|tax|taxes|crypto|commentary|tutorial|guide|review|verdict|news|podcast|interview|coding|code|programming|developer|ai tool|ai tools|saas|explained|essay|how to|iphone|pixel|android|apple|samsung|mac|pc|windows|linux|laptop|gpu|cpu|react|vue|nextjs|python|rust|benchmark|comparison|compared|ranked|tier list|debate)\b/i;

const VISUAL_SPECTACLE_NICHE_RE =
  /\b(challenge|mrbeast|survive|before and after|transformation|cooking|recipe|steak|burger|ramen|food|travel|supercar|hypercar|lamborghini|ferrari|minecraft|fortnite|gta|extreme|stunt|100 days|24 hours|waterfall|volcano|lava|canyon)\b/i;

/**
 * Deterministic genre guard for automatic `textMode: 'none'` (zero-text thumbnails).
 * Verbal/abstract/talking-head niches always require text; pure physical spectacle
 * niches (food, challenge, gaming action, cars, before/after) may use zero-text.
 */
export function isVisualSpectaclePrompt(
  prompt: string,
  style: string
): boolean {
  const combined = `${prompt} ${style}`;
  if (NON_ZERO_TEXT_NICHE_RE.test(combined)) return false;
  return VISUAL_SPECTACLE_NICHE_RE.test(combined);
}

export const DEFAULT_TYPOGRAPHY_DNA: readonly TypographyDna[] = [
  {
    emphasisStrategy: 'line-split',
    emphasisWord: '',
    scaleBoost: 'uniform',
    tilt: 'none',
    shadowStyle: 'soft-lift',
    strokeWeight: 'none',
    italic: false,
    fillStyle: 'gold-gradient',
    strokeStyle: 'dark',
    caseStyle: 'uppercase',
    textDepth: 'front',
    fontFamily: 'auto',
    accentDecoration: 'none',
    subBadgeStyle: 'pill',
    frameStyle: 'none',
    theme: 'dark',
    calloutArrow: 'none',
    textMode: 'headline',
  },
  {
    emphasisStrategy: 'line-split',
    emphasisWord: '',
    scaleBoost: 'punch-boost',
    tilt: 'none',
    shadowStyle: 'soft-lift',
    strokeWeight: 'hairline',
    italic: false,
    fillStyle: 'fire-gradient',
    strokeStyle: 'dark',
    caseStyle: 'uppercase',
    textDepth: 'front',
    fontFamily: 'auto',
    accentDecoration: 'none',
    subBadgeStyle: 'pill',
    frameStyle: 'none',
    theme: 'dark',
    calloutArrow: 'none',
    textMode: 'headline',
  },
  {
    emphasisStrategy: 'weight-hierarchy',
    emphasisWord: '',
    scaleBoost: 'uniform',
    tilt: 'none',
    shadowStyle: 'soft-lift',
    strokeWeight: 'hairline',
    italic: false,
    fillStyle: 'solid',
    strokeStyle: 'dark',
    caseStyle: 'mixed',
    textDepth: 'front',
    fontFamily: 'auto',
    accentDecoration: 'none',
    subBadgeStyle: 'pill',
    frameStyle: 'none',
    theme: 'dark',
    calloutArrow: 'none',
    textMode: 'headline',
  },
  {
    emphasisStrategy: 'multi-line-rhythm',
    emphasisWord: '',
    scaleBoost: 'hero-word',
    tilt: 'none',
    shadowStyle: 'extrude-3d',
    strokeWeight: 'thin',
    italic: false,
    fillStyle: 'solid',
    strokeStyle: 'dark',
    caseStyle: 'uppercase',
    textDepth: 'behind-subject',
    fontFamily: 'auto',
    accentDecoration: 'none',
    subBadgeStyle: 'pill',
    frameStyle: 'none',
    theme: 'dark',
    calloutArrow: 'none',
    textMode: 'headline',
  },
] as const;

export const PlannedBetSchema = z.object({
  textLane: z.enum(['left-third', 'right-third', 'top-band', 'bottom-band']),
  archetype: z.enum([
    'emotion-reaction',
    'proof-closeup',
    'versus-contrast',
    'metaphor-scene',
  ]),
  headline: z.string().max(80),
  subBadge: z.string().max(40).optional().default(''),
  textPreset: z.enum(['beast', 'fire', 'neon', 'clean', 'marker']),
  palette: z.object({
    primary: z.string().regex(HEX_COLOR_RE),
    accent: z.string().regex(HEX_COLOR_RE),
    scrimColor: z.string().regex(HEX_COLOR_RE),
  }),
  typographyDna: TypographyDnaSchema.optional(),
  socialCard: SocialCardSchema.optional(),
  assetSlot: AssetSlotSchema.optional(),
  scenePrompt: z.string().min(20).max(1200),
});

const PlannerEnvelopeSchema = z.object({
  bets: z.array(PlannedBetSchema).min(1).max(4),
});

export const TEXT_FREE_DIRECTIVE =
  'No text, no letters, no numbers, no readable UI labels, no captions, no watermark.';

const DEFAULT_TEXT_MODEL = 'openai/gpt-4.1-mini';
const DEFAULT_VISION_MODEL = 'qwen/qwen3.8-flash';
const DEFAULT_TIMEOUT_MS = 25_000;
const JACCARD_DEDUP_THRESHOLD = 0.55;

const REASONING_MODEL_RE = /^openai\/(gpt-5|o1|o3|o4)/i;

/**
 * Reasoning models (GPT-5 / o-series) reject custom `temperature` values on
 * OpenAI/OpenRouter (especially with `provider.require_parameters: true`).
 */
export function supportsCustomTemperature(model: string): boolean {
  return !REASONING_MODEL_RE.test(model.trim());
}

const QWEN_THINKING_MODEL_RE = /^qwen\/qwen3\./i;

/**
 * Qwen 3.x Flash models default to extended thinking on OpenRouter, which
 * can exhaust the planner's latency budget on strict JSON schemas.
 * Scoped strictly to Qwen 3.x because Gemini 3.8 returns HTTP 400 when
 * `reasoning.enabled: false` is sent.
 */
export function shouldDisableThinkingForPlanner(model: string): boolean {
  return QWEN_THINKING_MODEL_RE.test(model.trim());
}

const SAFE_FALLBACK_REASONS = new Set([
  'http_400',
  'http_401',
  'http_402',
  'http_404',
  'http_429',
  'http_5xx',
  'timeout',
  'invalid_json',
  'schema_validation_failed',
  'empty_content',
  'short_planner_response',
  'missing_api_key',
  'fetch_unavailable',
  'provider_error',
  'network_error',
  'planner_error',
]);

/**
 * Sanitize planner fallback reason to a bounded safe token before surfacing
 * in API responses, manifests, or CLI warnings.
 */
export function sanitizePlannerFallbackReason(
  reason: string | undefined
): string | undefined {
  if (!reason) return undefined;
  const normalized = reason.trim().toLowerCase();
  if (SAFE_FALLBACK_REASONS.has(normalized)) return normalized;
  const httpMatch = /^http_(\d{3})$/.exec(normalized);
  if (httpMatch) {
    const code = Number(httpMatch[1]);
    if (code >= 400 && code < 500) return normalized;
    if (code >= 500 && code < 600) return 'http_5xx';
    return 'planner_error';
  }
  if (/abort|timeout|timed out/.test(normalized)) return 'timeout';
  if (/fetch|network|econn|enotfound|socket/.test(normalized)) {
    return 'network_error';
  }
  return 'planner_error';
}

const LANE_SPACE_INSTRUCTIONS: Record<TextLane, string> = {
  'left-third':
    'Reserve the entire left 42% of the frame as pitch-black obsidian studio negative space (#05070B, zero objects, zero screens, zero shelves, zero flat gray wash) for giant headline overlays; place the main focal subject strictly in the right 58% sculpted with a saturated colored rim-light/backlight halo (crimson red, electric cyan, or amber-orange) separating them sharply from the black void.',
  'right-third':
    'Reserve the entire right 42% of the frame as pitch-black obsidian studio negative space (#05070B, keeping the bottom-right corner clear, zero objects, zero screens, zero shelves, zero flat gray wash) for giant headline overlays; place the main focal subject strictly in the left 58% sculpted with a saturated colored rim-light/backlight halo (crimson red, electric cyan, or amber-orange) separating them sharply from the black void.',
  'top-band':
    'Frame the scene with generous, seamless dark studio headroom across the upper 32% of the frame that falls off organically and continuously into deep obsidian ambient shadow (#05070B, NO hard horizontal split line, NO black letterbox bar, NO cropped/cut-off head) reserved for an edge-to-edge giant headline; anchor the main visual action naturally in the lower two-thirds illuminated with bold colored rim-light/backlight halos.',
  'bottom-band':
    'Frame the scene so the lower-left and bottom-center fall off organically and continuously into deep obsidian ambient shadow (#05070B, avoiding the bottom-right corner, NO hard horizontal split line, NO black letterbox bar) for a giant headline; anchor the focal subject in the upper two-thirds with saturated colored rim-light/backlight glow separating the silhouette from darkness.',
};

const LIGHT_LANE_SPACE_INSTRUCTIONS: Record<TextLane, string> = {
  'left-third':
    'Reserve the entire left 42% of the frame as crisp high-key bright white studio negative space (#FFFFFF / #F8FAFC, zero objects, zero screens, zero gray vignette) for bold dark editorial headlines; place the focal subject strictly in the right 58% lit with clean bright editorial daylight.',
  'right-third':
    'Reserve the entire right 42% of the frame as crisp high-key bright white studio negative space (#FFFFFF / #F8FAFC, keeping the bottom-right corner clear, zero objects, zero gray vignette) for bold dark editorial headlines; place the focal subject strictly in the left 58% lit with clean bright editorial daylight.',
  'top-band':
    'Frame the scene with generous, seamless high-key studio white headroom across the upper 34% (#FFFFFF / #F8FAFC, continuous photographic backdrop, NO hard horizontal split line, NO pasted white letterbox bar, NO cropped/cut-off head) reserved for clean dark editorial headlines; anchor the crisp focal subject in the lower two-thirds lit with bright editorial studio lighting.',
  'bottom-band':
    'Frame the scene with a seamless high-key studio white falloff across the lower-left and bottom-center (#FFFFFF / #F8FAFC, avoiding the bottom-right corner, NO hard horizontal split line, NO letterbox bar) for bold dark editorial headlines; anchor the focal subject in the upper two-thirds lit with clean bright studio daylight.',
};

const ARCHETYPE_FRAMING: Record<BetArchetype, string> = {
  'emotion-reaction':
    'Tight expressive close-up framing with strong key light, crisp catchlights, shallow depth of field, high emotional contrast.',
  'proof-closeup':
    'Dramatic macro/over-the-shoulder proof shot with sharp foreground focus, bold directional rim light, and clear visual tension.',
  'versus-contrast':
    'High-contrast split-composition tension contrasting two opposing visual moods (warm vs cool) separated by a crisp diagonal or center seam.',
  'metaphor-scene':
    'Bold cinematic visual metaphor grounded in tangible real-world textures, dramatic chiaroscuro lighting, minimal clutter, strong silhouette.',
};

const DEFAULT_PALETTES: Array<{
  primary: string;
  accent: string;
  scrimColor: string;
  preset: TextPresetId;
}> = [
  {
    primary: '#FFFFFF',
    accent: '#FACC15',
    scrimColor: '#05070B',
    preset: 'beast',
  },
  {
    primary: '#FFFFFF',
    accent: '#FF2E2E',
    scrimColor: '#06080E',
    preset: 'clean',
  },
  {
    primary: '#FFFFFF',
    accent: '#F43F5E',
    scrimColor: '#050912',
    preset: 'clean',
  },
  {
    primary: '#FFFFFF',
    accent: '#38BDF8',
    scrimColor: '#07060B',
    preset: 'neon',
  },
];

const STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'and',
  'or',
  'of',
  'to',
  'in',
  'on',
  'for',
  'with',
  'at',
  'by',
  'from',
  'is',
  'are',
  'be',
  'as',
  'that',
  'this',
  'it',
  'no',
  'not',
  'clean',
  'text',
  'letters',
  'numbers',
  'watermark',
  'readable',
  'ui',
  'labels',
  'keep',
  'space',
]);

function tokenize(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !STOPWORDS.has(w));
  return new Set(words);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

const TECH_ACRONYMS = new Set([
  'AI',
  'UI',
  'UX',
  'API',
  'URL',
  'CLI',
  'IDE',
  'SDK',
  'CSS',
  'HTML',
  'JSON',
  'PNG',
  'SVG',
  'SAAS',
  'PDF',
  'CPU',
  'GPU',
  'RAM',
  'FPS',
  'HDR',
  '4K',
  'HD',
  'VS',
  'PR',
  'QA',
  'DB',
  'SQL',
  'LLM',
  'VLM',
]);

const HEADLINE_META_STOPWORDS = new Set([
  ...STOPWORDS,
  'youtube',
  'thumbnail',
  'thumbnails',
  'video',
  'creator',
  'dev',
  'developer',
  'developers',
  'channel',
  'show',
  'showing',
  'make',
  'create',
  'generate',
  'design',
  'image',
  'photo',
  'picture',
  'bold',
  'high',
  'contrast',
  'high-contrast',
  'punchy',
  'authentic',
  'raw',
  'real',
  'grounded',
  'palette',
  'background',
  'foreground',
  'corner',
  'bottom-right',
  'bottom',
  'right',
  'left',
  'top',
  'zero',
  'style',
  'mood',
  'energy',
  'tension',
  'hook',
  'like',
  'word',
  'words',
  'committed',
  'bright',
  'deep',
  'dark',
  'accent',
  'accents',
  'sci-fi',
  'sci',
  'fi',
  'floating',
  'hologram',
  'holograms',
  'saas',
  'icon',
  'box',
  'boxes',
  'side',
  'alongside',
  'where',
  'whether',
  'actually',
  'will',
  'test',
  'testing',
  'reacting',
  'yellow',
  'red',
  'white',
  'blue',
  'green',
  'orange',
  'purple',
  'black',
  'gray',
  'grey',
  'punch',
  'tech-creator',
  'tech',
  'person',
  'man',
  'woman',
  'guy',
  'using',
  'featuring',
  'about',
  'into',
  'over',
  'just',
  'very',
  'only',
  'also',
  'such',
  'when',
  'what',
  'your',
  'our',
  'their',
  'they',
  'them',
  'have',
  'been',
  'were',
  'was',
  'would',
  'could',
  'should',
  'does',
  'than',
  'then',
  'more',
  'most',
  'logo',
  'screenshot',
  'captions',
  'watermark',
  'text',
  'some',
  'many',
]);

const DEFAULT_FALLBACK_HOOKS = [
  'WAIT WHAT?',
  'THE TRUTH',
  'PROVEN?',
  'NO WAY',
] as const;

function pushUniqueHook(list: string[], candidate: string): void {
  const normalized = candidate
    .replace(/\s+/g, ' ')
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9!?%$]+$/g, '')
    .trim()
    .toUpperCase()
    .slice(0, 36);
  if (!normalized) return;
  const wordCount = normalized.split(' ').filter(Boolean).length;
  if (wordCount === 0 || wordCount > 4) return;
  if (!list.includes(normalized)) {
    list.push(normalized);
  }
}

/**
 * Derive a punchy 1-4 word fallback headline when the planner is unavailable.
 * Prefers quoted phrases or explicit ALL-CAPS tension hooks inside the prompt,
 * strips descriptive meta-prompt framing words, and varies across variantIndex.
 */
export function extractFallbackHeadline(
  prompt: string,
  variantIndex = 0
): string {
  const noUrls = prompt.replace(/https?:\/\/\S+/g, ' ');
  const hooks: string[] = [];

  // 1. Quoted 1-4 word phrases (boundary-guarded so English contractions/possessives never match)
  const quoteRe =
    /(?:^|[\s([,;:])["“]([^"”]{2,40})["”](?=$|[\s.,;:!?)])|(?:^|[\s([,;:])'([^']{2,40})'(?=$|[\s.,;:!?)])/g;
  let qm: RegExpExecArray | null = quoteRe.exec(noUrls);
  while (qm !== null) {
    const phrase = (qm[1] ?? qm[2] ?? '').trim();
    const words = phrase.split(/\s+/).filter(Boolean);
    if (
      words.length >= 1 &&
      words.length <= 4 &&
      !/^(no|zero)\s+/i.test(phrase)
    ) {
      pushUniqueHook(hooks, phrase);
    }
    qm = quoteRe.exec(noUrls);
  }

  // 2. Explicit ALL-CAPS 1-4 word hooks (e.g. "REPLACED?", "NOT SO FAST", "10X FASTER!")
  const capsRe =
    /\b([A-Z0-9$%]{2,}(?:[!?]+)?(?:\s+[A-Z0-9$%]{2,}(?:[!?]+)?){0,3})(?=$|[\s,.;:)\]])/g;
  let cm: RegExpExecArray | null = capsRe.exec(noUrls);
  while (cm !== null) {
    const raw = (cm[1] ?? '').trim();
    const words = raw.split(/\s+/).filter(Boolean);
    const hasPunct = /[!?]/.test(raw);
    const bareWords = words.map(w => w.replace(/[^A-Z0-9]/g, ''));
    const allAcronymsOrDigits = bareWords.every(
      w => TECH_ACRONYMS.has(w) || /^\d+$/.test(w)
    );
    const containsLetter = /[A-Z]/.test(raw);
    const isMeta =
      /^(?:no|zero)\s+/i.test(raw) ||
      bareWords.every(w => HEADLINE_META_STOPWORDS.has(w.toLowerCase()));
    if (containsLetter && !isMeta && (hasPunct || !allAcronymsOrDigits)) {
      pushUniqueHook(hooks, raw);
    }
    cm = capsRe.exec(noUrls);
  }

  const idx = Math.abs(Math.floor(variantIndex));
  if (idx < hooks.length) {
    return hooks[idx]!;
  }

  // 3. Fallback: strip framing/meta-prompt stopwords and take 2-3 content words
  const cleaned = noUrls
    .replace(/[^a-zA-Z0-9$%!?'\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const contentWords = cleaned
    .split(' ')
    .map(w => w.replace(/^[-']+|[-']+$/g, ''))
    .filter(w => {
      if (!w || w.length < 2) return false;
      const lower = w.toLowerCase().replace(/[!?]+$/, '');
      if (lower.length < 2) return false;
      return !HEADLINE_META_STOPWORDS.has(lower);
    });

  const usedHooks = new Set(hooks);
  const pickDistinct = (candidate: string, fallback: string): string => {
    if (!usedHooks.has(candidate)) return candidate;
    if (!usedHooks.has(fallback)) return fallback;
    return DEFAULT_FALLBACK_HOOKS.find(h => !usedHooks.has(h)) ?? candidate;
  };

  if (contentWords.length === 0) {
    return pickDistinct(
      DEFAULT_FALLBACK_HOOKS[idx % DEFAULT_FALLBACK_HOOKS.length]!,
      'NO WAY'
    );
  }

  const core = contentWords.slice(0, 2).join(' ').toUpperCase().slice(0, 34);
  if (idx % 4 === 0) return pickDistinct(core, 'THE TRUTH');
  if (idx % 4 === 1) {
    const alt = contentWords.slice(2, 4).join(' ').toUpperCase().slice(0, 34);
    if (alt) return pickDistinct(alt, 'THE TRUTH');
    return pickDistinct(core.endsWith('?') ? core : `${core}?`, 'THE TRUTH');
  }
  if (idx % 4 === 2) {
    const alt = contentWords.slice(4, 6).join(' ').toUpperCase().slice(0, 34);
    return pickDistinct(alt || 'THE TRUTH', 'PROVEN?');
  }
  return pickDistinct('WAIT WHAT?', 'NO WAY');
}

function defaultAssetSlotForLane(lane: TextLane): AssetSlot {
  // Stack screenshot-card inside the reserved non-subject lane (clear of subject two-thirds & bottom-right duration pill)
  if (lane === 'left-third') {
    return { x: 0.044, y: 0.48, width: 0.37, height: 0.42 };
  }
  if (lane === 'right-third') {
    return { x: 0.585, y: 0.46, width: 0.37, height: 0.36 };
  }
  if (lane === 'top-band') {
    return { x: 0.04, y: 0.56, width: 0.34, height: 0.36 };
  }
  // bottom-band: top-right corner clear of bottom headline and duration pill
  return { x: 0.62, y: 0.05, width: 0.33, height: 0.36 };
}

function applyIdentityAndTextFreeContract(
  scenePrompt: string,
  lane: TextLane,
  hasFaceRefs: boolean,
  faceRefCount: number,
  hasScreenshot = false,
  textDepth: HeadlineTextDepth = 'front',
  theme: ThumbnailThemeMode = 'dark',
  textMode: HeadlineTextMode = 'headline'
): string {
  const trimmed = scenePrompt.trim();
  const parts: string[] = [];

  if (hasFaceRefs) {
    const count = Math.max(1, Math.min(3, faceRefCount || 1));
    const refs = Array.from({ length: count }, (_, i) => `image ${i + 1}`).join(
      ', '
    );
    parts.push(
      `IMAGE REFERENCES: ${refs} = hero subject face reference ONLY. IDENTITY LOCK: reproduce this exact person's facial structure, hair, and likeness faithfully. Use ONLY the person's face, hair, and likeness from the reference photo(s); completely ignore and discard the original background room, cardboard boxes, clutter, signs, and wall text, and relight the person naturally to match the new scene.`
    );
  }

  parts.push(trimmed);

  if (textMode === 'none') {
    parts.push(
      'ZERO-TEXT FULL-FRAME COMPOSITION: fill the entire 16:9 frame edge-to-edge with the dramatic visual spectacle and hero subject centered/balanced — do NOT leave an empty negative-space column or dark overlay band for text.'
    );
  } else if (
    !trimmed.toLowerCase().includes('negative space') &&
    !trimmed.toLowerCase().includes('uncluttered')
  ) {
    parts.push(
      theme === 'light'
        ? LIGHT_LANE_SPACE_INSTRUCTIONS[lane]
        : LANE_SPACE_INSTRUCTIONS[lane]
    );
  }

  if (hasScreenshot) {
    parts.push(
      'Do NOT draw any computer monitor, laptop screen, code window, fake dashboard, abstract code bars, floating syntax diagrams, glowing AI/atom icons, or UI panel in the background behind the composited card.'
    );
  }

  if (hasFaceRefs) {
    parts.push(
      'IDENTITY LOCK REMINDER: keep the exact same face, age, and likeness from the provided reference photo(s); natural skin texture, never plastic or AI-smoothed; discard reference background clutter and text.'
    );
  }

  if (textDepth === 'behind-subject') {
    parts.push(
      "Allow the top of the hero subject's head, shoulders, or foreground hero object to crest slightly (12-18%) into the edge of the headline band for cinematic text-behind-subject depth layering, while keeping a clean high-contrast silhouette."
    );
  }

  if (!/no text/i.test(trimmed)) {
    parts.push(TEXT_FREE_DIRECTIVE);
  }

  return parts.join(' ');
}

function enforceOrthogonality(
  bets: PlannedBet[],
  params: PlanThumbnailBetsParams
): PlannedBet[] {
  const usedLanes = new Set<TextLane>();
  const usedArchetypes = new Set<BetArchetype>();
  const priorTokens: Array<Set<string>> = [];
  const headlineOverride = params.headlineOverride?.trim();
  const hasFaceRefs = Boolean(params.hasFaceRefs);
  const faceRefCount = params.faceRefCount ?? (hasFaceRefs ? 1 : 0);
  const spectacleEligible = isVisualSpectaclePrompt(
    params.prompt,
    params.style
  );
  let autoZeroTextCount = 0;

  return bets.slice(0, params.variants).map((bet, idx) => {
    let lane = bet.textLane;
    if (usedLanes.has(lane) && usedLanes.size < TEXT_LANES.length) {
      lane = TEXT_LANES.find(l => !usedLanes.has(l)) ?? lane;
    }
    usedLanes.add(lane);

    let archetype = bet.archetype;
    if (
      usedArchetypes.has(archetype) &&
      usedArchetypes.size < BET_ARCHETYPES.length
    ) {
      archetype = BET_ARCHETYPES.find(a => !usedArchetypes.has(a)) ?? archetype;
    }
    usedArchetypes.add(archetype);

    let scenePrompt = bet.scenePrompt;
    const curTokens = tokenize(scenePrompt);
    const isTooSimilar = priorTokens.some(
      prev => jaccardSimilarity(prev, curTokens) > JACCARD_DEDUP_THRESHOLD
    );
    const betTheme: ThumbnailThemeMode = bet.typographyDna?.theme ?? 'dark';
    if (isTooSimilar) {
      scenePrompt = `${ARCHETYPE_FRAMING[archetype]} ${scenePrompt} ${betTheme === 'light' ? LIGHT_LANE_SPACE_INSTRUCTIONS[lane] : LANE_SPACE_INSTRUCTIONS[lane]}`;
    }
    priorTokens.push(tokenize(scenePrompt));

    const fallbackDna =
      DEFAULT_TYPOGRAPHY_DNA[idx % DEFAULT_TYPOGRAPHY_DNA.length]!;
    const typographyDna: TypographyDna = bet.typographyDna
      ? {
          ...fallbackDna,
          ...bet.typographyDna,
          emphasisWord: bet.typographyDna.emphasisWord.trim().slice(0, 32),
          fillStyle:
            bet.typographyDna.fillStyle ?? fallbackDna.fillStyle ?? 'solid',
          strokeStyle:
            bet.typographyDna.strokeStyle ?? fallbackDna.strokeStyle ?? 'dark',
          caseStyle:
            bet.typographyDna.caseStyle ?? fallbackDna.caseStyle ?? 'uppercase',
          textDepth:
            bet.typographyDna.textDepth ?? fallbackDna.textDepth ?? 'front',
          fontFamily:
            bet.typographyDna.fontFamily ?? fallbackDna.fontFamily ?? 'auto',
          accentDecoration:
            bet.typographyDna.accentDecoration ??
            fallbackDna.accentDecoration ??
            'none',
          subBadgeStyle:
            bet.typographyDna.subBadgeStyle ??
            fallbackDna.subBadgeStyle ??
            'pill',
          frameStyle:
            bet.typographyDna.frameStyle ?? fallbackDna.frameStyle ?? 'none',
          theme: bet.typographyDna.theme ?? fallbackDna.theme ?? 'dark',
          calloutArrow:
            bet.typographyDna.calloutArrow ??
            fallbackDna.calloutArrow ??
            'none',
          textMode: bet.typographyDna.textMode ?? 'headline',
        }
      : { ...fallbackDna };

    const rawSocial = bet.socialCard;
    const normalizedSocial: SocialCardSpec | undefined =
      rawSocial && rawSocial.quote.trim().length > 0
        ? {
            author: rawSocial.author.trim().slice(0, 28) || 'Creator',
            ...(rawSocial.handle?.trim()
              ? { handle: rawSocial.handle.trim().slice(0, 28) }
              : {}),
            quote: rawSocial.quote.trim().slice(0, 90),
            theme: rawSocial.theme === 'dark' ? 'dark' : 'light',
            ...(rawSocial.badgeLabel?.trim()
              ? { badgeLabel: rawSocial.badgeLabel.trim().slice(0, 16) }
              : {}),
            verified: Boolean(rawSocial.verified),
            ...(rawSocial.accentColor &&
            HEX_COLOR_RE.test(rawSocial.accentColor)
              ? { accentColor: rawSocial.accentColor }
              : {}),
          }
        : undefined;

    // Hard deterministic textMode guardrails:
    // 1. Explicit headlineOverride ALWAYS forces headline mode.
    // 2. Explicit params.noText ALWAYS forces zero-text mode (even over LLM socialCard).
    // 3. Otherwise a valid socialCard forces headline mode.
    // 4. Auto zero-text allowed ONLY on visual-spectacle prompts, max 1/batch.
    let resolvedTextMode: HeadlineTextMode = 'headline';
    if (headlineOverride) {
      resolvedTextMode = 'headline';
    } else if (params.noText === true) {
      resolvedTextMode = 'none';
    } else if (normalizedSocial) {
      resolvedTextMode = 'headline';
    } else if (
      typographyDna.textMode === 'none' &&
      spectacleEligible &&
      autoZeroTextCount < 1
    ) {
      resolvedTextMode = 'none';
      autoZeroTextCount += 1;
    }
    typographyDna.textMode = resolvedTextMode;
    if (resolvedTextMode === 'none') {
      typographyDna.textDepth = 'front';
      typographyDna.calloutArrow = 'none';
    }
    const effectiveSocial =
      resolvedTextMode === 'none' ? undefined : normalizedSocial;

    const finalPrompt = applyIdentityAndTextFreeContract(
      scenePrompt,
      lane,
      hasFaceRefs,
      faceRefCount,
      Boolean(params.hasScreenshot),
      typographyDna.textDepth ?? 'front',
      typographyDna.theme ?? 'dark',
      resolvedTextMode
    );

    const headline =
      resolvedTextMode === 'none'
        ? ''
        : (
            headlineOverride ||
            bet.headline ||
            extractFallbackHeadline(params.prompt, idx)
          )
            .trim()
            .slice(0, 80);

    const assetSlot =
      params.hasScreenshot || params.hasLogo
        ? (bet.assetSlot ?? defaultAssetSlotForLane(lane))
        : bet.assetSlot;

    const normalizedSubBadge =
      resolvedTextMode === 'none'
        ? ''
        : (bet.subBadge ?? '').trim().slice(0, 36);

    return {
      textLane: lane,
      archetype,
      headline,
      ...(normalizedSubBadge ? { subBadge: normalizedSubBadge } : {}),
      ...(effectiveSocial ? { socialCard: effectiveSocial } : {}),
      textPreset: TEXT_PRESETS.includes(bet.textPreset)
        ? bet.textPreset
        : DEFAULT_PALETTES[idx % DEFAULT_PALETTES.length]!.preset,
      palette: bet.palette,
      typographyDna,
      ...(assetSlot ? { assetSlot } : {}),
      scenePrompt: finalPrompt,
    };
  });
}

function buildFallbackBets(params: PlanThumbnailBetsParams): PlannedBet[] {
  const headlineOverride = params.headlineOverride?.trim();
  const fallbackTextMode: HeadlineTextMode =
    !headlineOverride && params.noText === true ? 'none' : 'headline';
  const count = Math.max(1, Math.min(4, params.variants));
  const bets: PlannedBet[] = [];

  for (let i = 0; i < count; i += 1) {
    const lane = TEXT_LANES[i % TEXT_LANES.length]!;
    const archetype = BET_ARCHETYPES[i % BET_ARCHETYPES.length]!;
    const pal = DEFAULT_PALETTES[i % DEFAULT_PALETTES.length]!;
    const headlineBase =
      fallbackTextMode === 'none'
        ? ''
        : headlineOverride || extractFallbackHeadline(params.prompt, i);
    const dna: TypographyDna = {
      ...DEFAULT_TYPOGRAPHY_DNA[i % DEFAULT_TYPOGRAPHY_DNA.length]!,
      textMode: fallbackTextMode,
      ...(fallbackTextMode === 'none'
        ? { textDepth: 'front' as const, calloutArrow: 'none' as const }
        : {}),
    };
    const rawScene = [
      `High-impact 16:9 YouTube thumbnail background (${params.style} mood): ${params.prompt}.`,
      ARCHETYPE_FRAMING[archetype],
      `Committed palette anchored around ${pal.primary} and ${pal.accent} accents against deep ${pal.scrimColor} shadows.`,
      ...(fallbackTextMode === 'none' ? [] : [LANE_SPACE_INSTRUCTIONS[lane]]),
      'Avoid generic sci-fi space/hologram wallpaper and sterile SaaS icon boxes.',
    ].join(' ');

    bets.push({
      textLane: lane,
      archetype,
      headline: headlineBase.slice(0, 80),
      textPreset: pal.preset,
      palette: {
        primary:
          params.brandContext?.primaryColor &&
          HEX_COLOR_RE.test(params.brandContext.primaryColor)
            ? params.brandContext.primaryColor
            : pal.primary,
        accent:
          params.brandContext?.secondaryColor &&
          HEX_COLOR_RE.test(params.brandContext.secondaryColor)
            ? params.brandContext.secondaryColor
            : pal.accent,
        scrimColor: pal.scrimColor,
      },
      typographyDna: dna,
      ...(params.hasScreenshot || params.hasLogo
        ? { assetSlot: defaultAssetSlotForLane(lane) }
        : {}),
      scenePrompt: applyIdentityAndTextFreeContract(
        rawScene,
        lane,
        Boolean(params.hasFaceRefs),
        params.faceRefCount ?? (params.hasFaceRefs ? 1 : 0),
        Boolean(params.hasScreenshot),
        fallbackTextMode === 'none' ? 'front' : (dna.textDepth ?? 'front'),
        dna.theme ?? 'dark',
        fallbackTextMode
      ),
    });
  }

  return bets;
}

function buildPlannerJsonSchema(variantCount: number): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      bets: {
        type: 'array',
        minItems: variantCount,
        maxItems: variantCount,
        items: {
          type: 'object',
          // Control fields FIRST so truncation can never drop layout/palette fields
          properties: {
            textLane: {
              type: 'string',
              enum: ['left-third', 'right-third', 'top-band', 'bottom-band'],
            },
            archetype: {
              type: 'string',
              enum: [
                'emotion-reaction',
                'proof-closeup',
                'versus-contrast',
                'metaphor-scene',
              ],
            },
            headline: { type: 'string' },
            subBadge: {
              type: 'string',
              description:
                'Optional short 2-5 word concrete proof/stat pill rendered directly beneath the headline, strictly grounded in facts stated in the user prompt (never invent unrelated numbers or copy example text), or "" when not needed.',
            },
            textPreset: {
              type: 'string',
              enum: ['beast', 'fire', 'neon', 'clean', 'marker'],
            },
            palette: {
              type: 'object',
              properties: {
                primary: {
                  type: 'string',
                  description:
                    'Bright high-contrast headline text fill color (#RRGGBB) rendered over the dark scrim (e.g. #FACC15, #FFFFFF, #38BDF8, #A3E635). Must be bright/light with >= 7:1 contrast on dark backgrounds — NEVER dark, black, charcoal, or navy.',
                },
                accent: {
                  type: 'string',
                  description:
                    'Secondary high-contrast highlight or badge accent color (#RRGGBB).',
                },
                scrimColor: {
                  type: 'string',
                  description:
                    'Very dark shadow scrim color (#RRGGBB) placed behind headline text (e.g. #05070B, #090B10, #0F172A). Must be very dark (luminance <= 0.06) — NEVER light, white, or pastel.',
                },
              },
              required: ['primary', 'accent', 'scrimColor'],
              additionalProperties: false,
            },
            typographyDna: {
              type: 'object',
              description:
                'Structured YouTube thumbnail headline styling rendered onto editable multi-run text layers (never flat single-color boxes).',
              properties: {
                emphasisStrategy: {
                  type: 'string',
                  enum: [
                    'accent-word-color',
                    'accent-word-pill',
                    'scale-hierarchy',
                    'line-split',
                    'weight-hierarchy',
                    'multi-line-rhythm',
                    'clean-impact',
                  ],
                  description:
                    'line-split renders Line 1 (or first phrase half) pure white and Line 2 (or second half) vivid accent/gradient; weight-hierarchy pairs regular italic setup words with a giant black-weight hero line; multi-line-rhythm alternates vivid colors across stacked lines; accent-word-color highlights one punch word; accent-word-pill wraps one punch word in a tight rounded badge; scale-hierarchy enlarges the punch word over setup words; clean-impact renders bold uniform impact type.',
                },
                emphasisWord: {
                  type: 'string',
                  description:
                    'Exact single punch word inside headline to emphasize (e.g. "FAST", "REPLACED?"), or "" to auto-select.',
                },
                scaleBoost: {
                  type: 'string',
                  enum: ['uniform', 'punch-boost', 'hero-word'],
                  description:
                    'Size ratio for the emphasized word relative to setup words.',
                },
                tilt: {
                  type: 'string',
                  enum: [
                    'none',
                    'subtle-ccw',
                    'subtle-cw',
                    'dynamic-ccw',
                    'dynamic-cw',
                  ],
                  description: 'Subtle headline rotation (-5 to +5 deg).',
                },
                shadowStyle: {
                  type: 'string',
                  enum: ['hard-sticker', 'soft-lift', 'dual', 'extrude-3d'],
                  description:
                    'hard-sticker = crisp solid offset drop; soft-lift = ambient dark glow; dual = both; extrude-3d = bold stacked 3D block extrusion behind glyphs.',
                },
                strokeWeight: {
                  type: 'string',
                  enum: ['none', 'hairline', 'thin', 'bold', 'heavy'],
                  description:
                    'Outer glyph stroke thickness. Prefer none or hairline with soft-lift shadow for clean tech-editorial thumbnails over pitch-black negative space; reserve bold/heavy for loud sticker styles.',
                },
                italic: {
                  type: 'boolean',
                  description:
                    'True for forward-slanted kinetic emphasis, false for upright.',
                },
                fillStyle: {
                  type: 'string',
                  enum: [
                    'solid',
                    'gold-gradient',
                    'fire-gradient',
                    'ice-gradient',
                  ],
                  description:
                    'Vertical gradient sheen on emphasized text or full headline (gold-gradient = #FFF380 -> #F59E0B, fire-gradient = #FF6B4A -> #DC2626, ice-gradient = #E0F2FE -> #38BDF8), or solid for crisp flat fills.',
                },
                strokeStyle: {
                  type: 'string',
                  enum: ['dark', 'white-sticker'],
                  description:
                    'dark = standard dark/black outline; white-sticker = saturated crimson/blue/dark fill wrapped in a crisp thick #FFFFFF outer sticker border.',
                },
                caseStyle: {
                  type: 'string',
                  enum: ['uppercase', 'mixed'],
                  description:
                    'uppercase for loud display impact headlines; mixed for sleek modern sentence-case editorial/tutorial headlines (e.g. "A reset is coming").',
                },
                textDepth: {
                  type: 'string',
                  enum: ['front', 'behind-subject'],
                  description:
                    'behind-subject tucks giant headline glyphs slightly behind the hero portrait/object cutout with cast shadow depth (use ONLY for inspire depth matches, explicit depth prompts, or at most 1 hero top-band/bottom-band short 1-3 word headline). Keep front for side-split negative space, mixed-case, badge-heavy, or flat-lay scenes.',
                },
                fontFamily: {
                  type: 'string',
                  enum: [
                    'auto',
                    'Anton',
                    'Bebas Neue',
                    'Montserrat',
                    'Bangers',
                    'Playfair Display',
                    'Black Ops One',
                    'Chakra Petch',
                    'JetBrains Mono',
                    'Permanent Marker',
                  ],
                  description:
                    'Font family override. Use Playfair Display for authority/editorial/commentary serif headlines, Bangers for comic/reaction/challenge display, Black Ops One for documentary/military/stencil impact, Chakra Petch for sporty digital timers/esports/speed/automotive, JetBrains Mono for tabular countdowns/prices/code/benchmarks, Permanent Marker for handwritten marker accents/DIY/breakdowns, Montserrat for modern mixed-case tech tutorials, Anton/Bebas Neue for loud impact, or auto to follow preset.',
                },
                accentDecoration: {
                  type: 'string',
                  enum: ['none', 'brush-underline'],
                  description:
                    'brush-underline adds an organic tapered marker swoop underneath the emphasized word or bottom line (great for sleek dev/tutorial thumbnails).',
                },
                subBadgeStyle: {
                  type: 'string',
                  enum: ['pill', 'jagged-brush', 'editorial-card'],
                  description:
                    'Sub-badge shape: pill = clean rounded badge, jagged-brush = torn brushed tape banner, editorial-card = dark card with vivid accent border.',
                },
                frameStyle: {
                  type: 'string',
                  enum: [
                    'none',
                    'outer-border',
                    'header-bar',
                    'editorial-card',
                  ],
                  description:
                    'Optional graphic frame: outer-border = rounded-inner colored frame border, header-bar = solid top banner behind top-band headlines with accent divider, editorial-card = dark rounded backing card behind stacked headlines.',
                },
                theme: {
                  type: 'string',
                  enum: ['dark', 'light'],
                  description:
                    'dark = pitch-black obsidian studio void with bright headlines (default); light = crisp high-key bright white studio background (#FFFFFF scrim) with dark #0A0A0A editorial typography (Apple/Notion/github/ai-editing style).',
                },
                calloutArrow: {
                  type: 'string',
                  enum: ['none', 'curved', 'hand-drawn'],
                  description:
                    'Optional single pointer arrow from headline toward a focal proof/detail: none (default), curved = bold tapered YouTube curved pointer, hand-drawn = organic marker-style arrow. Use sparingly (at most 1 bet per batch when pointing genuinely clarifies the hook).',
                },
                textMode: {
                  type: 'string',
                  enum: ['headline', 'none'],
                  description:
                    'headline (default) renders bold overlay text. Set none ONLY for self-explanatory visual spectacle (food, extreme challenge, before/after, cars, gaming action) with no required verbal hook — max 1 bet per batch, NEVER for finance/tutorial/news/commentary.',
                },
              },
              required: [
                'emphasisStrategy',
                'emphasisWord',
                'scaleBoost',
                'tilt',
                'shadowStyle',
                'strokeWeight',
                'italic',
                'fillStyle',
                'strokeStyle',
                'caseStyle',
                'textDepth',
                'fontFamily',
                'accentDecoration',
                'subBadgeStyle',
                'frameStyle',
                'theme',
                'calloutArrow',
                'textMode',
              ],
              additionalProperties: false,
            },
            socialCard: {
              type: 'object',
              description:
                'Optional trademark-safe social quote/post callout card (generic monogram avatar + circular check, NO X/Twitter logos). Leave quote empty string "" unless a punchy 4-8 word quote/claim strictly grounded in the user prompt adds huge visual proof.',
              properties: {
                author: { type: 'string', maxLength: 40 },
                handle: { type: 'string', maxLength: 40 },
                quote: { type: 'string', maxLength: 120 },
                theme: { type: 'string', enum: ['light', 'dark'] },
                badgeLabel: { type: 'string', maxLength: 24 },
                verified: { type: 'boolean' },
                accentColor: {
                  type: 'string',
                  maxLength: 16,
                  description:
                    'Optional #RRGGBB hex accent color or empty string "" if unused.',
                },
              },
              required: [
                'author',
                'handle',
                'quote',
                'theme',
                'badgeLabel',
                'verified',
                'accentColor',
              ],
              additionalProperties: false,
            },
            scenePrompt: { type: 'string' },
          },
          required: [
            'textLane',
            'archetype',
            'headline',
            'subBadge',
            'textPreset',
            'palette',
            'typographyDna',
            'socialCard',
            'scenePrompt',
          ],
          additionalProperties: false,
        },
      },
    },
    required: ['bets'],
    additionalProperties: false,
  };
}

function buildSystemPrompt(params: PlanThumbnailBetsParams): string {
  const lines = [
    'You are an elite YouTube thumbnail Creative Director.',
    `Generate EXACTLY ${params.variants} genuinely DISTINCT thumbnail click-bet concepts (NOT paraphrases of one scene).`,
    'Rules:',
    '1. Assign each bet a DIFFERENT archetype (emotion-reaction, proof-closeup, versus-contrast, metaphor-scene) and a DIFFERENT textLane (left-third, right-third, top-band, bottom-band).',
    '2. Every headline must be 1 to 4 punchy words creating tension or curiosity (never repeat a long essay title). Use ALL-CAPS when caseStyle is "uppercase", or sleek natural sentence-case (e.g. "A reset is coming") when caseStyle is "mixed".',
    '3. Keep the bottom-right corner free of important subjects/text (YouTube duration stamp covers it).',
    '4. Each scenePrompt describes ONLY the clean text-free background/subject plate. For theme "dark" (default): reserve pitch-black obsidian negative space (#05070B, never murky flat gray) in its assigned textLane with saturated colored rim-light/backlight halos (red, cyan, or amber-orange). For theme "light": reserve crisp high-key studio white negative space (#FFFFFF / #F8FAFC, zero dark vignette) in its assigned textLane with clean bright editorial studio lighting.',
    `5. End every scenePrompt with: "${TEXT_FREE_DIRECTIVE}"`,
    '6. Anti-cliché banlist: NO generic sci-fi space/hologram monitors, NO floating question marks, NO glowing blue AI brains, NO glowing AI/atom/neural icons, NO floating abstract code-bar diagrams, NO sterile corporate SaaS icon-card slides.',
    '7. Commit each bet to a crisp 2-3 color hex palette (#RRGGBB). For theme "dark" (default): palette.primary MUST be a BRIGHT, high-contrast headline text fill color (e.g. #FFFFFF, #FACC15, #38BDF8, #A3E635) — NEVER dark/black/charcoal; palette.accent is the vivid punch accent (e.g. #FF2E2E, #FACC15, #F43F5E); palette.scrimColor MUST be a very dark pitch-black shadow tint (#05070B, #06080E, #0F172A). For theme "light": set palette.primary to "#0A0A0A", palette.scrimColor to "#FFFFFF", and palette.accent to a saturated dark-friendly accent (e.g. #10B981, #DC2626, #2563EB).',
    '8. Vary typographyDna across bets favoring elite creator craft: use line-split (Line 1 pure white + Line 2 blazing accent or gold/fire gradient) with clean strokeWeight "none" or "hairline" and soft-lift shadow, weight-hierarchy (regular italic setup + black bold hero, caseStyle "mixed"), multi-line-rhythm (alternating vivid colors per stacked line), extrude-3d (bold stacked 3D block depth), or white-sticker (saturated fill with thick #FFFFFF outer stroke). Emit a crisp 2-5 word proof/stat subBadge ONLY when strictly grounded in facts from the user prompt (never invent unrelated metrics), otherwise "".',
    '   For textDepth: set "behind-subject" ONLY when (a) the inspiration thumbnail visibly layers the subject in front of headline text, (b) the user prompt explicitly asks for poster/editorial/behind-subject depth, or (c) on at most 1 hero top-band or bottom-band portrait bet with a short 1-3 word giant headline. Keep textDepth "front" on left-third/right-third side-split layouts, mixed-case/badge-heavy layouts, and flat-lay/abstract scenes.',
    '   For Wave 2B/3A fonts & framing: use fontFamily "Playfair Display" + frameStyle "editorial-card" for authority/commentary/documentary topics; "Bangers" + subBadgeStyle "jagged-brush" for comic/reaction/challenge energy; "Black Ops One" for stencil/military/documentary/survival; "Chakra Petch" for sporty digital timers/esports/speed/automotive; "JetBrains Mono" for tabular countdowns/prices/code/benchmarks; "Permanent Marker" for handwritten marker accents/DIY/breakdowns; frameStyle "outer-border" for bold branded product/release frames; frameStyle "header-bar" for breaking-news top-band banners; accentDecoration "brush-underline" for clean tutorial/dev-tool swoops. Use calloutArrow "curved" or "hand-drawn" ONLY when pointing from headline toward a focal detail clarifies the hook (at most 1 arrow bet per batch). Keep framing restrained (at most 1 framed/editorial bet per batch unless the inspire image shows it).',
    '   For theme: default "dark". Use "light" ONLY when (a) the inspire image is bright/minimalist white, (b) the prompt explicitly asks for a white/light studio background, or (c) clean minimalist tutorial/editorial styling fits best — pair theme "light" with scrimColor "#FFFFFF", primary "#0A0A0A", and a saturated accent (e.g. #10B981, #DC2626, #2563EB).',
    '   For Wave 3B socialCard & textMode: leave socialCard.quote as "" by default; populate a short 4-8 word quote ONLY when a social-post/news quote card genuinely strengthens proof (never invent fake quotes or trademarked X/Twitter logos). Set textMode "none" (with headline "") ONLY for pure visual spectacle (food, challenge, cars, before/after, extreme gaming) on at most 1 bet per batch.',
  ];

  if (params.noText === true && !params.headlineOverride?.trim()) {
    lines.push(
      'ZERO-TEXT MODE REQUESTED: set textMode="none", headline="", socialCard.quote="", textDepth="front", calloutArrow="none" for every bet and compose full-bleed edge-to-edge visuals.'
    );
  }
  if (params.headlineOverride?.trim()) {
    lines.push(
      `9. The user locked the headline to "${params.headlineOverride.trim()}". Use this exact headline for every bet.`
    );
  }
  if (params.hasScreenshot) {
    lines.push(
      'Note: A real crisp screenshot card will be composited deterministically on top later — do NOT ask the image model to draw UI text, screenshots, abstract code bars, floating syntax diagrams, or glowing icons in the reserved negative space behind the card.'
    );
  }
  if (params.hasLogo) {
    lines.push(
      'Note: A real crisp brand logo will be composited deterministically later — do NOT ask the image model to paint any logos.'
    );
  }
  if (params.inspireImageDataUri) {
    lines.push(
      'INSPIRE IMAGE RULE: Extract ONLY high-level visual DNA (framing, lighting contrast, energy, color hierarchy, scale). Also extract Typography DNA from the inspiration thumbnail (emphasis strategy: line-split vs. weight-hierarchy vs. multi-line-rhythm vs. colored accent word vs. tight word-pill vs. big-word scale hierarchy, fillStyle: solid vs. vertical gold/fire/ice gradient, strokeStyle: dark vs. white-sticker, caseStyle: uppercase vs. mixed, fontFamily: auto/Anton/Bebas Neue/Montserrat/Bangers/Playfair Display/Black Ops One/Chakra Petch/JetBrains Mono/Permanent Marker, accentDecoration: brush-underline when a marker swoop underlines text, subBadgeStyle: pill/jagged-brush/editorial-card, frameStyle: none/outer-border/header-bar/editorial-card, calloutArrow: none/curved/hand-drawn when a pointer arrow directs attention from text to a subject/proof, theme: light when the thumbnail uses a clean bright white background with dark text vs. dark, textDepth: behind-subject when subject overlaps in front of headline vs. front, tilt direction, stroke weight including none/hairline, shadowStyle including hard-sticker/soft-lift/dual/extrude-3d, italic slant, and optional stat/proof subBadge) and encode it into typographyDna. NEVER copy competitor faces, logos, text, or pixels.'
    );
  }
  if (params.brandContext?.primaryColor || params.brandContext?.tone) {
    lines.push(
      `Brand styling hint (optional): primary=${params.brandContext.primaryColor ?? 'n/a'}, secondary=${params.brandContext.secondaryColor ?? 'n/a'}, tone=${params.brandContext.tone ?? 'n/a'}.`
    );
  }

  return lines.join('\n');
}

function extractJsonContent(raw: unknown): string | null {
  const data = raw as {
    choices?: Array<{
      message?: { content?: string | Array<{ text?: string }> };
    }>;
  };
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (trimmed.startsWith('```')) {
      return trimmed
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, '')
        .trim();
    }
    return trimmed;
  }
  if (Array.isArray(content)) {
    return (
      content
        .map(c => c.text ?? '')
        .join('')
        .trim() || null
    );
  }
  return null;
}

export async function planThumbnailBets(
  params: PlanThumbnailBetsParams
): Promise<PlanThumbnailBetsResult> {
  const apiKey =
    params.openRouterApiKey ?? process.env.OPENROUTER_API_KEY ?? '';
  const apiUrl = (
    params.openRouterApiUrl ??
    process.env.OPENROUTER_API_URL ??
    'https://openrouter.ai/api/v1'
  ).replace(/\/$/, '');
  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  const hasVision = Boolean(params.inspireImageDataUri);
  const plannerModel = hasVision
    ? process.env.OPENROUTER_MODEL_PLANNER_VISION || DEFAULT_VISION_MODEL
    : process.env.OPENROUTER_MODEL_PLANNER || DEFAULT_TEXT_MODEL;
  const timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  if (!apiKey || typeof fetchImpl !== 'function') {
    const reason = !apiKey ? 'missing_api_key' : 'fetch_unavailable';
    logger.warn('Thumbnail planner falling back to deterministic bets', {
      reason,
      plannerModel,
      variants: params.variants,
    });
    return {
      bets: buildFallbackBets(params),
      plannerFallback: true,
      plannerModel,
      fallbackReason: reason,
    };
  }

  const userContent: Array<Record<string, unknown>> = [
    {
      type: 'text',
      text: `Video/thumbnail concept: ${params.prompt}\nRequested visual style: ${params.style}\nVariant count: ${params.variants}`,
    },
  ];
  if (params.inspireImageDataUri) {
    userContent.push({
      type: 'image_url',
      image_url: { url: params.inspireImageDataUri },
    });
  }

  const systemPrompt = buildSystemPrompt(params);
  const jsonSchema = buildPlannerJsonSchema(params.variants);
  let lastReason = 'unknown_error';

  const deadlineAt = Date.now() + timeoutMs;
  let disableThinkingForAttempt = shouldDisableThinkingForPlanner(plannerModel);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      if (!lastReason) lastReason = 'timeout';
      break;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), remainingMs);

    try {
      const messages: Array<Record<string, unknown>> = [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: hasVision ? userContent : (userContent[0]!.text as string),
        },
      ];
      if (attempt === 1) {
        messages.push({
          role: 'user',
          content:
            'Return strict valid JSON only matching the schema, with no markdown fences.',
        });
      }

      const requestBody: Record<string, unknown> = {
        model: plannerModel,
        ...(supportsCustomTemperature(plannerModel)
          ? { temperature: attempt === 0 ? 0.8 : 0.2 }
          : {}),
        ...(disableThinkingForAttempt ? { reasoning: { enabled: false } } : {}),
        messages,
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'thumbnail_bets',
            strict: true,
            schema: jsonSchema,
          },
        },
        provider: {
          require_parameters: true,
          ...(apiUrl.toLowerCase().includes('openrouter.ai')
            ? { sort: 'throughput' }
            : {}),
        },
      };

      const res = await fetchImpl(`${apiUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'X-Title': 'ThumPiks Thumbnail Planner',
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errorPreview = (await res.text().catch(() => '')).slice(0, 300);
        lastReason = `http_${res.status}`;
        logger.warn('Thumbnail planner HTTP error', {
          status: res.status,
          plannerModel,
          attempt,
          errorPreview,
        });
        // If OpenRouter rejects or filters endpoints due to `reasoning: { enabled: false }`
        // under `require_parameters: true`, retry once without the reasoning parameter.
        if (
          attempt === 0 &&
          disableThinkingForAttempt &&
          (res.status === 400 || res.status === 404)
        ) {
          disableThinkingForAttempt = false;
          continue;
        }
        if (
          res.status === 400 ||
          res.status === 401 ||
          res.status === 402 ||
          res.status === 403 ||
          res.status === 404
        ) {
          break;
        }
        continue;
      }

      const payload = await res.json();
      if (
        payload &&
        typeof payload === 'object' &&
        (payload as { error?: unknown }).error
      ) {
        lastReason = 'provider_error';
        logger.warn('Thumbnail planner received HTTP 200 provider error', {
          plannerModel,
          attempt,
        });
        continue;
      }
      const jsonText = extractJsonContent(payload);
      if (!jsonText) {
        lastReason = 'empty_content';
        continue;
      }

      const parsedJson = JSON.parse(jsonText);
      const validated = PlannerEnvelopeSchema.safeParse(parsedJson);
      if (!validated.success) {
        lastReason = 'schema_validation_failed';
        continue;
      }

      const rawBets = validated.data.bets;
      const isShortResponse = rawBets.length < params.variants;
      const paddedBets = isShortResponse
        ? [...rawBets, ...buildFallbackBets(params).slice(rawBets.length)]
        : rawBets;
      if (isShortResponse) {
        logger.warn(
          'Thumbnail planner returned fewer bets than requested; padding with fallback bets',
          {
            requested: params.variants,
            received: rawBets.length,
            plannerModel,
          }
        );
      }

      return {
        bets: enforceOrthogonality(paddedBets, params),
        plannerFallback: isShortResponse,
        plannerModel,
        ...(isShortResponse
          ? { fallbackReason: 'short_planner_response' }
          : {}),
      };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        lastReason = 'timeout';
        // Avoid doubling the 25s stall when the provider itself timed out
        break;
      } else if (err instanceof SyntaxError) {
        lastReason = 'invalid_json';
      } else {
        lastReason = err instanceof Error ? err.message : String(err);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  const sanitizedReason = sanitizePlannerFallbackReason(lastReason);
  logger.warn('Thumbnail planner falling back after failure', {
    reason: sanitizedReason,
    plannerModel,
    variants: params.variants,
  });

  return {
    bets: buildFallbackBets(params),
    plannerFallback: true,
    plannerModel,
    ...(sanitizedReason ? { fallbackReason: sanitizedReason } : {}),
  };
}
