import {
  EXPRESSION_PACK_REACTIONS,
  type AvatarPhotoCandidate,
  type ExpressionPackReaction,
  type ExpressionTag,
  type PreserveTraits,
} from './types';

export const AVATAR_MODIFIER_TOKENS = [
  // Facial hair axis
  'clean-shaven',
  'stubble',
  'goatee',
  'full-beard',
  // Eyewear axis
  'glasses',
  'no-glasses',
  // Piercings axis
  'no-piercings',
  // Hair color axis
  'blonde-hair',
  'black-hair',
  'chestnut-hair',
  'copper-hair',
  'silver-hair',
  'blue-hair',
  // Expression axis
  'confident',
  'excited',
  'shocked',
  'skeptical',
  'serious',
  'frustrated',
] as const;

export type AvatarModifierToken = (typeof AVATAR_MODIFIER_TOKENS)[number];

export type AvatarModifierAxis =
  | 'facialHair'
  | 'eyewear'
  | 'piercings'
  | 'hairColor'
  | 'expression';

const MODIFIER_SET: ReadonlySet<string> = new Set(AVATAR_MODIFIER_TOKENS);

const MODIFIER_AXIS_MAP: Readonly<
  Record<AvatarModifierToken, AvatarModifierAxis>
> = {
  'clean-shaven': 'facialHair',
  stubble: 'facialHair',
  goatee: 'facialHair',
  'full-beard': 'facialHair',
  glasses: 'eyewear',
  'no-glasses': 'eyewear',
  'no-piercings': 'piercings',
  'blonde-hair': 'hairColor',
  'black-hair': 'hairColor',
  'chestnut-hair': 'hairColor',
  'copper-hair': 'hairColor',
  'silver-hair': 'hairColor',
  'blue-hair': 'hairColor',
  confident: 'expression',
  excited: 'expression',
  shocked: 'expression',
  skeptical: 'expression',
  serious: 'expression',
  frustrated: 'expression',
};

const MODIFIER_ALIASES: Readonly<Record<string, AvatarModifierToken>> = {
  'no-beard': 'clean-shaven',
  'no-goatee': 'clean-shaven',
  'no-facial-hair': 'clean-shaven',
  shaved: 'clean-shaven',
  'clean-shave': 'clean-shaven',
  'light-stubble': 'stubble',
  beard: 'full-beard',
  eyewear: 'glasses',
  'add-glasses': 'glasses',
  'remove-glasses': 'no-glasses',
  'remove-piercings': 'no-piercings',
  blonde: 'blonde-hair',
  'black-hair': 'black-hair',
  black: 'black-hair',
  'brown-hair': 'chestnut-hair',
  chestnut: 'chestnut-hair',
  'red-hair': 'copper-hair',
  'ginger-hair': 'copper-hair',
  copper: 'copper-hair',
  'gray-hair': 'silver-hair',
  'grey-hair': 'silver-hair',
  silver: 'silver-hair',
  blue: 'blue-hair',
};

const MODIFIER_EXACT_VARIANT_LABELS: Readonly<
  Partial<Record<AvatarModifierToken, readonly string[]>>
> = {
  'clean-shaven': ['clean shaven'],
  stubble: ['light stubble', 'stubble'],
  goatee: ['goatee'],
  'full-beard': ['full beard'],
  glasses: ['add glasses', 'glasses'],
  'no-glasses': ['remove glasses', 'no glasses'],
  'no-piercings': ['remove piercings', 'no piercings'],
  'blonde-hair': ['golden blonde', 'blonde', 'blonde hair'],
  'black-hair': ['jet black', 'black hair'],
  'chestnut-hair': ['chestnut brown', 'chestnut', 'chestnut hair'],
  'copper-hair': ['copper red', 'copper', 'copper hair'],
  'silver-hair': ['silver gray', 'silver', 'silver hair'],
  'blue-hair': ['electric blue', 'blue hair'],
};

function normalizeVariantLabel(label: string): string {
  return label
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ');
}

