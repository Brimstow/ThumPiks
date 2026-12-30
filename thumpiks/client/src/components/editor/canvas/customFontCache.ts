/**
 * Wave 3C-3: Dynamic FontFace Loader & Cache for Ultra Pro Custom Fonts.
 *
 * Fetches sanitized .ttf/.otf binaries strictly through the authenticated
 * IDOR-scoped same-origin proxy (`/api/brand-kit/custom-fonts/:id/file`),
 * registers them with `new FontFace(alias, arrayBuffer)` under the
 * server-issued `tp_u_<16hex>` family alias, and cleans them up on delete
 * or Studio unmount.
 */

import { authGet } from '../../../utils/api';
import type { Layer, TextLayer } from '../types/editor.types';

export interface CustomFontItem {
  id: string;
  name: string;
  alias: string;
  format: 'ttf' | 'otf';
  createdAt?: string;
}

export const CUSTOM_FONT_ALIAS_RE = /^tp_u_[a-f0-9]{16}$/;
const FAILURE_BACKOFF_MS = 30_000;

let cacheGeneration = 0;
const idGenerationById = new Map<string, number>();
const loadedFacesById = new Map<string, FontFace>();
const knownFontsByAlias = new Map<string, Pick<CustomFontItem, 'id' | 'alias'>>();
const inFlightById = new Map<string, Promise<boolean>>();
const failedUntilById = new Map<string, number>();

export function setKnownCustomFonts(
  fonts: Array<Pick<CustomFontItem, 'id' | 'alias'>>
): void {
  knownFontsByAlias.clear();
  for (const font of fonts) {
    if (font.id && isCustomFontAlias(font.alias)) {
      knownFontsByAlias.set(font.alias, { id: font.id, alias: font.alias });
    }
  }
}

export async function preloadCustomFontsForLayers(
  layers: Layer[]
): Promise<{ failedAliases: string[] }> {
  const aliases = new Set<string>();
  for (const layer of layers) {
    if (layer.type !== 'text' || !layer.visible) continue;
    const tl = layer as TextLayer;
    if (isCustomFontAlias(tl.fontFamily)) {
      aliases.add(tl.fontFamily);
    }
  }
  if (aliases.size === 0) {
    return { failedAliases: [] };
  }
  const failedAliases: string[] = [];
  await Promise.all(
    Array.from(aliases).map(async (alias) => {
      const known = knownFontsByAlias.get(alias);
      if (!known) {
        failedAliases.push(alias);
        return;
      }
      const ok = await ensureCustomFontLoaded(known);
      if (!ok) {
        failedAliases.push(alias);
      }
    })
  );
  return { failedAliases };
}

export function isCustomFontAlias(family: string | undefined | null): boolean {
  return typeof family === 'string' && CUSTOM_FONT_ALIAS_RE.test(family);
}

export function isCustomFontLoaded(id: string): boolean {
  return loadedFacesById.has(id);
}

export async function ensureCustomFontLoaded(
  font: Pick<CustomFontItem, 'id' | 'alias'>
): Promise<boolean> {
  if (
    typeof document === 'undefined' ||
    !('fonts' in document) ||
    typeof FontFace === 'undefined'
  ) {
    return false;
  }
  if (!font.id || !isCustomFontAlias(font.alias)) {
    return false;
  }
  if (loadedFacesById.has(font.id)) {
    return true;
  }

  const failedUntil = failedUntilById.get(font.id);
  if (failedUntil && failedUntil > Date.now()) {
    return false;
  }

  const existing = inFlightById.get(font.id);
  if (existing) {
    return existing;
  }

  const startGeneration = cacheGeneration;
  const startIdGen = idGenerationById.get(font.id) ?? 0;
  const isStale = () =>
    cacheGeneration !== startGeneration ||
    (idGenerationById.get(font.id) ?? 0) !== startIdGen;
  let loadPromise!: Promise<boolean>;
  loadPromise = (async () => {
    try {
      const res = await authGet(
        `/api/brand-kit/custom-fonts/${encodeURIComponent(font.id)}/file`
      );
      if (!res.ok) {
        if (!isStale()) {
          failedUntilById.set(font.id, Date.now() + FAILURE_BACKOFF_MS);
        }
        return false;
      }
      const arrayBuffer = await res.arrayBuffer();
      if (isStale()) {
        return false;
      }

      const face = new FontFace(font.alias, arrayBuffer);
      const loadedFace = await face.load();

      if (isStale()) {
        return false;
      }

      document.fonts.add(loadedFace);
      loadedFacesById.set(font.id, loadedFace);
      failedUntilById.delete(font.id);
      return true;
    } catch {
      if (!isStale()) {
        failedUntilById.set(font.id, Date.now() + FAILURE_BACKOFF_MS);
      }
      return false;
    } finally {
      if (inFlightById.get(font.id) === loadPromise) {
        inFlightById.delete(font.id);
      }
    }
  })();

  inFlightById.set(font.id, loadPromise);
  return loadPromise;
}

export function unregisterCustomFont(id: string): void {
  idGenerationById.set(id, (idGenerationById.get(id) ?? 0) + 1);
  const face = loadedFacesById.get(id);
  if (face && typeof document !== 'undefined' && 'fonts' in document) {
    try {
      document.fonts.delete(face);
    } catch {
      // Ignore FontFaceSet removal errors
    }
  }
  loadedFacesById.delete(id);
  inFlightById.delete(id);
  failedUntilById.delete(id);
}

export function clearAllCustomFontsFromCache(): void {
  cacheGeneration += 1;
  idGenerationById.clear();
  if (typeof document !== 'undefined' && 'fonts' in document) {
    for (const face of loadedFacesById.values()) {
      try {
        document.fonts.delete(face);
      } catch {
        // Ignore FontFaceSet removal errors
      }
    }
  }
  loadedFacesById.clear();
  knownFontsByAlias.clear();
  inFlightById.clear();
  failedUntilById.clear();
}
