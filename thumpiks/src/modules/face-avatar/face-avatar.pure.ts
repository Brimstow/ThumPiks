import {
  CUSTOM_EXPRESSION_MAX_LEN,
  CUSTOM_LABEL_MAX_LEN,
  FaceAvatarLimitError,
  FaceAvatarValidationError,
  MAX_IMAGE_DIMENSION_PX,
  MIN_CROP_PX,
  YOUTUBE_CHANNEL_INPUT_MAX_LEN,
  type AvatarPhotoCandidate,
  type ExpressionTag,
  type FramingPreset,
  type NormalizedCropRect,
  type ParsedYouTubeChannelInput,
  type PreserveTraits,
  type SelectedAvatarPhoto,
  type SharpCropRegion,
  type TraitMode,
} from './types';

const C0_CONTROL_MAX = 0x1f;
const C1_CONTROL_MIN = 0x7f;
const C1_CONTROL_MAX = 0x9f;

const DEFAULT_MAX_SELECTED_PHOTOS = 3;
const MAX_SELECTED_PHOTOS = 3;
const MAX_URI_DECODE_PASSES = 3;

const BARE_HANDLE_RE = /^@([A-Za-z0-9._-]{3,30})$/;
const CHANNEL_ID_RE = /^(UC[A-Za-z0-9_-]{22})$/;
const USERNAME_OR_CUSTOM_RE = /^[A-Za-z0-9._-]{1,64}$/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const HTTP_SCHEME_PREFIX_RE = /^https?:\/\//i;

const ALLOWED_YOUTUBE_HOSTS: ReadonlySet<string> = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
]);

const ALLOWED_CHANNEL_TABS: ReadonlySet<string> = new Set([
  'featured',
  'videos',
  'shorts',
  'streams',
  'playlists',
  'community',
  'about',
]);

const DISTINCT_SECONDARY_ANGLES = [
  'three_quarter_left',
  'three_quarter_right',
  'profile',
] as const;

const FRAMING_DIRECTIVES: Readonly<Record<FramingPreset, string>> = {
  '85mm_portrait':
    'Frame subject with flattering 85mm portrait lens perspective, natural facial proportions, shallow studio depth.',
  '50mm_editorial':
    'Frame subject with 50mm editorial lens perspective, crisp balanced studio composition.',
  '35mm_vlog':
    'Frame subject with 35mm creator vlog perspective, energetic close-to-camera presence.',
};

const ZERO_WIDTH_AND_BIDI_RE =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const UNICODE_TAG_RE = /[\u{E0000}-\u{E007F}]/gu;

const TRAIT_DIRECTIVES: ReadonlyArray<
  readonly [keyof PreserveTraits, { keep: string; remove: string }]
> = [
  [
    'keepGlasses',
    {
      keep: 'Preserve the subject wearing their exact glasses without removing or distorting frames.',
      remove:
        'Clear, unobstructed bare eyes, eyebrows, and smooth bare nose bridge without eyewear.',
    },
  ],
  [
    'keepFreckles',
    {
      keep: 'Preserve the subject natural freckles and skin character.',
      remove:
        'Even, clear complexion with smooth natural skin tone across cheeks and nose.',
    },
  ],
  [
    'keepFacialHair',
    {
      keep: 'Preserve the subject exact facial hair style and beard texture from the primary reference.',
      remove:
        'Completely clean-shaven face with smooth, bare natural skin across the upper lip, chin, cheeks, and jawline.',
    },
  ],
  [
    'keepPiercings',
    {
      keep: 'Preserve the subject visible piercings and jewelry accurately.',
      remove:
        'Smooth, unpierced bare skin across ears, nose, lips, and eyebrows with natural skin contours.',
    },
  ],
  [
    'keepTattoos',
    {
      keep: 'Preserve any visible tattoos accurately.',
      remove: 'Clear, unadorned natural skin without visible ink markings.',
    },
  ],
  [
    'keepNaturalAge',
    {
      keep: 'Preserve natural skin texture, pores, and authentic age features without plastic airbrushing.',
      remove:
        'Fresh, rested, gently smoothed youthful studio complexion while keeping authentic facial structure.',
    },
  ],
];

interface ResolvedPhotoCandidate {
  candidate: AvatarPhotoCandidate;
  url: string;
}

function isControlCharCode(code: number): boolean {
  return (
    code <= C0_CONTROL_MAX || (code >= C1_CONTROL_MIN && code <= C1_CONTROL_MAX)
  );
}