const EXPRESSION_MODIFIER_DIRECTIVES: Readonly<
  Record<ExpressionPackReaction, string>
> = {
  confident:
    'Expression: subtle confident half-smile, poised direct eye contact, relaxed shoulders.',
  excited:
    'Expression: bright genuine excitement, raised eyebrows, open enthusiastic smile, energetic wide eyes.',
  shocked:
    'Expression: dramatic surprised expression, wide alert eyes, raised eyebrows, mouth slightly open in disbelief.',
  skeptical:
    'Expression: skeptical questioning expression, one eyebrow slightly raised, slight head tilt, knowing gaze.',
  serious:
    'Expression: focused serious expression, calm direct stare, steady jaw, composed intensity.',
  frustrated:
    'Expression: relatable frustrated expression, slightly furrowed brow, tense lips.',
};

const MODIFIER_PROMPT_DIRECTIVES: Readonly<
  Partial<Record<AvatarModifierToken, string>>
> = {
  stubble:
    'Style the subject with neat, even light designer stubble across the upper lip, chin, and jawline.',
  goatee:
    'Style the subject with a clean, well-groomed goatee (mustache and trimmed chin beard) and bare cheeks.',
  'full-beard':
    'Style the subject with a neatly trimmed, dense natural full beard and mustache matching their hair color.',
  glasses:
    'Have the subject wear sleek, clear anti-reflective eyeglasses resting naturally on the nose bridge with both eyes fully visible.',
  'blonde-hair':
    'Render the subject scalp hair in warm natural golden blonde while preserving eyebrows, skin tone, and haircut.',
  'black-hair':
    'Render the subject scalp hair in rich natural jet black while preserving eyebrows, skin tone, and haircut.',
  'chestnut-hair':
    'Render the subject scalp hair in deep glossy chestnut brown while preserving eyebrows, skin tone, and haircut.',
  'copper-hair':
    'Render the subject scalp hair in rich natural copper red while preserving eyebrows, skin tone, and haircut.',
  'silver-hair':
    'Render the subject scalp hair in crisp salt-and-pepper silver gray while preserving eyebrows, skin tone, and haircut.',
  'blue-hair':
    'Render the subject scalp hair in vibrant studio electric blue while preserving eyebrows, skin tone, and haircut.',
};

const EXPRESSION_REACTION_SET: ReadonlySet<string> = new Set(
  EXPRESSION_PACK_REACTIONS
);

// Email-safe trigger: must be preceded by start-of-string or non-alphanumeric char
const AVATAR_CHAIN_REGEX =
  /(^|[^a-zA-Z0-9])(@([a-zA-Z][a-zA-Z0-9-]*)(?:\(([^)]*)\))?)/g;
const MAX_TYPO_DISTANCE = 2;

export function isValidAvatarModifier(
  value: unknown
): value is AvatarModifierToken {
  return typeof value === 'string' && MODIFIER_SET.has(value);
}

export function normalizeModifierToken(
  raw: string
): AvatarModifierToken | null {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
  if (cleaned.length === 0) return null;
  if (isValidAvatarModifier(cleaned)) {
    return cleaned;
  }
  return MODIFIER_ALIASES[cleaned] ?? null;
}

export function toAvatarSlug(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return slug.length > 0 ? slug : 'avatar';
}

export interface AvatarSlugEntry {
  id: string;
  name: string;
  slug: string;
}

export function buildAvatarSlugMap<T extends { id: string; name: string }>(
  avatars: readonly T[]
): Array<T & { slug: string }> {
  const reserved = new Set<string>();
  return avatars.map(avatar => {
    const base = toAvatarSlug(avatar.name);
    let candidate = base;
    let suffix = 2;
    while (reserved.has(candidate)) {
      candidate = `${base}-${suffix}`;
      suffix += 1;
    }
    reserved.add(candidate);
    return { ...avatar, slug: candidate };
  });
}

