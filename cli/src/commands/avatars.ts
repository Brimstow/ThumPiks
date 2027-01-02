import { EXIT_CODES } from '../constants.js';
import { CliError } from '../errors.js';
import type { ThumPiksHttpClient } from '../http.js';
import type { OutputWriter } from '../output.js';
import { isPlainRecord, sanitizeTerminalText } from '../sanitize.js';

export const EXPRESSION_TAGS = [
  'neutral',
  'confident',
  'excited',
  'shocked',
  'skeptical',
  'serious',
  'frustrated',
] as const;

export type CliExpressionTag = (typeof EXPRESSION_TAGS)[number];

export interface FaceAvatarPhotoSummary {
  id: string;
  pool?: string;
  expression?: string;
  customLabel?: string | null;
  isPrimary?: boolean;
  isActiveReference?: boolean;
}

export interface FaceAvatarSummaryRow {
  id: string;
  name: string;
  isDefault?: boolean;
  framingPreset?: string;
  photos?: ReadonlyArray<FaceAvatarPhotoSummary>;
  createdAt?: string;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_AVATAR_ID_LENGTH = 128;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/;

function invalidAvatarsResponseError(): CliError {
  return new CliError('Unexpected response from /api/face-avatars', {
    code: 'INVALID_RESPONSE',
    exitCode: EXIT_CODES.ERROR,
  });
}

function assertValidResolvedAvatarId(id: string): string {
  if (
    id.length === 0 ||
    id.length > MAX_AVATAR_ID_LENGTH ||
    CONTROL_CHARS_RE.test(id) ||
    /\s/.test(id)
  ) {
    throw invalidAvatarsResponseError();
  }
  return id;
}

const OPTIONAL_PHOTO_FIELDS: ReadonlyArray<{
  key: Exclude<keyof FaceAvatarPhotoSummary, 'id'>;
  kind: 'string' | 'nullable-string' | 'boolean';
}> = [
  { key: 'pool', kind: 'string' },
  { key: 'expression', kind: 'string' },
  { key: 'customLabel', kind: 'nullable-string' },
  { key: 'isPrimary', kind: 'boolean' },
  { key: 'isActiveReference', kind: 'boolean' },
];

function parseOptionalPhotoFields(
  photo: Record<string, unknown>
): Omit<FaceAvatarPhotoSummary, 'id'> {
  const out: Record<string, unknown> = {};
  for (const field of OPTIONAL_PHOTO_FIELDS) {
    const val = photo[field.key];
    if (val === undefined) {
      continue;
    }
    const valid =
      field.kind === 'nullable-string'
        ? val === null || typeof val === 'string'
        : typeof val === field.kind;
    if (!valid) {
      throw invalidAvatarsResponseError();
    }
    out[field.key] = val;
  }
  return out as Omit<FaceAvatarPhotoSummary, 'id'>;
}

function parseFaceAvatarRow(row: unknown): FaceAvatarSummaryRow {
  if (
    !isPlainRecord(row) ||
    typeof row.id !== 'string' ||
    row.id.trim().length === 0 ||
    typeof row.name !== 'string' ||
    row.name.trim().length === 0
  ) {
    throw invalidAvatarsResponseError();
  }

  if (row.isDefault !== undefined && typeof row.isDefault !== 'boolean') {
    throw invalidAvatarsResponseError();
  }

  if (
    row.framingPreset !== undefined &&
    row.framingPreset !== null &&
    typeof row.framingPreset !== 'string'
  ) {
    throw invalidAvatarsResponseError();
  }

  if (row.createdAt !== undefined && typeof row.createdAt !== 'string') {
    throw invalidAvatarsResponseError();
  }

  let photos: ReadonlyArray<FaceAvatarPhotoSummary> | undefined;
  if (row.photos !== undefined) {
    if (!Array.isArray(row.photos)) {
      throw invalidAvatarsResponseError();
    }
    const parsedPhotos: FaceAvatarPhotoSummary[] = [];
    for (const photo of row.photos) {
      if (
        !isPlainRecord(photo) ||
        typeof photo.id !== 'string' ||
        photo.id.trim().length === 0
      ) {
        throw invalidAvatarsResponseError();
      }
      parsedPhotos.push({
        id: photo.id,
        ...parseOptionalPhotoFields(photo),
      });
    }
    photos = parsedPhotos;
  }

  return {
    id: row.id,
    name: row.name,
    ...(row.isDefault !== undefined ? { isDefault: row.isDefault } : {}),
    ...(typeof row.framingPreset === 'string'
      ? { framingPreset: row.framingPreset }
      : {}),
    ...(photos !== undefined ? { photos } : {}),
    ...(row.createdAt !== undefined ? { createdAt: row.createdAt } : {}),
  };
}

export async function fetchAvatarsList(
  client: ThumPiksHttpClient
): Promise<FaceAvatarSummaryRow[]> {
  const res = await client.requestJson<unknown>('/api/face-avatars', {
    method: 'GET',
  });

  if (!isPlainRecord(res.data) || !Array.isArray(res.data.avatars)) {
    throw invalidAvatarsResponseError();
  }

  return res.data.avatars.map(parseFaceAvatarRow);
}

function summarizeAvatarPools(
  photos: ReadonlyArray<FaceAvatarPhotoSummary> | undefined
): string {
  if (!photos || photos.length === 0) {
    return '';
  }
  const hasMetadata = photos.some(
    p =>
      p.pool !== undefined ||
      (p.expression !== undefined && p.expression !== 'neutral')
  );
  if (!hasMetadata) {
    return '';
  }

  let refCount = 0;
  let mutedRefCount = 0;
  let galleryCount = 0;
  const refTagSet = new Set<string>();
  const galleryTagSet = new Set<string>();

  for (const photo of photos) {
    const isGallery = photo.pool === 'gallery';
    const isActiveRef = !isGallery && photo.isActiveReference !== false;
    if (isGallery) {
      galleryCount += 1;
    } else if (isActiveRef) {
      refCount += 1;
    } else {
      mutedRefCount += 1;
    }

    const rawExpr =
      photo.expression === 'custom' &&
      typeof photo.customLabel === 'string' &&
      photo.customLabel.trim().length > 0
        ? photo.customLabel
        : photo.expression;
    if (typeof rawExpr === 'string') {
      const safeTag = sanitizeTerminalText(rawExpr);
      if (safeTag.length > 0) {
        if (isGallery) {
          galleryTagSet.add(safeTag);
        } else if (isActiveRef && safeTag !== 'neutral') {
          refTagSet.add(safeTag);
        }
      }
    }
  }

  const refTags = Array.from(refTagSet).sort((a, b) => a.localeCompare(b));
  const galleryTags = Array.from(galleryTagSet).sort((a, b) =>
    a.localeCompare(b)
  );
  const counts: string[] = [];
  if (galleryCount > 0 || mutedRefCount > 0) {
    counts.push(
      refTags.length > 0 ? `${refCount} ref (${refTags.join(', ')})` : `${refCount} ref`
    );
    if (mutedRefCount > 0) {
      counts.push(`${mutedRefCount} muted`);
    }
    if (galleryCount > 0) {
      counts.push(
        galleryTags.length > 0
          ? `${galleryCount} gallery: ${galleryTags.join(', ')}`
          : `${galleryCount} gallery`
      );
    }
    return `  [${counts.join(', ')}]`;
  }
  return refTags.length > 0 ? `  [${refTags.join(', ')}]` : '';
}

function formatAvatarRow(avatar: FaceAvatarSummaryRow): string {
  const rawId = sanitizeTerminalText(avatar.id);
  const safeId = rawId.length > 0 ? rawId : '(invalid-id)';
  const rawName = sanitizeTerminalText(avatar.name);
  const displayName = rawName.length > 0 ? rawName : '(untitled)';
  const safePreset =
    typeof avatar.framingPreset === 'string'
      ? sanitizeTerminalText(avatar.framingPreset)
      : '';
  const photoCount = avatar.photos?.length ?? 0;
  const photoLabel = `${photoCount} ${photoCount === 1 ? 'photo' : 'photos'}`;
  const poolPart = summarizeAvatarPools(avatar.photos);
  const presetPart = safePreset.length > 0 ? `  [${safePreset}]` : '';
  const defaultPart = avatar.isDefault === true ? '  [default]' : '';
  return `${safeId}  ${displayName}  (${photoLabel})${poolPart}${presetPart}${defaultPart}`;
}

export async function runAvatarsList(
  client: ThumPiksHttpClient,
  output: OutputWriter
): Promise<number> {
  const avatars = await fetchAvatarsList(client);

  if (output.jsonMode) {
    output.emitSuccess('avatars list', { avatars, count: avatars.length });
    return EXIT_CODES.OK;
  }

  const humanText =
    avatars.length === 0
      ? 'No face avatars found.'
      : avatars.map(formatAvatarRow).join('\n');

  output.emitSuccess(
    'avatars list',
    { avatars, count: avatars.length },
    { humanText }
  );
  return EXIT_CODES.OK;
}

export async function resolveAvatarReference(
  client: ThumPiksHttpClient,
  ref: string
): Promise<string> {
  const trimmed = ref.trim();
  if (trimmed.length === 0) {
    throw new CliError(
      `Face avatar "" not found. Run 'thumpiks avatars list' to see your avatars.`,
      {
        code: 'AVATAR_NOT_FOUND',
        exitCode: EXIT_CODES.USAGE,
      }
    );
  }

  if (UUID_RE.test(trimmed)) {
    return trimmed;
  }

  const avatars = await fetchAvatarsList(client);
  const exactIdMatches = avatars.filter(avatar => avatar.id === trimmed);
  if (exactIdMatches.length > 1) {
    throw invalidAvatarsResponseError();
  }
  if (exactIdMatches.length === 1) {
    return assertValidResolvedAvatarId(exactIdMatches[0]!.id);
  }

  const needle = trimmed.toLowerCase();
  const matches = avatars.filter(
    avatar => avatar.name.trim().toLowerCase() === needle
  );

  if (matches.length === 0) {
    throw new CliError(
      `Face avatar "${sanitizeTerminalText(trimmed)}" not found. Run 'thumpiks avatars list' to see your avatars.`,
      {
        code: 'AVATAR_NOT_FOUND',
        exitCode: EXIT_CODES.USAGE,
      }
    );
  }

  if (matches.length > 1) {
    throw new CliError(
      `Multiple face avatars match "${sanitizeTerminalText(trimmed)}". Pass the exact avatar ID from 'thumpiks avatars list'.`,
      {
        code: 'AMBIGUOUS_AVATAR',
        exitCode: EXIT_CODES.USAGE,
      }
    );
  }

  return assertValidResolvedAvatarId(matches[0]!.id);
}
