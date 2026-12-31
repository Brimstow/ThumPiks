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
  textPreset: TextPresetId;
  palette: {
    primary: string;
    accent: string;
    scrimColor: string;
  };
  assetSlot?: AssetSlot | undefined;
  scenePrompt: string;
}

export interface PlanThumbnailBetsParams {
  prompt: string;
  style: string;
  variants: number;
  headlineOverride?: string;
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

export const PlannedBetSchema = z.object({
  textLane: z.enum(['left-third', 'right-third', 'top-band', 'bottom-band']),
  archetype: z.enum([
    'emotion-reaction',
    'proof-closeup',
    'versus-contrast',
    'metaphor-scene',
  ]),
  headline: z.string().min(1).max(80),
  textPreset: z.enum(['beast', 'fire', 'neon', 'clean', 'marker']),
  palette: z.object({
    primary: z.string().regex(HEX_COLOR_RE),
    accent: z.string().regex(HEX_COLOR_RE),
    scrimColor: z.string().regex(HEX_COLOR_RE),
  }),
  assetSlot: AssetSlotSchema.optional(),
  scenePrompt: z.string().min(20).max(1200),
});

const PlannerEnvelopeSchema = z.object({
  bets: z.array(PlannedBetSchema).min(1).max(4),
});

export const TEXT_FREE_DIRECTIVE =
  'No text, no letters, no numbers, no readable UI labels, no captions, no watermark.';

const DEFAULT_TEXT_MODEL = 'openai/gpt-4.1-mini';
const DEFAULT_VISION_MODEL = 'qwen/qwen3.7-flash';
const DEFAULT_TIMEOUT_MS = 10_000;
const JACCARD_DEDUP_THRESHOLD = 0.55;

const REASONING_MODEL_RE = /^openai\/(gpt-5|o1|o3|o4)/i;

/**
 * Reasoning models (GPT-5 / o-series) reject custom `temperature` values on
 * OpenAI/OpenRouter (especially with `provider.require_parameters: true`).
 */
export function supportsCustomTemperature(model: string): boolean {
  return !REASONING_MODEL_RE.test(model.trim());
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
    'Reserve the entire left 42% of the frame as clean, uncluttered dark negative space for graphic and headline overlays (no objects, no screens, no shelves, no boxes in this zone); place the main focal subject strictly in the right 58%.',
  'right-third':
    'Reserve the entire right 42% of the frame as clean, uncluttered dark negative space for graphic and headline overlays (keeping the bottom-right corner clear, no objects, no screens, no shelves, no boxes in this zone); place the main focal subject strictly in the left 58%.',
  'top-band':
    'Keep the upper 32% band completely clean and uncluttered with moody atmospheric negative space reserved for a wide headline (no head, no hair, no screens, no objects entering the top band); anchor the main visual action in the lower two-thirds.',
  'bottom-band':
    'Keep the lower-left and bottom-center band clean and dark for a bold headline (avoiding the bottom-right corner, no objects entering this band); anchor the focal subject in the upper two-thirds.',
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
    primary: '#FACC15',
    accent: '#EF4444',
    scrimColor: '#090B10',
    preset: 'beast',
  },
  {
    primary: '#FFFFFF',
    accent: '#F97316',
    scrimColor: '#0B0D12',
    preset: 'fire',
  },
  {
    primary: '#38BDF8',
    accent: '#A3E635',
    scrimColor: '#070B12',
    preset: 'neon',
  },
  {
    primary: '#FFFFFF',
    accent: '#E11D48',
    scrimColor: '#0A0A0F',
    preset: 'marker',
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
  hasScreenshot = false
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

  if (
    !trimmed.toLowerCase().includes('negative space') &&
    !trimmed.toLowerCase().includes('uncluttered')
  ) {
    parts.push(LANE_SPACE_INSTRUCTIONS[lane]);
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
    if (isTooSimilar) {
      scenePrompt = `${ARCHETYPE_FRAMING[archetype]} ${scenePrompt} ${LANE_SPACE_INSTRUCTIONS[lane]}`;
    }
    priorTokens.push(tokenize(scenePrompt));

    const finalPrompt = applyIdentityAndTextFreeContract(
      scenePrompt,
      lane,
      hasFaceRefs,
      faceRefCount,
      Boolean(params.hasScreenshot)
    );

    const headline = (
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

    return {
      textLane: lane,
      archetype,
      headline,
      textPreset: TEXT_PRESETS.includes(bet.textPreset)
        ? bet.textPreset
        : DEFAULT_PALETTES[idx % DEFAULT_PALETTES.length]!.preset,
      palette: bet.palette,
      ...(assetSlot ? { assetSlot } : {}),
      scenePrompt: finalPrompt,
    };
  });
}

function buildFallbackBets(params: PlanThumbnailBetsParams): PlannedBet[] {
  const headlineOverride = params.headlineOverride?.trim();
  const count = Math.max(1, Math.min(4, params.variants));
  const bets: PlannedBet[] = [];

  for (let i = 0; i < count; i += 1) {
    const lane = TEXT_LANES[i % TEXT_LANES.length]!;
    const archetype = BET_ARCHETYPES[i % BET_ARCHETYPES.length]!;
    const pal = DEFAULT_PALETTES[i % DEFAULT_PALETTES.length]!;
    const headlineBase =
      headlineOverride || extractFallbackHeadline(params.prompt, i);
    const rawScene = [
      `High-impact 16:9 YouTube thumbnail background (${params.style} mood): ${params.prompt}.`,
      ARCHETYPE_FRAMING[archetype],
      `Committed palette anchored around ${pal.primary} and ${pal.accent} accents against deep ${pal.scrimColor} shadows.`,
      LANE_SPACE_INSTRUCTIONS[lane],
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
      ...(params.hasScreenshot || params.hasLogo
        ? { assetSlot: defaultAssetSlotForLane(lane) }
        : {}),
      scenePrompt: applyIdentityAndTextFreeContract(
        rawScene,
        lane,
        Boolean(params.hasFaceRefs),
        params.faceRefCount ?? (params.hasFaceRefs ? 1 : 0),
        Boolean(params.hasScreenshot)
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
                    'Very dark shadow scrim color (#RRGGBB) placed behind headline text (e.g. #090B10, #0F172A, #120B18). Must be very dark (luminance <= 0.06) — NEVER light, white, or pastel.',
                },
              },
              required: ['primary', 'accent', 'scrimColor'],
              additionalProperties: false,
            },
            scenePrompt: { type: 'string' },
          },
          required: [
            'textLane',
            'archetype',
            'headline',
            'textPreset',
            'palette',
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
    '2. Every headline must be 1 to 4 punchy ALL-CAPS words creating tension or curiosity (never repeat a long essay title).',
    '3. Keep the bottom-right corner free of important subjects/text (YouTube duration stamp covers it).',
    '4. Each scenePrompt describes ONLY the clean text-free background/subject plate with explicit uncluttered negative space in its assigned textLane.',
    `5. End every scenePrompt with: "${TEXT_FREE_DIRECTIVE}"`,
    '6. Anti-cliché banlist: NO generic sci-fi space/hologram monitors, NO floating question marks, NO glowing blue AI brains, NO glowing AI/atom/neural icons, NO floating abstract code-bar diagrams, NO sterile corporate SaaS icon-card slides.',
    '7. Commit each bet to a crisp 2-3 color hex palette (#RRGGBB): palette.primary MUST be a BRIGHT, high-contrast headline text fill color (e.g. #FACC15, #FFFFFF, #38BDF8, #A3E635) — NEVER dark/black/charcoal; palette.accent is the secondary punch accent; palette.scrimColor MUST be a very dark shadow tint (e.g. #090B10, #0F172A).',
  ];

  if (params.headlineOverride?.trim()) {
    lines.push(
      `8. The user locked the headline to "${params.headlineOverride.trim()}". Use this exact headline for every bet.`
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
      'INSPIRE IMAGE RULE: Extract ONLY high-level visual DNA (framing, lighting contrast, energy, color hierarchy, scale). NEVER copy competitor faces, logos, text, or pixels.'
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

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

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