export function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j += 1) {
    prev[j] = j;
  }
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      const del = (prev[j] ?? 0) + 1;
      const ins = (curr[j - 1] ?? 0) + 1;
      const sub = (prev[j - 1] ?? 0) + cost;
      curr[j] = Math.min(del, ins, sub);
    }
    for (let j = 0; j <= n; j += 1) {
      prev[j] = curr[j] ?? 0;
    }
  }
  return prev[n] ?? 0;
}

export function suggestModifierFix(raw: string): AvatarModifierToken | null {
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
  if (normalized.length < 2) return null;
  let best: AvatarModifierToken | null = null;
  let bestDist = MAX_TYPO_DISTANCE + 1;
  for (const candidate of AVATAR_MODIFIER_TOKENS) {
    const dist = levenshteinDistance(normalized, candidate);
    if (dist > 0 && dist < bestDist) {
      bestDist = dist;
      best = candidate;
    }
  }
  return best;
}

export interface ModifierConflict {
  axis: AvatarModifierAxis;
  overridden: AvatarModifierToken;
  by: AvatarModifierToken;
}

export interface UnknownModifierToken {
  raw: string;
  suggestion: AvatarModifierToken | null;
}

export interface ParsedAvatarChain {
  avatarId: string | null;
  avatarSlug: string;
  rawToken: string;
  start: number;
  end: number;
  modifiers: AvatarModifierToken[];
  expression?: ExpressionPackReaction | undefined;
  conflicts: ModifierConflict[];
  unknownTokens: UnknownModifierToken[];
}

export function reduceModifierTokens(rawTokens: readonly string[]): {
  modifiers: AvatarModifierToken[];
  expression?: ExpressionPackReaction | undefined;
  conflicts: ModifierConflict[];
  unknownTokens: UnknownModifierToken[];
} {
  const axisWinners = new Map<AvatarModifierAxis, AvatarModifierToken>();
  const conflicts: ModifierConflict[] = [];
  const unknownTokens: UnknownModifierToken[] = [];

  for (const raw of rawTokens) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const resolved = normalizeModifierToken(trimmed);
    if (!resolved) {
      unknownTokens.push({
        raw: trimmed,
        suggestion: suggestModifierFix(trimmed),
      });
      continue;
    }
    const axis = MODIFIER_AXIS_MAP[resolved];
    const existing = axisWinners.get(axis);
    if (existing && existing !== resolved) {
      conflicts.push({ axis, overridden: existing, by: resolved });
    }
    axisWinners.set(axis, resolved);
  }

  const modifiers = Array.from(axisWinners.values());
  const exprWinner = axisWinners.get('expression');
  const expression =
    exprWinner && EXPRESSION_REACTION_SET.has(exprWinner)
      ? (exprWinner as ExpressionPackReaction)
      : undefined;

  return {
    modifiers,
    ...(expression ? { expression } : {}),
    conflicts,
    unknownTokens,
  };
}

export function parseAvatarChainInPrompt(
  prompt: string,
  avatars: readonly { id: string; name: string }[] = []
): ParsedAvatarChain | null {
  const slugged = buildAvatarSlugMap(avatars);
  const bySlug = new Map(slugged.map(a => [a.slug, a]));

  AVATAR_CHAIN_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  let fallbackUnmatched: ParsedAvatarChain | null = null;

  while ((match = AVATAR_CHAIN_REGEX.exec(prompt)) !== null) {
    const prefix = match[1] ?? '';
    const fullToken = match[2] ?? '';
    const slug = (match[3] ?? '').toLowerCase();
    const rawParamString = match[4];
    const start = match.index + prefix.length;
    const end = start + fullToken.length;

    const rawParams =
      rawParamString !== undefined ? rawParamString.split(',') : [];
    const reduced = reduceModifierTokens(rawParams);
    const matchedAvatar = bySlug.get(slug) ?? null;

    const parsed: ParsedAvatarChain = {
      avatarId: matchedAvatar?.id ?? null,
      avatarSlug: slug,
      rawToken: fullToken,
      start,
      end,
      modifiers: reduced.modifiers,
      ...(reduced.expression ? { expression: reduced.expression } : {}),
      conflicts: reduced.conflicts,
      unknownTokens: reduced.unknownTokens,
    };

    if (matchedAvatar) {
      return parsed;
    }
    if (!fallbackUnmatched) {
      fallbackUnmatched = parsed;
    }
  }

  return fallbackUnmatched;
}

