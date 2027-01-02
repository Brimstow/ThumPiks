import {
  authDelete,
  authFetch,
  authGet,
  authPatch,
  authPost,
} from '../../../utils/api';
import type {
  AttachAvatarPhotoInput,
  AttachAvatarPhotoResponse,
  CommitYouTubeVideoInput,
  CreateFaceAvatarInput,
  CreatePhotoVariantInput,
  ExpressionPackJobRecord,
  ExpressionPackTier,
  ExpressionPackTierPricing,
  FaceAvatarPhotoRecord,
  FaceAvatarRecord,
  PostGenPassType,
  PostGenPolishJobRecord,
  StartExpressionPackOptions,
  StartPostGenPolishInput,
  UpdateAvatarPhotoInput,
  UpdateFaceAvatarInput,
  YouTubeChannelPreview,
  YouTubeVideoPreview,
} from '../types';

const FACE_AVATAR_BASE = '/api/face-avatars';

export class FaceAvatarApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly canonicalPhotos?: FaceAvatarPhotoRecord[];

  constructor(
    message: string,
    status: number,
    code?: string,
    canonicalPhotos?: FaceAvatarPhotoRecord[]
  ) {
    super(message);
    this.name = 'FaceAvatarApiError';
    this.status = status;
    this.code = code;
    this.canonicalPhotos = canonicalPhotos;
    Object.setPrototypeOf(this, FaceAvatarApiError.prototype);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPhotoRecord(value: unknown): value is FaceAvatarPhotoRecord {
  return (
    isRecord(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.rawUrl)
  );
}

function isAvatarRecord(value: unknown): value is FaceAvatarRecord {
  return (
    isRecord(value) &&
    isNonEmptyString(value.id) &&
    typeof value.name === 'string' &&
    Array.isArray(value.photos) &&
    value.photos.every(isPhotoRecord)
  );
}

function isYouTubeVideoPreview(value: unknown): value is YouTubeVideoPreview {
  return (
    isRecord(value) &&
    isNonEmptyString(value.videoId) &&
    isNonEmptyString(value.previewUrl)
  );
}

async function parseJsonSafe(
  res: Response
): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = await res.json();
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function buildApiError(
  res: Response,
  body: Record<string, unknown> | null,
  fallbackMessage: string
): FaceAvatarApiError {
  const errorMessage =
    typeof body?.error === 'string' && body.error.trim().length > 0
      ? body.error.trim()
      : typeof body?.message === 'string' && body.message.trim().length > 0
        ? body.message.trim()
        : fallbackMessage;
  const code =
    typeof body?.code === 'string' && body.code.trim().length > 0
      ? body.code.trim()
      : undefined;
  const canonicalPhotos =
    Array.isArray(body?.photos) && body.photos.every(isPhotoRecord)
      ? body.photos
      : undefined;
  return new FaceAvatarApiError(
    errorMessage,
    res.status,
    code,
    canonicalPhotos
  );
}

function parseWarnings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is string => typeof item === 'string' && item.trim().length > 0
  );
}

function encodeId(id: string): string {
  return encodeURIComponent(id);
}

export async function listFaceAvatars(options?: {
  signal?: AbortSignal;
}): Promise<FaceAvatarRecord[]> {
  const res = await authGet(
    FACE_AVATAR_BASE,
    options?.signal ? { signal: options.signal } : undefined
  );
  const body = await parseJsonSafe(res);
  if (!res.ok) {
    throw buildApiError(res, body, 'Failed to load face avatars.');
  }
  if (
    !body ||
    !Array.isArray(body.avatars) ||
    !body.avatars.every(isAvatarRecord)
  ) {
    throw new FaceAvatarApiError(
      'Received an invalid face avatars response.',
      res.status
    );
  }
  return body.avatars;
}