export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (isControlCharCode(value.charCodeAt(i))) {
      return true;
    }
  }
  return false;
}

export function stripControlChars(value: string): string {
  let result = '';
  for (let i = 0; i < value.length; i += 1) {
    if (!isControlCharCode(value.charCodeAt(i))) {
      result += value.charAt(i);
    }
  }
  return result;
}

export function sanitizeAvatarName(raw: string): string {
  return stripControlChars(raw).replace(/\s+/g, ' ').trim();
}

function sanitizeShortText(raw: string, maxLen: number): string {
  const normalized = raw
    .normalize('NFKC')
    .replace(ZERO_WIDTH_AND_BIDI_RE, '')
    .replace(UNICODE_TAG_RE, '');
  return stripControlChars(normalized)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen)
    .trim();
}

export function sanitizeExpressionCue(raw: string): string {
  return sanitizeShortText(raw, CUSTOM_EXPRESSION_MAX_LEN);
}

export function sanitizeCustomLabel(raw: string): string {
  return sanitizeShortText(raw, CUSTOM_LABEL_MAX_LEN);
}

export function normalizeTraitMode(
  value: boolean | TraitMode | undefined
): TraitMode {
  if (value === true || value === 'keep') {
    return 'keep';
  }
  if (value === 'remove') {
    return 'remove';
  }
  return 'auto';
}

export function assertPhotoCapNotReached(
  currentCount: number,
  entitlements: { maxPhotosPerAvatar: number; tier: string }
): void {
  if (
    entitlements.maxPhotosPerAvatar !== -1 &&
    currentCount >= entitlements.maxPhotosPerAvatar
  ) {
    throw new FaceAvatarLimitError(
      `This avatar already has the maximum of ${entitlements.maxPhotosPerAvatar} photo(s) for your ${entitlements.tier} plan.`,
      'AVATAR_PHOTO_LIMIT_REACHED'
    );
  }
}

export function isPhotoInReferencePool(
  photo: Pick<AvatarPhotoCandidate, 'pool' | 'sourceType'>
): boolean {
  if (photo.pool !== undefined) {
    return photo.pool === 'reference';
  }
  return photo.sourceType !== 'expression_pack';
}

export function isPhotoActiveReference(
  photo: Pick<AvatarPhotoCandidate, 'pool' | 'sourceType' | 'isActiveReference'>
): boolean {
  return isPhotoInReferencePool(photo) && photo.isActiveReference !== false;
}

function resolvePhotoUrl(photo: AvatarPhotoCandidate): string | null {
  const baked = photo.bakedUrl?.trim();
  if (baked && baked.length > 0) {
    return baked;
  }
  const raw = photo.rawUrl.trim();
  return raw.length > 0 ? raw : null;
}

function qualityRank(score: number | null | undefined): number {
  return typeof score === 'number' && Number.isFinite(score)
    ? score
    : Number.NEGATIVE_INFINITY;
}

function compareQualityAndSort(
  a: ResolvedPhotoCandidate,
  b: ResolvedPhotoCandidate
): number {
  const rankA = qualityRank(a.candidate.qualityScore);
  const rankB = qualityRank(b.candidate.qualityScore);
  if (rankB !== rankA) {
    return rankB > rankA ? 1 : -1;
  }
  return a.candidate.sortOrder - b.candidate.sortOrder;
}

function compareExpressionMatch(
  a: ResolvedPhotoCandidate,
  b: ResolvedPhotoCandidate
): number {
  const primaryDiff =
    Number(b.candidate.isPrimary) - Number(a.candidate.isPrimary);
  if (primaryDiff !== 0) {
    return primaryDiff;
  }
  return compareQualityAndSort(a, b);
}

function compareFrontAnchor(
  a: ResolvedPhotoCandidate,
  b: ResolvedPhotoCandidate
): number {
  const neutralDiff =
    Number(b.candidate.expression === 'neutral') -
    Number(a.candidate.expression === 'neutral');
  if (neutralDiff !== 0) {
    return neutralDiff;
  }
  return compareExpressionMatch(a, b);
}

function toSelectedPhoto(item: ResolvedPhotoCandidate): SelectedAvatarPhoto {
  return {
    id: item.candidate.id,
    url: item.url,
    angle: item.candidate.angle,
    expression: item.candidate.expression,
    isPrimary: item.candidate.isPrimary,
  };
}

function pickFirstMatching(
  items: readonly ResolvedPhotoCandidate[],
  predicate: (item: ResolvedPhotoCandidate) => boolean,
  comparator: (a: ResolvedPhotoCandidate, b: ResolvedPhotoCandidate) => number
): ResolvedPhotoCandidate | undefined {
  const matching = items.filter(predicate).sort(comparator);
  return matching[0];
}

