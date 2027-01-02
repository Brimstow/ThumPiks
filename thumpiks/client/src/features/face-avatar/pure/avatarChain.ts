import {
  AVATAR_MODIFIER_TOKENS,
  EXPRESSION_PACK_REACTIONS,
  type AvatarModifierToken,
  type ExpressionPackReaction,
} from '../types';

export type AvatarModifierAxis =
  | 'facialHair'
  | 'eyewear'
  | 'piercings'
  | 'hairColor'
  | 'expression';

export interface ModifierCatalogEntry {
  token: AvatarModifierToken;
  label: string;
  axis: AvatarModifierAxis;
  axisLabel: string;
}

export const AVATAR_MODIFIER_CATALOG: ReadonlyArray<ModifierCatalogEntry> = [
  { token: 'clean-shaven', label: 'Clean-Shaven', axis: 'facialHair', axisLabel: 'Facial hair' },
  { token: 'stubble', label: 'Stubble', axis: 'facialHair', axisLabel: 'Facial hair' },
  { token: 'goatee', label: 'Goatee', axis: 'facialHair', axisLabel: 'Facial hair' },
  { token: 'full-beard', label: 'Full Beard', axis: 'facialHair', axisLabel: 'Facial hair' },
  { token: 'glasses', label: 'Glasses', axis: 'eyewear', axisLabel: 'Eyewear' },
  { token: 'no-glasses', label: 'No Glasses', axis: 'eyewear', axisLabel: 'Eyewear' },
  { token: 'no-piercings', label: 'No Piercings', axis: 'piercings', axisLabel: 'Piercings' },
  { token: 'blonde-hair', label: 'Blonde Hair', axis: 'hairColor', axisLabel: 'Hair color' },
  { token: 'black-hair', label: 'Black Hair', axis: 'hairColor', axisLabel: 'Hair color' },
  { token: 'chestnut-hair', label: 'Chestnut Hair', axis: 'hairColor', axisLabel: 'Hair color' },
  { token: 'copper-hair', label: 'Copper Hair', axis: 'hairColor', axisLabel: 'Hair color' },
  { token: 'silver-hair', label: 'Silver Hair', axis: 'hairColor', axisLabel: 'Hair color' },
  { token: 'blue-hair', label: 'Blue Hair', axis: 'hairColor', axisLabel: 'Hair color' },
  { token: 'confident', label: 'Confident', axis: 'expression', axisLabel: 'Expression' },
  { token: 'excited', label: 'Excited', axis: 'expression', axisLabel: 'Expression' },
  { token: 'shocked', label: 'Shocked', axis: 'expression', axisLabel: 'Expression' },
  { token: 'skeptical', label: 'Skeptical', axis: 'expression', axisLabel: 'Expression' },
  { token: 'serious', label: 'Serious', axis: 'expression', axisLabel: 'Expression' },
  { token: 'frustrated', label: 'Frustrated', axis: 'expression', axisLabel: 'Expression' },
];

const MODIFIER_SET: ReadonlySet<string> = new Set(AVATAR_MODIFIER_TOKENS);
const MODIFIER_AXIS_MAP: Readonly<Record<AvatarModifierToken, AvatarModifierAxis>> =
  Object.fromEntries(AVATAR_MODIFIER_CATALOG.map(e => [e.token, e.axis])) as Record<
    AvatarModifierToken,
    AvatarModifierAxis
  >;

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

const EXPRESSION_SET: ReadonlySet<string> = new Set(EXPRESSION_PACK_REACTIONS);
const AVATAR_CHAIN_REGEX = /(^|[^a-zA-Z0-9])(@([a-zA-Z][a-zA-Z0-9-]*)(?:\(([^)]*)\))?)/g;
const MAX_TYPO_DISTANCE = 2;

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

