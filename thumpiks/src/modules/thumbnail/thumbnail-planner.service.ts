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

const DEFAULT_TEXT_MODEL = 'openai/gpt-5-nano';
const DEFAULT_VISION_MODEL = 'qwen/qwen3.7-flash';
const DEFAULT_TIMEOUT_MS = 10_000;
const JACCARD_DEDUP_THRESHOLD = 0.55;

const LANE_SPACE_INSTRUCTIONS: Record<TextLane, string> = {
  'left-third':
    'Keep the left third uncluttered with clean, moody negative space for headline placement; place the main focal subject strictly in the right two-thirds.',
  'right-third':
    'Keep the right third uncluttered with clean, moody negative space for headline placement (keeping bottom-right corner clear); place the main focal subject in the left two-thirds.',
  'top-band':
    'Keep the upper 30% band uncluttered with clean atmospheric negative space for a wide headline; anchor the main visual action in the lower two-thirds.',
  'bottom-band':
    'Keep the lower-left and bottom-center band clean and dark for a bold headline (avoiding the bottom-right corner); anchor the focal subject in the upper two-thirds.',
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

/**
 * Derive a punchy 2-4 word fallback headline when the planner is unavailable.
 */
export function extractFallbackHeadline(prompt: string): string {
  const cleaned = prompt
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[^a-zA-Z0-9$%!?'\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const words = cleaned.split(' ').filter(Boolean).slice(0, 4);
  if (words.length === 0) return 'WAIT WHAT?';
  return words.join(' ').toUpperCase().slice(0, 36);
}

function defaultAssetSlotForLane(lane: TextLane): AssetSlot {
  if (lane === 'left-third') {
    return { x: 0.56, y: 0.14, width: 0.36, height: 0.48 };
  }
  if (lane === 'right-third') {
    return { x: 0.08, y: 0.14, width: 0.36, height: 0.48 };
  }
  return { x: 0.54, y: 0.34, width: 0.38, height: 0.44 };
}

function applyIdentityAndTextFreeContract(
  scenePrompt: string,
  lane: TextLane,
  hasFaceRefs: boolean,
  faceRefCount: number
): string {
  const trimmed = scenePrompt.trim();
  const parts: string[] = [];

  if (hasFaceRefs) {
    const count = Math.max(1, Math.min(3, faceRefCount || 1));
    const refs = Array.from({ length: count }, (_, i) => `image ${i + 1}`).join(
      ', '
    );
    parts.push(
      `IMAGE REFERENCES: ${refs} = hero subject face reference. IDENTITY LOCK: reproduce this exact person's facial structure, hair, and likeness faithfully.`
    );
  }

  parts.push(trimmed);

  if (
    !trimmed.toLowerCase().includes('negative space') &&
    !trimmed.toLowerCase().includes('uncluttered')
  ) {
    parts.push(LANE_SPACE_INSTRUCTIONS[lane]);
  }

  if (hasFaceRefs) {
    parts.push(
      'IDENTITY LOCK REMINDER: keep the exact same face, age, and likeness from the provided reference photo(s); natural skin texture, never plastic or AI-smoothed.'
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
      faceRefCount
    );

    const headline = (
      headlineOverride ||
      bet.headline ||
      extractFallbackHeadline(params.prompt)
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
  const headlineBase =
    params.headlineOverride?.trim() || extractFallbackHeadline(params.prompt);
  const count = Math.max(1, Math.min(4, params.variants));
  const bets: PlannedBet[] = [];

  for (let i = 0; i < count; i += 1) {
    const lane = TEXT_LANES[i % TEXT_LANES.length]!;
    const archetype = BET_ARCHETYPES[i % BET_ARCHETYPES.length]!;
    const pal = DEFAULT_PALETTES[i % DEFAULT_PALETTES.length]!;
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
        params.faceRefCount ?? (params.hasFaceRefs ? 1 : 0)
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
                primary: { type: 'string' },
                accent: { type: 'string' },
                scrimColor: { type: 'string' },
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
    '6. Anti-cliché banlist: NO generic sci-fi space/hologram monitors, NO floating question marks, NO glowing blue AI brains, NO sterile corporate SaaS icon-card slides.',
    '7. Commit each bet to a crisp 2-3 color hex palette (#RRGGBB).',
  ];

  if (params.headlineOverride?.trim()) {
    lines.push(
      `8. The user locked the headline to "${params.headlineOverride.trim()}". Use this exact headline for every bet.`
    );
  }
  if (params.hasScreenshot) {
    lines.push(
      'Note: A real crisp screenshot card will be composited deterministically on top later — do NOT ask the image model to draw UI text or screenshots.'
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

      const res = await fetchImpl(`${apiUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
          'X-Title': 'ThumPiks Thumbnail Planner',
        },
        body: JSON.stringify({
          model: plannerModel,
          temperature: attempt === 0 ? 0.8 : 0.2,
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
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        lastReason = `http_${res.status}`;
        if (res.status === 401 || res.status === 402 || res.status === 400) {
          break;
        }
        continue;
      }

      const payload = await res.json();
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

  logger.warn('Thumbnail planner falling back after failure', {
    reason: lastReason,
    plannerModel,
    variants: params.variants,
  });

  return {
    bets: buildFallbackBets(params),
    plannerFallback: true,
    plannerModel,
    fallbackReason: lastReason,
  };
}