/**
 * Replaces a matched `@slug(...)` token with natural subject phrasing (or strips
 * stray unresolved `@slug(...)` tokens) so multimodal models never render raw
 * token syntax as caption text on the generated thumbnail.
 * Preserves newlines and surrounding prose verbatim.
 */
export function spliceAvatarChainForGeneration(
  prompt: string,
  matchedChain: ParsedAvatarChain | null,
  replacementPhrase = 'the person from Reference Image 1'
): string {
  let result = prompt;
  if (matchedChain && matchedChain.end <= result.length) {
    const before = result.slice(0, matchedChain.start);
    const after = result.slice(matchedChain.end);
    const needsLeftSpace =
      before.length > 0 && !/\s$/.test(before) && replacementPhrase.length > 0;
    const needsRightSpace =
      after.length > 0 && !/^\s/.test(after) && replacementPhrase.length > 0;
    const spliced = `${before}${needsLeftSpace ? ' ' : ''}${replacementPhrase}${needsRightSpace ? ' ' : ''}${after}`;
    result = spliced.replace(/(?<=\S)[^\S\r\n]{2,}/g, ' ');
  }

  // Defensive strip of any remaining unresolved @slug(...) tokens so syntax never leaks into renders
  result = result.replace(
    /(^|[^a-zA-Z0-9])@[a-zA-Z][a-zA-Z0-9-]*\([^)]*\)/g,
    '$1'
  );
  return result.replace(/(?<=\S)[^\S\r\n]{2,}/g, ' ').trim();
}

export interface ResolvedModifierOverrides {
  effectiveTraits: PreserveTraits;
  modifierDirectives: string[];
  expressionOverride?: ExpressionTag | undefined;
  hasAppearanceOverride: boolean;
}

export function resolveAvatarModifierOverrides(
  baseTraits: PreserveTraits,
  modifiers: readonly AvatarModifierToken[]
): ResolvedModifierOverrides {
  const reduced = reduceModifierTokens(modifiers);
  const effectiveTraits: PreserveTraits = { ...baseTraits };
  const modifierDirectives: string[] = [];
  let expressionOverride: ExpressionTag | undefined;
  let hasAppearanceOverride = false;

  for (const mod of reduced.modifiers) {
    const axis = MODIFIER_AXIS_MAP[mod];
    if (axis === 'expression') {
      const expr = mod as ExpressionPackReaction;
      expressionOverride = expr;
      modifierDirectives.push(EXPRESSION_MODIFIER_DIRECTIVES[expr]);
      continue;
    }

    hasAppearanceOverride = true;
    if (mod === 'clean-shaven') {
      effectiveTraits.keepFacialHair = 'remove';
      continue;
    }
    if (mod === 'no-glasses') {
      effectiveTraits.keepGlasses = 'remove';
      continue;
    }
    if (mod === 'no-piercings') {
      effectiveTraits.keepPiercings = 'remove';
      continue;
    }
    if (mod === 'glasses') {
      effectiveTraits.keepGlasses = 'keep';
    }
    if (mod === 'stubble' || mod === 'goatee' || mod === 'full-beard') {
      effectiveTraits.keepFacialHair = 'auto';
    }
    const directive = MODIFIER_PROMPT_DIRECTIVES[mod];
    if (directive) {
      modifierDirectives.push(directive);
    }
  }

  return {
    effectiveTraits,
    modifierDirectives,
    ...(expressionOverride ? { expressionOverride } : {}),
    hasAppearanceOverride,
  };
}

/**
 * Returns the facial expression prompt directive for non-neutral Expression Pack tags.
 */