export function normalizeModifierToken(raw: string): AvatarModifierToken | null {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
  if (cleaned.length === 0) return null;
  if (MODIFIER_SET.has(cleaned)) {
    return cleaned as AvatarModifierToken;
  }
  return MODIFIER_ALIASES[cleaned] ?? null;
}

export function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j += 1) prev[j] = curr[j];
  }
  return prev[n];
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
  start: number;
  end: number;
}

export interface ParsedAvatarChain {
  avatarId: string | null;
  avatarName: string | null;
  avatarSlug: string;
  rawToken: string;
  start: number;
  end: number;
  modifiers: AvatarModifierToken[];
  expression?: ExpressionPackReaction;
  conflicts: ModifierConflict[];
  unknownTokens: UnknownModifierToken[];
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

    const axisWinners = new Map<AvatarModifierAxis, AvatarModifierToken>();
    const conflicts: ModifierConflict[] = [];
    const unknownTokens: UnknownModifierToken[] = [];

    if (rawParamString !== undefined) {
      const parenOffset = fullToken.indexOf('(') + 1;
      let cursor = start + parenOffset;
      const parts = rawParamString.split(',');
      for (const part of parts) {
        const leadingWs = part.length - part.trimStart().length;
        const trimmed = part.trim();
        if (trimmed.length > 0) {
          const resolved = normalizeModifierToken(trimmed);
          if (!resolved) {
            unknownTokens.push({
              raw: trimmed,
              suggestion: suggestModifierFix(trimmed),
              start: cursor + leadingWs,
              end: cursor + leadingWs + trimmed.length,
            });
          } else {
            const axis = MODIFIER_AXIS_MAP[resolved];
            const prev = axisWinners.get(axis);
            if (prev && prev !== resolved) {
              conflicts.push({ axis, overridden: prev, by: resolved });
            }
            axisWinners.set(axis, resolved);
          }
        }
        cursor += part.length + 1;
      }
    }

    const modifiers = Array.from(axisWinners.values());
    const exprWinner = axisWinners.get('expression');
    const expression =
      exprWinner && EXPRESSION_SET.has(exprWinner)
        ? (exprWinner as ExpressionPackReaction)
        : undefined;
    const matchedAvatar = bySlug.get(slug) ?? null;