function clampMaxCount(maxCount: number): number {
  if (!Number.isFinite(maxCount)) {
    return DEFAULT_MAX_SELECTED_PHOTOS;
  }
  return Math.min(MAX_SELECTED_PHOTOS, Math.max(0, Math.floor(maxCount)));
}

interface SelectionState {
  readonly limit: number;
  readonly picked: SelectedAvatarPhoto[];
  readonly pickedIds: Set<string>;
  readonly pickedAngles: Set<string>;
}

function tryPickCandidate(
  state: SelectionState,
  item: ResolvedPhotoCandidate | undefined
): void {
  if (
    !item ||
    state.picked.length >= state.limit ||
    state.pickedIds.has(item.candidate.id)
  ) {
    return;
  }
  state.pickedIds.add(item.candidate.id);
  state.pickedAngles.add(item.candidate.angle);
  state.picked.push(toSelectedPhoto(item));
}

function toValidCandidates(
  photos: readonly AvatarPhotoCandidate[]
): ResolvedPhotoCandidate[] {
  const valid: ResolvedPhotoCandidate[] = [];
  for (const candidate of photos) {
    if (!isPhotoActiveReference(candidate)) {
      continue;
    }
    const url = resolvePhotoUrl(candidate);
    if (url !== null) {
      valid.push({ candidate, url });
    }
  }
  return valid;
}

function pickSecondaryAnglePhotos(
  state: SelectionState,
  valid: readonly ResolvedPhotoCandidate[]
): void {
  for (const angle of DISTINCT_SECONDARY_ANGLES) {
    if (state.picked.length >= state.limit) {
      return;
    }
    if (!state.pickedAngles.has(angle)) {
      const match = pickFirstMatching(
        valid,
        item =>
          item.candidate.angle === angle &&
          !state.pickedIds.has(item.candidate.id),
        compareQualityAndSort
      );
      tryPickCandidate(state, match);
    }
  }
}

function fillRemainingPhotos(
  state: SelectionState,
  valid: readonly ResolvedPhotoCandidate[]
): void {
  if (state.picked.length >= state.limit) {
    return;
  }
  const remaining = valid
    .filter(item => !state.pickedIds.has(item.candidate.id))
    .sort(compareQualityAndSort);
  for (const item of remaining) {
    tryPickCandidate(state, item);
  }
}

function pickAnchorPhotos(
  state: SelectionState,
  valid: readonly ResolvedPhotoCandidate[],
  requestedExpression?: ExpressionTag
): void {
  if (requestedExpression !== undefined) {
    tryPickCandidate(
      state,
      pickFirstMatching(
        valid,
        item => item.candidate.expression === requestedExpression,
        compareExpressionMatch
      )
    );
  }
  tryPickCandidate(
    state,
    pickFirstMatching(
      valid,
      item => item.candidate.isPrimary,
      compareQualityAndSort
    )
  );
  if (!state.pickedAngles.has('front')) {
    tryPickCandidate(
      state,
      pickFirstMatching(
        valid,
        item => item.candidate.angle === 'front',
        compareFrontAnchor
      )
    );
  }
}

export function selectBestAvatarPhotos(
  photos: readonly AvatarPhotoCandidate[],
  requestedExpression?: ExpressionTag,
  maxCount = DEFAULT_MAX_SELECTED_PHOTOS
): SelectedAvatarPhoto[] {
  const limit = clampMaxCount(maxCount);
  if (limit === 0 || photos.length === 0) {
    return [];
  }

  const valid = toValidCandidates(photos);
  if (valid.length === 0) {
    return [];
  }

  const state: SelectionState = {
    limit,
    picked: [],
    pickedIds: new Set<string>(),
    pickedAngles: new Set<string>(),
  };

  pickAnchorPhotos(state, valid, requestedExpression);
  pickSecondaryAnglePhotos(state, valid);
  fillRemainingPhotos(state, valid);
  return state.picked;
}

export function recipeToPromptDirectives(
  framingPreset: FramingPreset,
  preserveTraits: PreserveTraits
): string[] {
  const directives: string[] = [];

  if (Object.prototype.hasOwnProperty.call(FRAMING_DIRECTIVES, framingPreset)) {
    directives.push(FRAMING_DIRECTIVES[framingPreset]);
  }

  for (const [traitKey, directivesByMode] of TRAIT_DIRECTIVES) {
    if (!Object.prototype.hasOwnProperty.call(preserveTraits, traitKey)) {
      continue;
    }
    const mode = normalizeTraitMode(preserveTraits[traitKey]);
    if (mode === 'keep') {
      directives.push(directivesByMode.keep);
    } else if (mode === 'remove') {
      directives.push(directivesByMode.remove);
    }
  }

  return directives;
}