export async function getFaceAvatar(
  avatarId: string,
  options?: { signal?: AbortSignal }
): Promise<FaceAvatarRecord> {
  const res = await authGet(
    `${FACE_AVATAR_BASE}/${encodeId(avatarId)}`,
    options?.signal ? { signal: options.signal } : undefined
  );
  const body = await parseJsonSafe(res);
  if (!res.ok) {
    throw buildApiError(res, body, 'Failed to load face avatar.');
  }
  if (!body || !isAvatarRecord(body.avatar)) {
    throw new FaceAvatarApiError(
      'Received an invalid face avatar response.',
      res.status
    );
  }
  return body.avatar;
}

export async function createFaceAvatar(
  input: CreateFaceAvatarInput
): Promise<FaceAvatarRecord> {
  const res = await authPost(FACE_AVATAR_BASE, input);
  const body = await parseJsonSafe(res);
  if (!res.ok) {
    throw buildApiError(res, body, 'Failed to create face avatar.');
  }
  if (!body || !isAvatarRecord(body.avatar)) {
    throw new FaceAvatarApiError(
      'Received an invalid face avatar response.',
      res.status
    );
  }
  return body.avatar;
}

export async function updateFaceAvatar(
  avatarId: string,
  input: UpdateFaceAvatarInput
): Promise<FaceAvatarRecord> {
  const res = await authPatch(
    `${FACE_AVATAR_BASE}/${encodeId(avatarId)}`,
    input
  );
  const body = await parseJsonSafe(res);
  if (!res.ok) {
    throw buildApiError(res, body, 'Failed to update face avatar.');
  }
  if (!body || !isAvatarRecord(body.avatar)) {
    throw new FaceAvatarApiError(
      'Received an invalid face avatar response.',
      res.status
    );
  }
  return body.avatar;
}

export async function deleteFaceAvatar(avatarId: string): Promise<void> {
  const res = await authDelete(`${FACE_AVATAR_BASE}/${encodeId(avatarId)}`);
  if (!res.ok) {
    const body = await parseJsonSafe(res);
    throw buildApiError(res, body, 'Failed to delete face avatar.');
  }
}

export async function attachAvatarPhoto(
  avatarId: string,
  input: AttachAvatarPhotoInput
): Promise<AttachAvatarPhotoResponse> {
  const res = await authPost(
    `${FACE_AVATAR_BASE}/${encodeId(avatarId)}/photos`,
    input
  );
  const body = await parseJsonSafe(res);
  if (!res.ok) {
    throw buildApiError(res, body, 'Failed to attach avatar photo.');
  }
  if (!body || !isPhotoRecord(body.photo)) {
    throw new FaceAvatarApiError(
      'Received an invalid avatar photo response.',
      res.status
    );
  }
  return {
    photo: body.photo,
    warnings: parseWarnings(body.warnings),
  };
}

export async function updateAvatarPhoto(
  avatarId: string,
  photoId: string,
  input: UpdateAvatarPhotoInput
): Promise<FaceAvatarPhotoRecord> {
  const res = await authPatch(
    `${FACE_AVATAR_BASE}/${encodeId(avatarId)}/photos/${encodeId(photoId)}`,
    input
  );
  const body = await parseJsonSafe(res);
  if (!res.ok) {
    throw buildApiError(res, body, 'Failed to update avatar photo.');
  }
  if (!body || !isPhotoRecord(body.photo)) {
    throw new FaceAvatarApiError(
      'Received an invalid avatar photo response.',
      res.status
    );
  }
  return body.photo;
}

export async function reorderAvatarPhotos(
  avatarId: string,
  photoIds: string[]
): Promise<FaceAvatarPhotoRecord[]> {
  const res = await authPatch(
    `${FACE_AVATAR_BASE}/${encodeId(avatarId)}/photos/reorder`,
    { photoIds }
  );
  const body = await parseJsonSafe(res);
  if (!res.ok) {
    throw buildApiError(res, body, 'Failed to reorder avatar photos.');
  }
  if (
    !body ||
    !Array.isArray(body.photos) ||
    !body.photos.every(isPhotoRecord)
  ) {
    throw new FaceAvatarApiError(
      'Received an invalid reordered avatar photos response.',
      res.status
    );
  }
  return body.photos;
}