    const parsed: ParsedAvatarChain = {
      avatarId: matchedAvatar?.id ?? null,
      avatarName: matchedAvatar?.name ?? null,
      avatarSlug: slug,
      rawToken: fullToken,
      start,
      end,
      modifiers,
      ...(expression ? { expression } : {}),
      conflicts,
      unknownTokens,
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

export type ActivePromptTrigger =
  | { kind: 'idle' }
  | {
      kind: 'avatar';
      query: string;
      replaceStart: number;
      replaceEnd: number;
    }
  | {
      kind: 'param';
      avatarSlug: string;
      query: string;
      usedModifiers: AvatarModifierToken[];
      replaceStart: number;
      replaceEnd: number;
    };

/**
 * Pure text-based trigger detection reading strictly `prompt.slice(0, caret)`.
 * Works reliably on desktop, mobile swipe/autocorrect, paste, and cursor repositions.
 */
export function detectActivePromptTrigger(
  prompt: string,
  caret: number
): ActivePromptTrigger {
  const safeCaret = Math.max(0, Math.min(prompt.length, caret));
  const before = prompt.slice(0, safeCaret);

  // 1. Check if cursor is inside an open `@slug(...)` parameter list
  const openParamMatch = /(^|[^a-zA-Z0-9])@([a-zA-Z][a-zA-Z0-9-]*)\(([^)]*)$/.exec(
    before
  );
  if (openParamMatch) {
    const slug = (openParamMatch[2] ?? '').toLowerCase();
    const inside = openParamMatch[3] ?? '';
    const lastCommaIdx = inside.lastIndexOf(',');
    const currentSeg = lastCommaIdx >= 0 ? inside.slice(lastCommaIdx + 1) : inside;
    const leadingWs = currentSeg.length - currentSeg.trimStart().length;
    const query = currentSeg.trim().toLowerCase();
    const usedModifiers: AvatarModifierToken[] = [];
    if (lastCommaIdx >= 0) {
      for (const piece of inside.slice(0, lastCommaIdx).split(',')) {
        const norm = normalizeModifierToken(piece);
        if (norm) usedModifiers.push(norm);
      }
    }
    const replaceStart =
      safeCaret - currentSeg.length + leadingWs;
    return {
      kind: 'param',
      avatarSlug: slug,
      query,
      usedModifiers,
      replaceStart,
      replaceEnd: safeCaret,
    };
  }

  // 2. Check if cursor is right after an `@query` mention (email-safe prefix)
  const avatarMatch = /(^|[^a-zA-Z0-9])@([a-z0-9-]*)$/i.exec(before);
  if (avatarMatch) {
    const query = (avatarMatch[2] ?? '').toLowerCase();
    const replaceStart = safeCaret - query.length - 1;
    return {
      kind: 'avatar',
      query,
      replaceStart,
      replaceEnd: safeCaret,
    };
  }

  return { kind: 'idle' };
}

export function toggleModifierExclusiveByAxis(
  prev: readonly AvatarModifierToken[],
  token: AvatarModifierToken
): AvatarModifierToken[] {
  if (prev.includes(token)) {
    return prev.filter(m => m !== token);
  }
  const axis = MODIFIER_AXIS_MAP[token];
  return [...prev.filter(m => MODIFIER_AXIS_MAP[m] !== axis), token];
}

export function formatAvatarChainToken(
  slug: string,
  modifiers: readonly AvatarModifierToken[]
): string {
  const unique = Array.from(new Set(modifiers));
  return unique.length > 0 ? `@${slug}(${unique.join(', ')})` : `@${slug}`;
}

/**
 * Surgically replaces ONLY the `@slug(...)` span in `prompt`, leaving
 * surrounding user prose (e.g. "red hoodie zipped up") and newlines intact.
 */
export function patchPromptAvatarToken(
  prompt: string,
  avatarSlug: string,
  nextModifiers: readonly AvatarModifierToken[],
  avatars: readonly { id: string; name: string }[] = []
): { prompt: string; tokenEnd: number } {
  const formatted = formatAvatarChainToken(avatarSlug, nextModifiers);
  const existing = parseAvatarChainInPrompt(prompt, avatars);

  if (existing) {
    const before = prompt.slice(0, existing.start);
    const after = prompt.slice(existing.end);
    const nextPrompt = `${before}${formatted}${after}`;
    return { prompt: nextPrompt, tokenEnd: existing.start + formatted.length };
  }

  const trimmedStart = prompt.trimStart();
  if (trimmedStart.length === 0) {
    return { prompt: `${formatted} `, tokenEnd: formatted.length + 1 };
  }
  const nextPrompt = `${formatted} ${trimmedStart}`;
  return { prompt: nextPrompt, tokenEnd: formatted.length + 1 };
}

export function removeAvatarTokenFromPrompt(
  prompt: string,
  avatars: readonly { id: string; name: string }[] = []
): string {
  const existing = parseAvatarChainInPrompt(prompt, avatars);
  if (!existing) return prompt;
  const before = prompt.slice(0, existing.start);
  const after = prompt.slice(existing.end);
  return `${before}${after}`.replace(/(?<=\S)[^\S\r\n]{2,}/g, ' ').trimStart();
}

export function applyModifierSuggestionFix(
  prompt: string,
  unknown: UnknownModifierToken
): { prompt: string; nextCaret: number } | null {
  if (!unknown.suggestion) return null;
  const before = prompt.slice(0, unknown.start);
  const after = prompt.slice(unknown.end);
  return {
    prompt: `${before}${unknown.suggestion}${after}`,
    nextCaret: unknown.start + unknown.suggestion.length,
  };
}