function hasUnsafePathChars(value: string): boolean {
  return value.includes('..') || value.includes('\\') || hasControlChars(value);
}

export function hasPathTraversal(raw: string): boolean {
  let current = raw;
  if (hasUnsafePathChars(current)) {
    return true;
  }
  for (let pass = 0; pass < MAX_URI_DECODE_PASSES; pass += 1) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(current);
    } catch {
      return true;
    }
    if (hasUnsafePathChars(decoded)) {
      return true;
    }
    if (decoded === current) {
      return false;
    }
    current = decoded;
  }
  return false;
}

function hasDisallowedUrlAuthority(raw: string): boolean {
  if (raw.startsWith('//') || raw.startsWith('@') || raw.startsWith(':')) {
    return true;
  }
  const hasHttpPrefix = HTTP_SCHEME_PREFIX_RE.test(raw);
  if (!hasHttpPrefix && URL_SCHEME_RE.test(raw)) {
    return true;
  }
  const rest = hasHttpPrefix ? raw.replace(HTTP_SCHEME_PREFIX_RE, '') : raw;
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  return (
    authority.length === 0 || authority.includes('@') || authority.includes(':')
  );
}

function parseYouTubeUrl(raw: string): URL {
  if (hasDisallowedUrlAuthority(raw)) {
    throw new FaceAvatarValidationError(
      'Only youtube.com channel URLs, @handles, or UC channel IDs are allowed.'
    );
  }

  const candidate = HTTP_SCHEME_PREFIX_RE.test(raw) ? raw : `https://${raw}`;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new FaceAvatarValidationError(
      'Invalid YouTube channel handle, channel ID, or URL.'
    );
  }

  const isHttp = parsed.protocol === 'https:' || parsed.protocol === 'http:';
  const hasCredentialsOrPort =
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.port.length > 0;
  const isAllowedHost = ALLOWED_YOUTUBE_HOSTS.has(
    parsed.hostname.toLowerCase()
  );

  if (!isHttp || hasCredentialsOrPort || !isAllowedHost) {
    throw new FaceAvatarValidationError(
      'Only youtube.com channel URLs, @handles, or UC channel IDs are allowed.'
    );
  }

  return parsed;
}

function hasValidOptionalTab(
  segments: readonly string[],
  tabIndex: number
): boolean {
  if (segments.length === tabIndex) {
    return true;
  }
  if (segments.length === tabIndex + 1) {
    const tab = segments[tabIndex];
    return tab !== undefined && ALLOWED_CHANNEL_TABS.has(tab.toLowerCase());
  }
  return false;
}

const TWO_SEGMENT_TAB_INDEX = 2;

function parseHandleSegment(
  first: string,
  segments: readonly string[]
): ParsedYouTubeChannelInput {
  const handle = BARE_HANDLE_RE.exec(first)?.[1];
  if (!handle || !hasValidOptionalTab(segments, 1)) {
    throw new FaceAvatarValidationError('Invalid YouTube @handle.');
  }
  return {
    kind: 'handle',
    value: handle,
    normalizedKey: `handle:${handle.toLowerCase()}`,
  };
}

function parsePrefixedChannelSegment(
  prefix: string,
  second: string
): ParsedYouTubeChannelInput | null {
  if (prefix === 'channel') {
    if (!CHANNEL_ID_RE.test(second)) {
      throw new FaceAvatarValidationError('Invalid YouTube channel ID.');
    }
    return {
      kind: 'channelId',
      value: second,
      normalizedKey: `channel:${second}`,
    };
  }
  if (prefix === 'user') {
    if (!USERNAME_OR_CUSTOM_RE.test(second)) {
      throw new FaceAvatarValidationError('Invalid YouTube username.');
    }
    return {
      kind: 'username',
      value: second,
      normalizedKey: `username:${second.toLowerCase()}`,
    };
  }
  if (prefix === 'c') {
    if (!USERNAME_OR_CUSTOM_RE.test(second)) {
      throw new FaceAvatarValidationError(
        'Invalid YouTube custom channel URL.'
      );
    }
    return { kind: 'legacy_custom', value: second };
  }
  return null;
}