export async function deleteAvatarPhoto(
  avatarId: string,
  photoId: string
): Promise<{ promotedPrimaryPhotoId: string | null }> {
  const res = await authDelete(
    `${FACE_AVATAR_BASE}/${encodeId(avatarId)}/photos/${encodeId(photoId)}`
  );
  const body = await parseJsonSafe(res);
  if (!res.ok) {
    throw buildApiError(res, body, 'Failed to delete avatar photo.');
  }
  return {
    promotedPrimaryPhotoId:
      typeof body?.promotedPrimaryPhotoId === 'string' &&
      body.promotedPrimaryPhotoId.trim().length > 0
        ? body.promotedPrimaryPhotoId
        : null,
  };
}

export async function previewYouTubeChannel(
  channelInput: string,
  options?: { signal?: AbortSignal }
): Promise<YouTubeChannelPreview> {
  const res = await authPost(
    `${FACE_AVATAR_BASE}/youtube-import/preview`,
    { channelInput },
    options?.signal ? { signal: options.signal } : undefined
  );
  const body = await parseJsonSafe(res);
  if (!res.ok) {
    throw buildApiError(
      res,
      body,
      'Failed to load thumbnails for this YouTube channel.'
    );
  }
  if (
    !body ||
    !isNonEmptyString(body.channelId) ||
    typeof body.channelTitle !== 'string' ||
    !isNonEmptyString(body.previewToken) ||
    !Array.isArray(body.videos) ||
    !body.videos.every(isYouTubeVideoPreview)
  ) {
    throw new FaceAvatarApiError(
      'Received an invalid YouTube channel preview response.',
      res.status
    );
  }
  return {
    channelId: body.channelId,
    channelTitle: body.channelTitle,
    channelThumbnailUrl:
      typeof body.channelThumbnailUrl === 'string'
        ? body.channelThumbnailUrl
        : null,
    previewToken: body.previewToken,
    videos: body.videos,
  };
}

export async function commitYouTubeVideo(
  avatarId: string,
  input: CommitYouTubeVideoInput
): Promise<AttachAvatarPhotoResponse> {
  const payload: CommitYouTubeVideoInput = input.crop
    ? {
        videoId: input.videoId,
        previewToken: input.previewToken,
        crop: input.crop,
      }
    : {
        videoId: input.videoId,
        previewToken: input.previewToken,
      };

  const res = await authPost(
    `${FACE_AVATAR_BASE}/${encodeId(avatarId)}/youtube-import/commit`,
    payload
  );
  const body = await parseJsonSafe(res);
  if (!res.ok) {
    throw buildApiError(res, body, 'Failed to import YouTube thumbnail.');
  }
  if (!body || !isPhotoRecord(body.photo)) {
    throw new FaceAvatarApiError(
      'Received an invalid YouTube import response.',
      res.status
    );
  }
  return {
    photo: body.photo,
    warnings: parseWarnings(body.warnings),
  };
}

function isExpressionPackJobRecord(
  value: unknown
): value is ExpressionPackJobRecord {
  return (
    isRecord(value) &&
    isNonEmptyString(value.id) &&
    isNonEmptyString(value.avatarId) &&
    isNonEmptyString(value.status) &&
    Array.isArray(value.slots)
  );
}

export async function bakeAvatarPhoto(
  avatarId: string,
  photoId: string,
  blob: Blob
): Promise<FaceAvatarPhotoRecord> {
  const contentType =
    blob.type === 'image/png' ||
    blob.type === 'image/webp' ||
    blob.type === 'image/jpeg'
      ? blob.type
      : 'image/jpeg';

  const res = await authFetch(
    `${FACE_AVATAR_BASE}/${encodeId(avatarId)}/photos/${encodeId(photoId)}/bake`,
    {
      method: 'POST',
      headers: {
        'Content-Type': contentType,
      },
      body: blob,
    }
  );
  const body = await parseJsonSafe(res);
  if (!res.ok) {
    throw buildApiError(res, body, 'Failed to save polished photo.');
  }
  if (!body || !isPhotoRecord(body.photo)) {
    throw new FaceAvatarApiError(
      'Received an invalid baked photo response.',
      res.status
    );
  }
  return body.photo;
}

