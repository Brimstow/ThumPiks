export type SavedAssetSource = 'user_asset' | 'brand_photo';

export interface SavedAssetSelection {
  source: SavedAssetSource;
  id: string;
  url: string;
  name: string;
}

export type SavedAssetPickerRole = 'face' | 'logo' | 'screenshot';

interface RawBrandKitPhoto {
  id: string;
  name: string;
  url: string;
  category?: string;
}

const SINGLE_SLASH_RELATIVE_PATH_RE = /^\/(?![/\\])/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * Pure URL scheme allowlist for rendered asset URLs.
 * Allows ONLY https://, http://, or single-slash relative paths (/foo/bar).
 * Rejects javascript:, vbscript:, data:, file:, protocol-relative //evil.com, etc.
 */
export function isSafeAssetUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return false;
  if (SINGLE_SLASH_RELATIVE_PATH_RE.test(trimmed)) return true;

  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function getUserAssetQueryType(
  role: SavedAssetPickerRole
): 'face' | 'logo' | 'background' {
  if (role === 'face') return 'face';
  if (role === 'logo') return 'logo';
  return 'background';
}

export function getRoleTitle(role: SavedAssetPickerRole): string {
  if (role === 'face') return 'Choose Saved Faces';
  if (role === 'logo') return 'Choose Saved Logo';
  return 'Choose Saved Screenshot';
}

export function getFallbackItemName(role: SavedAssetPickerRole, index: number): string {
  if (role === 'face') return `Saved Face ${index + 1}`;
  if (role === 'logo') return `Saved Logo ${index + 1}`;
  return `Saved Screenshot ${index + 1}`;
}

export function mapUserAssetsToSelections(
  assets: unknown,
  role: SavedAssetPickerRole
): SavedAssetSelection[] {
  if (!Array.isArray(assets)) return [];

  const selections: SavedAssetSelection[] = [];
  for (let index = 0; index < assets.length; index++) {
    const entry: unknown = assets[index];
    if (!isRecord(entry)) continue;
    if (typeof entry.id !== 'string' || !entry.id.trim()) continue;
    const rawUrl = typeof entry.url === 'string' ? entry.url.trim() : '';
    if (!isSafeAssetUrl(rawUrl)) continue;

    const rawName = typeof entry.name === 'string' ? entry.name.trim() : '';
    selections.push({
      source: 'user_asset',
      id: entry.id,
      url: rawUrl,
      name: rawName || getFallbackItemName(role, index),
    });
  }
  return selections;
}

function parseRawBrandPhoto(entry: unknown): RawBrandKitPhoto | null {
  if (!isRecord(entry)) return null;
  if (typeof entry.id !== 'string' || !entry.id.trim()) return null;

  const rawUrl = typeof entry.url === 'string' ? entry.url.trim() : '';
  const rawThumb =
    typeof entry.thumbnailUrl === 'string' ? entry.thumbnailUrl.trim() : '';
  const safeUrl = isSafeAssetUrl(rawUrl)
    ? rawUrl
    : isSafeAssetUrl(rawThumb)
      ? rawThumb
      : '';
  if (!safeUrl) return null;

  const name =
    typeof entry.name === 'string' && entry.name.trim()
      ? entry.name.trim()
      : 'Brand photo';
  const category = typeof entry.category === 'string' ? entry.category : undefined;

  return {
    id: entry.id,
    name,
    url: safeUrl,
    category,
  };
}

export function parseBrandKitFaceSelections(payload: unknown): SavedAssetSelection[] {
  if (!isRecord(payload) || !Array.isArray(payload.photos)) return [];

  const allPhotos = payload.photos
    .map(parseRawBrandPhoto)
    .filter((photo): photo is RawBrandKitPhoto => photo !== null);

  const headshots = allPhotos.filter(
    photo => photo.category?.toLowerCase() === 'headshot'
  );
  const chosen = headshots.length > 0 ? headshots : allPhotos;

  return chosen.map(photo => ({
    source: 'brand_photo' as const,
    id: photo.id,
    url: photo.url,
    name: photo.name,
  }));
}

export function isItemSelected(
  selected: SavedAssetSelection[],
  item: Pick<SavedAssetSelection, 'source' | 'id'>
): boolean {
  return selected.some(entry => entry.source === item.source && entry.id === item.id);
}

export function computeNextSelection(
  selected: SavedAssetSelection[],
  item: SavedAssetSelection,
  maxSelect: number
): { next: SavedAssetSelection[]; limitReached: boolean } {
  if (isItemSelected(selected, item)) {
    return {
      next: selected.filter(
        entry => !(entry.source === item.source && entry.id === item.id)
      ),
      limitReached: false,
    };
  }

  if (maxSelect <= 0) {
    return { next: selected, limitReached: true };
  }

  if (maxSelect === 1) {
    return { next: [item], limitReached: false };
  }

  if (selected.length >= maxSelect) {
    return { next: selected, limitReached: true };
  }

  return { next: [...selected, item], limitReached: false };
}

export function isAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error && err.name === 'AbortError') return true;
  return false;
}

export function formatAssetLoadError(err: unknown, fallbackMessage: string): string {
  if (err instanceof SyntaxError) return fallbackMessage;
  if (err instanceof Error) {
    if (err.name === 'SyntaxError') return fallbackMessage;
    const trimmed = err.message.trim();
    if (trimmed) return trimmed;
  }
  return fallbackMessage;
}