function parseYouTubePathSegments(
  segments: readonly string[]
): ParsedYouTubeChannelInput {
  const first = segments[0];
  if (first === undefined) {
    throw new FaceAvatarValidationError(
      'YouTube URL must point to a channel (@handle, /channel/UC..., /user/..., or /c/...).'
    );
  }
  if (first.startsWith('@')) {
    return parseHandleSegment(first, segments);
  }

  const second = segments[1];
  if (
    second !== undefined &&
    hasValidOptionalTab(segments, TWO_SEGMENT_TAB_INDEX)
  ) {
    const parsed = parsePrefixedChannelSegment(first.toLowerCase(), second);
    if (parsed !== null) {
      return parsed;
    }
  }

  throw new FaceAvatarValidationError(
    'Unsupported YouTube URL path. Provide a channel @handle, UC channel ID, or channel URL.'
  );
}

export function parseYouTubeChannelInput(
  raw: string
): ParsedYouTubeChannelInput {
  if (typeof raw !== 'string' || hasControlChars(raw)) {
    throw new FaceAvatarValidationError(
      'YouTube channel input contains invalid characters.'
    );
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > YOUTUBE_CHANNEL_INPUT_MAX_LEN) {
    throw new FaceAvatarValidationError(
      `YouTube channel input must be between 1 and ${YOUTUBE_CHANNEL_INPUT_MAX_LEN} characters.`
    );
  }

  if (hasPathTraversal(trimmed)) {
    throw new FaceAvatarValidationError(
      'YouTube channel input contains disallowed path traversal characters.'
    );
  }

  const handleMatch = BARE_HANDLE_RE.exec(trimmed);
  if (handleMatch?.[1]) {
    const value = handleMatch[1];
    return {
      kind: 'handle',
      value,
      normalizedKey: `handle:${value.toLowerCase()}`,
    };
  }

  const channelMatch = CHANNEL_ID_RE.exec(trimmed);
  if (channelMatch?.[1]) {
    const value = channelMatch[1];
    return {
      kind: 'channelId',
      value,
      normalizedKey: `channel:${value}`,
    };
  }

  const parsedUrl = parseYouTubeUrl(trimmed);
  const segments = parsedUrl.pathname
    .split('/')
    .filter(segment => segment.length > 0);
  return parseYouTubePathSegments(segments);
}

function validateImageDimensions(imgWidth: number, imgHeight: number): void {
  const validWidth =
    Number.isSafeInteger(imgWidth) &&
    imgWidth >= MIN_CROP_PX &&
    imgWidth <= MAX_IMAGE_DIMENSION_PX;
  const validHeight =
    Number.isSafeInteger(imgHeight) &&
    imgHeight >= MIN_CROP_PX &&
    imgHeight <= MAX_IMAGE_DIMENSION_PX;
  if (!validWidth || !validHeight) {
    throw new FaceAvatarValidationError(
      `Image dimensions must be safe integers between ${MIN_CROP_PX}px and ${MAX_IMAGE_DIMENSION_PX}px.`
    );
  }
}

function validateNormalizedCrop(crop: NormalizedCropRect): void {
  const values = [crop.x, crop.y, crop.width, crop.height];
  const allFinite = values.every(Number.isFinite);
  const validOrigin = crop.x >= 0 && crop.y >= 0 && crop.x < 1 && crop.y < 1;
  const validSize =
    crop.width > 0 && crop.width <= 1 && crop.height > 0 && crop.height <= 1;
  if (!allFinite || !validOrigin || !validSize) {
    throw new FaceAvatarValidationError(
      'Normalized crop rectangle is invalid.'
    );
  }
}

export function computeSharpCropRegion(
  imgWidth: number,
  imgHeight: number,
  crop: NormalizedCropRect
): SharpCropRegion {
  validateImageDimensions(imgWidth, imgHeight);
  validateNormalizedCrop(crop);

  const rawWidth = Math.round(crop.width * imgWidth);
  const rawHeight = Math.round(crop.height * imgHeight);
  const width = Math.max(MIN_CROP_PX, Math.min(imgWidth, rawWidth));
  const height = Math.max(MIN_CROP_PX, Math.min(imgHeight, rawHeight));

  const rawLeft = Math.round(crop.x * imgWidth);
  const rawTop = Math.round(crop.y * imgHeight);
  const left = Math.max(0, Math.min(imgWidth - width, rawLeft));
  const top = Math.max(0, Math.min(imgHeight - height, rawTop));

  return { left, top, width, height };
}