export async function startExpressionPack(
  avatarId: string,
  tierOrOptions: ExpressionPackTier | StartExpressionPackOptions = 'pro',
  idempotencyKey?: string
): Promise<ExpressionPackJobRecord> {
  const options: StartExpressionPackOptions =
    typeof tierOrOptions === 'string'
      ? { tier: tierOrOptions }
      : tierOrOptions;
  const payload: Record<string, unknown> = {
    tier: options.tier ?? 'pro',
  };
  if (options.reactions && options.reactions.length > 0) {
    payload.reactions = options.reactions;
  }
  if (options.customPrompt !== undefined) {
    payload.customPrompt = options.customPrompt;
  }
  if (options.customLabel !== undefined) {
    payload.customLabel = options.customLabel;
  }
  const headers: Record<string, string> = {};
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }
  const res = await authPost(
    `${FACE_AVATAR_BASE}/${encodeId(avatarId)}/expression-pack`,
    payload,
    Object.keys(headers).length > 0 ? { headers } : undefined
  );
  const body = await parseJsonSafe(res);
  if (!res.ok) {
    throw buildApiError(res, body, 'Failed to start expression pack.');
  }
  if (!body || !isExpressionPackJobRecord(body.job)) {
    throw new FaceAvatarApiError(
      'Received an invalid expression pack response.',
      res.status
    );
  }
  return body.job;
}

export async function getExpressionPackJob(
  avatarId: string,
  jobId: string,
  options?: { signal?: AbortSignal }
): Promise<ExpressionPackJobRecord> {
  const res = await authGet(
    `${FACE_AVATAR_BASE}/${encodeId(avatarId)}/expression-pack/${encodeId(jobId)}`,
    {
      cache: 'no-store',
      ...(options?.signal ? { signal: options.signal } : {}),
    }
  );
  const body = await parseJsonSafe(res);
  if (!res.ok) {
    throw buildApiError(res, body, 'Failed to check expression pack status.');
  }
  if (!body || !isExpressionPackJobRecord(body.job)) {
    throw new FaceAvatarApiError(
      'Received an invalid expression pack status response.',
      res.status
    );
  }
  return body.job;
}

export async function regenerateExpressionSlot(
  avatarId: string,
  photoId: string,
  tier: ExpressionPackTier = 'pro',
  idempotencyKey?: string
): Promise<ExpressionPackJobRecord> {
  const headers: Record<string, string> = {};
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }
  const res = await authPost(
    `${FACE_AVATAR_BASE}/${encodeId(avatarId)}/expression-pack/${encodeId(photoId)}/regenerate`,
    { tier },
    Object.keys(headers).length > 0 ? { headers } : undefined
  );
  const body = await parseJsonSafe(res);
  if (!res.ok) {
    throw buildApiError(res, body, 'Failed to regenerate expression.');
  }
  if (!body || !isExpressionPackJobRecord(body.job)) {
    throw new FaceAvatarApiError(
      'Received an invalid regenerate expression response.',
      res.status
    );
  }
  return body.job;
}

export async function createPhotoVariant(
  avatarId: string,
  photoId: string,
  input: CreatePhotoVariantInput,
  idempotencyKey?: string
): Promise<ExpressionPackJobRecord> {
  const payload: Record<string, unknown> = {
    preset: input.preset,
    tier: input.tier ?? 'pro',
    targetPool: input.targetPool ?? 'gallery',
  };
  if (input.hairColor !== undefined) {
    payload.hairColor = input.hairColor;
  }
  if (input.customPrompt !== undefined) {
    payload.customPrompt = input.customPrompt;
  }
  if (input.customLabel !== undefined) {
    payload.customLabel = input.customLabel;
  }
  const headers: Record<string, string> = {};
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }
  const res = await authPost(
    `${FACE_AVATAR_BASE}/${encodeId(avatarId)}/photos/${encodeId(photoId)}/variants`,
    payload,
    Object.keys(headers).length > 0 ? { headers } : undefined
  );
  const body = await parseJsonSafe(res);
  if (!res.ok) {
    throw buildApiError(res, body, 'Failed to create photo variant.');
  }
  if (!body || !isExpressionPackJobRecord(body.job)) {
    throw new FaceAvatarApiError(
      'Received an invalid photo variant response.',
      res.status
    );
  }
  return body.job;
}

