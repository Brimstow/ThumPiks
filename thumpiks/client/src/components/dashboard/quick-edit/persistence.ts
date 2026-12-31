import {
  isSafeAssetUrl,
  type SavedAssetSelection,
  type SavedAssetSource,
} from '../../../features/user-assets';
import {
  EXPRESSION_TAGS,
  type AvatarSelectionSummary,
  type ExpressionTag,
} from '../../../features/face-avatar';
import type { PersistedState, ViewState } from './types';

const SESSION_KEY = 'quickedit_state';
const MAX_SAVED_FACES = 3;
const MAX_ASSET_ID_LENGTH = 128;
const MAX_SAVED_ASSET_NAME_LENGTH = 128;
const MAX_AVATAR_NAME_LENGTH = 60;
const MAX_AVATAR_PHOTO_COUNT = 100;
const VALID_EXPRESSION_SET: ReadonlySet<string> = new Set(EXPRESSION_TAGS);
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);
const VALID_VIEW_STATES: ReadonlySet<string> = new Set<ViewState>([
  'start',
  'url-input',
  'frame-picker',
  'ai-generate',
  'upload',
  'result',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getOwn(obj: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : undefined;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function sanitizeSafeString(raw: unknown, maxLength: number): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length < 1 || trimmed.length > maxLength) return null;
  if (hasControlChars(trimmed)) return null;
  if (FORBIDDEN_KEYS.has(trimmed)) return null;
  return trimmed;
}

function sanitizeSavedAssetSelection(
  entry: unknown,
  allowedSources: ReadonlyArray<SavedAssetSource>
): SavedAssetSelection | null {
  if (!isRecord(entry)) return null;

  const rawId = sanitizeSafeString(getOwn(entry, 'id'), MAX_ASSET_ID_LENGTH);
  if (!rawId) return null;

  const rawSource = getOwn(entry, 'source');
  const source: SavedAssetSource | null =
    rawSource === 'user_asset' || rawSource === 'brand_photo'
      ? rawSource
      : null;
  if (!source || !allowedSources.includes(source)) return null;

  const name = sanitizeSafeString(
    getOwn(entry, 'name'),
    MAX_SAVED_ASSET_NAME_LENGTH
  );
  if (!name) return null;

  const rawUrl = getOwn(entry, 'url');
  if (!isSafeAssetUrl(rawUrl)) return null;

  return {
    source,
    id: rawId,
    url: rawUrl.trim(),
    name,
  };
}

function sanitizeSavedFaces(
  raw: unknown,
  maxFaces = MAX_SAVED_FACES
): SavedAssetSelection[] {
  if (!Array.isArray(raw)) return [];

  const result: SavedAssetSelection[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (result.length >= maxFaces) break;
    const sanitized = sanitizeSavedAssetSelection(item, ['user_asset', 'brand_photo']);
    if (!sanitized) continue;
    const key = `${sanitized.source}:${sanitized.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(sanitized);
  }
  return result;
}

function sanitizeSavedLogo(raw: unknown): SavedAssetSelection | null {
  return sanitizeSavedAssetSelection(raw, ['user_asset']);
}

function sanitizeSelectedAvatar(raw: unknown): AvatarSelectionSummary | null {
  if (!isRecord(raw)) return null;

  const id = sanitizeSafeString(getOwn(raw, 'id'), MAX_ASSET_ID_LENGTH);
  if (!id) return null;

  const name = sanitizeSafeString(getOwn(raw, 'name'), MAX_AVATAR_NAME_LENGTH);
  if (!name) return null;

  const rawPhotoCount = getOwn(raw, 'photoCount');
  if (
    typeof rawPhotoCount !== 'number' ||
    !Number.isInteger(rawPhotoCount) ||
    rawPhotoCount < 1 ||
    rawPhotoCount > MAX_AVATAR_PHOTO_COUNT
  ) {
    return null;
  }

  const rawPreviewUrl = getOwn(raw, 'previewUrl');
  const previewUrl =
    typeof rawPreviewUrl === 'string' && isSafeAssetUrl(rawPreviewUrl)
      ? rawPreviewUrl.trim()
      : null;

  const rawExpression = getOwn(raw, 'expression');
  const expression: ExpressionTag | undefined =
    typeof rawExpression === 'string' && VALID_EXPRESSION_SET.has(rawExpression)
      ? (rawExpression as ExpressionTag)
      : undefined;

  return {
    id,
    name,
    previewUrl,
    photoCount: rawPhotoCount,
    ...(expression ? { expression } : {}),
  };
}

export function loadPersistedState(): Partial<PersistedState> {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};

    const selectedAvatar = sanitizeSelectedAvatar(
      getOwn(parsed, 'selectedAvatar')
    );
    const maxFaces = selectedAvatar ? MAX_SAVED_FACES - 1 : MAX_SAVED_FACES;

    const result: Partial<PersistedState> = {
      savedFaces: sanitizeSavedFaces(getOwn(parsed, 'savedFaces'), maxFaces),
      savedLogo: sanitizeSavedLogo(getOwn(parsed, 'savedLogo')),
      selectedAvatar,
    };

    const view = getOwn(parsed, 'view');
    if (typeof view === 'string' && VALID_VIEW_STATES.has(view)) {
      result.view = view as ViewState;
    }

    const urlInput = getOwn(parsed, 'urlInput');
    if (typeof urlInput === 'string') {
      result.urlInput = urlInput;
    }

    const videoTitle = getOwn(parsed, 'videoTitle');
    if (typeof videoTitle === 'string') {
      result.videoTitle = videoTitle;
    }

    const selectedFrameIdx = getOwn(parsed, 'selectedFrameIdx');
    if (
      selectedFrameIdx === null ||
      (typeof selectedFrameIdx === 'number' &&
        Number.isInteger(selectedFrameIdx) &&
        selectedFrameIdx >= 0)
    ) {
      result.selectedFrameIdx = selectedFrameIdx;
    }

    const resultImageUrl = getOwn(parsed, 'resultImageUrl');
    if (resultImageUrl === null || typeof resultImageUrl === 'string') {
      result.resultImageUrl = resultImageUrl;
    }

    const originalImageUrl = getOwn(parsed, 'originalImageUrl');
    if (originalImageUrl === null || typeof originalImageUrl === 'string') {
      result.originalImageUrl = originalImageUrl;
    }

    const videoFrames = getOwn(parsed, 'videoFrames');
    if (Array.isArray(videoFrames)) {
      result.videoFrames = videoFrames as PersistedState['videoFrames'];
    }

    const aiPrompt = getOwn(parsed, 'aiPrompt');
    if (typeof aiPrompt === 'string') {
      result.aiPrompt = aiPrompt;
    }

    const selectedStyle = getOwn(parsed, 'selectedStyle');
    if (selectedStyle === null || typeof selectedStyle === 'string') {
      result.selectedStyle = selectedStyle;
    }

    return result;
  } catch {
    return {};
  }
}

export function savePersistedState(state: PersistedState): void {
  try {
    // Skip saving if frames contain large base64 data (>2MB total)
    const framesSize = JSON.stringify(state.videoFrames).length;
    const toSave: PersistedState =
      framesSize > 2_000_000 ? { ...state, videoFrames: [] } : state;
    sessionStorage.setItem(SESSION_KEY, JSON.stringify(toSave));
  } catch {
    // sessionStorage full — silently fail
  }
}
