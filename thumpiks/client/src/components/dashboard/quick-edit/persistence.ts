import {
  isSafeAssetUrl,
  type SavedAssetSelection,
  type SavedAssetSource,
} from '../../../features/user-assets';
import type { PersistedState } from './types';

const SESSION_KEY = 'quickedit_state';
const MAX_SAVED_FACES = 3;
const MAX_ASSET_ID_LENGTH = 128;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeSavedAssetSelection(
  entry: unknown,
  allowedSources: ReadonlyArray<SavedAssetSource>
): SavedAssetSelection | null {
  if (!isRecord(entry)) return null;

  const rawId = typeof entry.id === 'string' ? entry.id.trim() : '';
  if (rawId.length < 1 || rawId.length > MAX_ASSET_ID_LENGTH) return null;

  const source: SavedAssetSource | null =
    entry.source === 'user_asset' || entry.source === 'brand_photo'
      ? entry.source
      : null;
  if (!source || !allowedSources.includes(source)) return null;

  if (typeof entry.name !== 'string') return null;
  const name = entry.name.trim();
  if (!name) return null;

  if (!isSafeAssetUrl(entry.url)) return null;

  return {
    source,
    id: rawId,
    url: entry.url.trim(),
    name,
  };
}

function sanitizeSavedFaces(raw: unknown): SavedAssetSelection[] {
  if (!Array.isArray(raw)) return [];

  const result: SavedAssetSelection[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (result.length >= MAX_SAVED_FACES) break;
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

export function loadPersistedState(): Partial<PersistedState> {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return {};

    const state = parsed as Partial<PersistedState>;
    return {
      ...state,
      savedFaces: sanitizeSavedFaces(parsed.savedFaces),
      savedLogo: sanitizeSavedLogo(parsed.savedLogo),
    };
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