export function getExpressionDirective(
  expression: ExpressionTag | undefined
): string | null {
  if (!expression || !EXPRESSION_REACTION_SET.has(expression)) {
    return null;
  }
  return EXPRESSION_MODIFIER_DIRECTIVES[expression as ExpressionPackReaction];
}

function toTimestampMs(value: Date | string | null | undefined): number {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
  }
  return Number.NEGATIVE_INFINITY;
}

/**
 * Selects the best Expression Pack gallery photo matching a non-neutral expression.
 * Returns null for `undefined` or `'neutral'` so synthetic gallery takes never
 * displace real uploaded photos in the active Reference Pool.
 *
 * Tie-breaker order:
 * 1. Baked / Beauty Studio refined (`bakedUrl` present)
 * 2. Newest `createdAt` DESC
 * 3. `sortOrder` ASC
 */
export function findBestGalleryExpressionPhoto<
  T extends AvatarPhotoCandidate & {
    createdAt?: Date | string | null | undefined;
  },
>(photos: readonly T[], expression: ExpressionTag | undefined): T | null {
  if (!expression || !EXPRESSION_REACTION_SET.has(expression)) {
    return null;
  }
  const matches = photos.filter(
    p =>
      p.pool === 'gallery' &&
      p.sourceType !== 'photo_variant' &&
      p.expression === expression &&
      (p.bakedUrl?.trim() || p.rawUrl.trim()).length > 0
  );
  if (matches.length === 0) {
    return null;
  }
  matches.sort((a, b) => {
    const bakedDiff =
      Number(Boolean(b.bakedUrl?.trim())) - Number(Boolean(a.bakedUrl?.trim()));
    if (bakedDiff !== 0) {
      return bakedDiff;
    }
    const timeA = toTimestampMs(a.createdAt);
    const timeB = toTimestampMs(b.createdAt);
    if (timeB !== timeA) {
      return timeB > timeA ? 1 : -1;
    }
    return a.sortOrder - b.sortOrder;
  });
  return matches[0] ?? null;
}

/**
 * Reference Check helper: looks for an already-saved `photo_variant` or
 * `expression_pack` photo matching the requested chained modifiers so the
 * backend can promote it directly to Anchor #1 instead of re-synthesizing.
 */
export function findMatchingSavedPhotoForModifiers<
  T extends AvatarPhotoCandidate & {
    customLabel?: string | null | undefined;
    createdAt?: Date | string | null | undefined;
  },
>(
  photos: readonly T[],
  modifiers: readonly AvatarModifierToken[],
  expression?: ExpressionTag
): { photo: T; matchKind: 'variant' | 'expression' } | null {
  const appearanceMods = modifiers.filter(
    m => MODIFIER_AXIS_MAP[m] !== 'expression'
  );

  if (appearanceMods.length > 0) {
    const variantPhotos = photos.filter(
      p =>
        p.sourceType === 'photo_variant' &&
        !(p.pool === 'reference' && p.isActiveReference === false)
    );
    // Require exact normalized label segment equality and full coverage of all requested appearance modifiers
    for (const candidate of variantPhotos) {
      const rawLabel = candidate.customLabel ?? '';
      if (!rawLabel.trim()) continue;
      const segments = rawLabel
        .split(/[,+/]/)
        .map(normalizeVariantLabel)
        .filter(Boolean);
      if (segments.length === 0) continue;
      const matchesAll = appearanceMods.every(mod => {
        const exactLabels = MODIFIER_EXACT_VARIANT_LABELS[mod] ?? [];
        return exactLabels.some(expected => segments.includes(expected));
      });
      if (matchesAll) {
        return { photo: candidate, matchKind: 'variant' };
      }
    }
  }

  const exprMod = modifiers.find(m => MODIFIER_AXIS_MAP[m] === 'expression');
  const targetExpr = (exprMod as ExpressionTag | undefined) ?? expression;
  const matchingExpr = findBestGalleryExpressionPhoto(photos, targetExpr);
  if (matchingExpr) {
    return { photo: matchingExpr, matchKind: 'expression' };
  }

  return null;
}