export async function fetchExpressionPackPricing(options?: {
  signal?: AbortSignal;
}): Promise<ExpressionPackTierPricing[]> {
  const res = await authGet(
    '/api/thumbnails/ai/models',
    options?.signal ? { signal: options.signal } : undefined
  );
  const body = await parseJsonSafe(res);
  if (!res.ok || !body || !isRecord(body.tiers)) {
    return [];
  }
  const gen = body.tiers.generate;
  if (!isRecord(gen) || !Array.isArray(gen.tiers)) {
    return [];
  }

  const results: ExpressionPackTierPricing[] = [];
  for (const rawTier of gen.tiers) {
    if (!isRecord(rawTier)) continue;
    const id = rawTier.id;
    if (id !== 'standard' && id !== 'pro') continue;
    const credits =
      typeof rawTier.credits === 'number' && Number.isFinite(rawTier.credits)
        ? rawTier.credits
        : 0;
    results.push({
      tier: id,
      label: typeof rawTier.label === 'string' ? rawTier.label : id,
      modelLabel:
        typeof rawTier.modelLabel === 'string' ? rawTier.modelLabel : id,
      creditsPerReaction: credits,
      totalCredits: credits * 6,
    });
  }
  return results;
}

const POST_GEN_PASS_TYPE_SET: ReadonlySet<string> = new Set<PostGenPassType>([
  'pore_restore',
  'relight',
  'glare_fix',
  'expression_swap',
]);

function isPostGenPolishJobRecord(
  value: unknown
): value is PostGenPolishJobRecord {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.passType === 'string' &&
    POST_GEN_PASS_TYPE_SET.has(value.passType) &&
    (value.tier === 'standard' || value.tier === 'pro') &&
    (value.status === 'queued' ||
      value.status === 'processing' ||
      value.status === 'completed' ||
      value.status === 'failed')
  );
}

export async function startPostGenPolish(
  input: StartPostGenPolishInput,
  idempotencyKey?: string,
  options?: { signal?: AbortSignal }
): Promise<PostGenPolishJobRecord> {
  const headers: Record<string, string> = {};
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }
  const fetchOpts: { headers?: Record<string, string>; signal?: AbortSignal } =
    {};
  if (Object.keys(headers).length > 0) {
    fetchOpts.headers = headers;
  }
  if (options?.signal) {
    fetchOpts.signal = options.signal;
  }
  const res = await authPost(
    `${FACE_AVATAR_BASE}/postgen-polish`,
    input,
    Object.keys(fetchOpts).length > 0 ? fetchOpts : undefined
  );
  const body = await parseJsonSafe(res);
  if (!res.ok) {
    throw buildApiError(res, body, 'Failed to start AI Studio Pass.');
  }
  if (!body || !isPostGenPolishJobRecord(body.job)) {
    throw new FaceAvatarApiError(
      'Received an invalid AI Studio Pass response.',
      res.status
    );
  }
  return body.job;
}

export async function getPostGenPolishJob(
  jobId: string,
  options?: { signal?: AbortSignal }
): Promise<PostGenPolishJobRecord> {
  const res = await authGet(
    `${FACE_AVATAR_BASE}/postgen-polish/${encodeId(jobId)}`,
    options?.signal ? { signal: options.signal } : undefined
  );
  const body = await parseJsonSafe(res);
  if (!res.ok) {
    throw buildApiError(res, body, 'Failed to check AI Studio Pass status.');
  }
  if (!body || !isPostGenPolishJobRecord(body.job)) {
    throw new FaceAvatarApiError(
      'Received an invalid AI Studio Pass status response.',
      res.status
    );
  }
  return body.job;
}
