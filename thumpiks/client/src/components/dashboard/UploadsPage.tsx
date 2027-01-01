import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Upload, Search, RefreshCw, Loader2, AlertCircle, AlertTriangle, Trash2, X, Image } from 'lucide-react';
import { DragDropProvider } from '@dnd-kit/react';
import { useDraggable, useDroppable } from '@dnd-kit/react';
import type { DndEvent } from '../../features/drag-drop/types';
import { getUserAssets, uploadAssetWithWarnings, deleteAsset, getStorageUsage, recategorizeAsset, UserAsset } from '../../services/quickEditService';
import { formatRelativeTime, formatFileSize } from '../../lib/formatters';
import ImagePreviewModal from '../ui/ImagePreviewModal';
import AssetContextMenu, { AssetType } from '../ui/AssetContextMenu';
import Tooltip from '../ui/Tooltip';

// ═══════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════

type AssetTypeFilter = 'all' | 'face' | 'background' | 'logo';
type UploadAssetType = 'face' | 'background' | 'logo' | 'other';

const FILTER_TABS: { value: AssetTypeFilter; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'face', label: 'Faces' },
  { value: 'background', label: 'Images' },
  { value: 'logo', label: 'Brand' },
];

const UPLOAD_TYPE_OPTIONS: { value: UploadAssetType; label: string }[] = [
  { value: 'face', label: 'Face' },
  { value: 'background', label: 'Image' },
  { value: 'logo', label: 'Brand Logo' },
  { value: 'other', label: 'Other' },
];

const ASSET_TYPE_BADGE: Record<string, { label: string; className: string }> = {
  face: { label: 'Face', className: 'bg-purple-500/20 text-purple-300 border-purple-500/30' },
  background: { label: 'Image', className: 'bg-blue-500/20 text-blue-300 border-blue-500/30' },
  logo: { label: 'Brand', className: 'bg-amber-500/20 text-amber-300 border-amber-500/30' },
  other: { label: 'Other', className: 'bg-slate-500/20 text-slate-300 border-slate-500/30' },
};

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
const ACCEPTED_IMAGE_MIMES_ATTR = 'image/jpeg,image/png,image/webp';
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const BLOCKED_IMAGE_EXTENSIONS_RE = /\.(heic|heif|avif|svg)$/i;
const UNSUPPORTED_IMAGE_MESSAGE = 'Please upload a JPG, PNG, or WebP image.';

function isAllowedUploadFileMeta(file: File): boolean {
  if (BLOCKED_IMAGE_EXTENSIONS_RE.test(file.name)) {
    return false;
  }
  const normalizedMime = file.type.trim().toLowerCase();
  return ALLOWED_IMAGE_MIMES.has(normalizedMime);
}

function detectAllowedImageMagicMime(
  bytes: Uint8Array
): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  // JPEG: FF D8 FF
  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WebP: RIFF????WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

async function readFileHeaderBytes(file: File): Promise<Uint8Array | null> {
  if (typeof file.slice === 'function') {
    const slice = file.slice(0, 64);
    if (typeof slice.arrayBuffer === 'function') {
      return new Uint8Array(await slice.arrayBuffer());
    }
  }
  if (typeof file.arrayBuffer === 'function') {
    return new Uint8Array(await file.arrayBuffer()).subarray(0, 64);
  }
  return null;
}

function decodeDataUrlHeaderBytes(
  dataUrl: string,
  maxBytes = 64
): Uint8Array | null {
  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex === -1) {
    return null;
  }
  const base64 = dataUrl.slice(commaIndex + 1).trim();
  if (!base64) {
    return null;
  }
  const charCount = Math.min(base64.length, Math.ceil(maxBytes / 3) * 4);
  const usableLen = charCount - (charCount % 4);
  if (usableLen === 0) {
    return null;
  }
  try {
    const binary = atob(base64.slice(0, usableLen));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function normalizeDataUrlMime(
  dataUrl: string,
  detectedMime: 'image/jpeg' | 'image/png' | 'image/webp'
): string {
  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex === -1) {
    return dataUrl;
  }
  return `data:${detectedMime};base64,${dataUrl.slice(commaIndex + 1)}`;
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to read file'));
      }
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.onabort = () => reject(new Error('File read aborted'));
    reader.readAsDataURL(file);
  });
}

function isAbortError(err: unknown): boolean {
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error && err.name === 'AbortError') return true;
  return false;
}

let uploadsCacheGeneration = 0;
let uploadsAssetsCache: UserAsset[] | null = null;
let uploadsAssetsPromise: Promise<UserAsset[]> | null = null;
let uploadsStorageCache: { usage: { totalBytes: number; count: number }; counts: Record<string, number> } | null = null;
let uploadsStoragePromise: Promise<{ usage: { totalBytes: number; count: number }; counts: Record<string, number> }> | null = null;

export function invalidateUploadsCache(): void {
  uploadsCacheGeneration += 1;
  uploadsAssetsCache = null;
  uploadsAssetsPromise = null;
  uploadsStorageCache = null;
  uploadsStoragePromise = null;
}

async function fetchDefaultUploadsAssetsWithCache(
  options?: { signal?: AbortSignal }
): Promise<UserAsset[]> {
  if (uploadsAssetsCache) {
    return uploadsAssetsCache;
  }

  if (!uploadsAssetsPromise) {
    const generation = uploadsCacheGeneration;
    const promise = (
      options?.signal
        ? getUserAssets(undefined, { signal: options.signal })
        : getUserAssets(undefined)
    )
      .then((data) => {
        if (generation === uploadsCacheGeneration) {
          uploadsAssetsCache = data;
        }
        return data;
      })
      .catch((err) => {
        if (generation === uploadsCacheGeneration) {
          uploadsAssetsPromise = null;
        }
        throw err;
      });
    uploadsAssetsPromise = promise;
    if (options?.signal) {
      options.signal.addEventListener(
        'abort',
        () => {
          if (generation === uploadsCacheGeneration && uploadsAssetsPromise === promise) {
            uploadsAssetsPromise = null;
          }
        },
        { once: true }
      );
    }
  }

  return uploadsAssetsPromise;
}

async function fetchUploadsStorageWithCache(
  options?: { signal?: AbortSignal }
): Promise<{ usage: { totalBytes: number; count: number }; counts: Record<string, number> }> {
  if (uploadsStorageCache) {
    return uploadsStorageCache;
  }

  if (!uploadsStoragePromise) {
    const generation = uploadsCacheGeneration;
    const promise = (
      options?.signal
        ? getStorageUsage({ signal: options.signal })
        : getStorageUsage()
    )
      .then((data) => {
        if (generation === uploadsCacheGeneration) {
          uploadsStorageCache = data;
        }
        return data;
      })
      .catch((err) => {
        if (generation === uploadsCacheGeneration) {
          uploadsStoragePromise = null;
        }
        throw err;
      });
    uploadsStoragePromise = promise;
    if (options?.signal) {
      options.signal.addEventListener(
        'abort',
        () => {
          if (generation === uploadsCacheGeneration && uploadsStoragePromise === promise) {
            uploadsStoragePromise = null;
          }
        },
        { once: true }
      );
    }
  }

  return uploadsStoragePromise;
}

export async function prefetchUploadsData(): Promise<void> {
  try {
    await Promise.all([
      fetchDefaultUploadsAssetsWithCache(),
      fetchUploadsStorageWithCache(),
    ]);
  } catch (err) {
    console.error('Error prefetching uploads data:', err);
  }
}

// ═══════════════════════════════════════════════════════════════════
// DRAG-DROP HELPERS
// ═══════════════════════════════════════════════════════════════════

/** Wrapper that makes an asset card draggable */
const DraggableAssetCard: React.FC<{
  id: string;
  children: React.ReactNode;
}> = ({ id, children }) => {
  const { ref, isDragSource } = useDraggable({ id, data: { type: 'asset', assetId: id } });
  return (
    <div ref={ref} style={{ opacity: isDragSource ? 0.4 : 1, transition: 'opacity 150ms' }}>
      {children}
    </div>
  );
};

/** Wrapper that makes a filter tab a drop target */
const DroppableFilterTab: React.FC<{
  tabValue: AssetTypeFilter;
  children: React.ReactNode;
}> = ({ tabValue, children }) => {
  const { ref, isDropTarget } = useDroppable({ id: `tab-${tabValue}`, data: { tabValue }, disabled: tabValue === 'all' });
  return (
    <div ref={ref} className={`relative transition-all ${isDropTarget ? 'ring-2 ring-blue-500 ring-offset-2 ring-offset-[#020817] rounded-lg scale-105' : ''}`}>
      {children}
    </div>
  );
};

// ═══════════════════════════════════════════════════════════════════
// COMPONENT
// ═══════════════════════════════════════════════════════════════════

const UploadsPage: React.FC = () => {
  // Asset data
  const [assets, setAssets] = useState<UserAsset[]>(uploadsAssetsCache ?? []);
  const [loading, setLoading] = useState(uploadsAssetsCache === null);
  const [error, setError] = useState<string | null>(null);

  // Filters & search
  const [typeFilter, setTypeFilter] = useState<AssetTypeFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Storage
  const [storageUsage, setStorageUsage] = useState<{ totalBytes: number; count: number } | null>(uploadsStorageCache?.usage ?? null);
  const [typeCounts, setTypeCounts] = useState<Record<string, number>>(uploadsStorageCache?.counts ?? {});

  // Upload
  const [isUploading, setIsUploading] = useState(false);
  const isUploadingRef = useRef(false);
  const [uploadType, setUploadType] = useState<UploadAssetType>('face');
  const [uploadWarnings, setUploadWarnings] = useState<string[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Delete
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  // Preview
  const [previewIndex, setPreviewIndex] = useState<number | null>(null);

  // Request sequence & abort guards (prevent stale responses overwriting newer state)
  const assetsFetchSeqRef = useRef(0);
  const usageFetchSeqRef = useRef(0);
  const assetsAbortRef = useRef<AbortController | null>(null);
  const usageAbortRef = useRef<AbortController | null>(null);

  const cancelInFlightAssetsFetch = useCallback(() => {
    assetsFetchSeqRef.current += 1;
    assetsAbortRef.current?.abort();
    assetsAbortRef.current = null;
  }, []);

  const cancelInFlightUsageFetch = useCallback(() => {
    usageFetchSeqRef.current += 1;
    usageAbortRef.current?.abort();
    usageAbortRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      cancelInFlightAssetsFetch();
      cancelInFlightUsageFetch();
    };
  }, [cancelInFlightAssetsFetch, cancelInFlightUsageFetch]);

  // ─────────────────────────────────────────────────────────────────
  // DATA FETCHING
  // ─────────────────────────────────────────────────────────────────

  const fetchAssets = useCallback(async () => {
    const seq = ++assetsFetchSeqRef.current;
    assetsAbortRef.current?.abort();
    const controller = new AbortController();
    assetsAbortRef.current = controller;

    try {
      const isDefaultFilter = typeFilter === 'all';
      if (isDefaultFilter && uploadsAssetsCache) {
        if (controller.signal.aborted || seq !== assetsFetchSeqRef.current) return;
        setAssets(uploadsAssetsCache);
        setError(null);
        setLoading(false);
        return;
      }

      setLoading(true);
      setError(null);
      const data = isDefaultFilter
        ? await fetchDefaultUploadsAssetsWithCache({ signal: controller.signal })
        : await getUserAssets(typeFilter, { signal: controller.signal });

      if (controller.signal.aborted || seq !== assetsFetchSeqRef.current) return;
      setAssets(data);
    } catch (err) {
      if (
        controller.signal.aborted ||
        seq !== assetsFetchSeqRef.current ||
        isAbortError(err)
      ) {
        return;
      }
      console.error('Error fetching assets:', err);
      setError(err instanceof Error ? err.message : 'Failed to load uploads');
    } finally {
      if (!controller.signal.aborted && seq === assetsFetchSeqRef.current) {
        setLoading(false);
      }
    }
  }, [typeFilter]);

  const fetchStorageUsage = useCallback(async () => {
    const seq = ++usageFetchSeqRef.current;
    usageAbortRef.current?.abort();
    const controller = new AbortController();
    usageAbortRef.current = controller;

    try {
      if (uploadsStorageCache) {
        if (controller.signal.aborted || seq !== usageFetchSeqRef.current) return;
        setStorageUsage(uploadsStorageCache.usage);
        setTypeCounts(uploadsStorageCache.counts);
        return;
      }

      const data = await fetchUploadsStorageWithCache({ signal: controller.signal });
      if (controller.signal.aborted || seq !== usageFetchSeqRef.current) return;
      setStorageUsage(data.usage);
      setTypeCounts(data.counts);
    } catch (err) {
      if (
        controller.signal.aborted ||
        seq !== usageFetchSeqRef.current ||
        isAbortError(err)
      ) {
        return;
      }
      console.error('Error fetching storage usage:', err);
    }
  }, []);

  useEffect(() => {
    fetchAssets();
  }, [fetchAssets]);

  useEffect(() => {
    fetchStorageUsage();
  }, [fetchStorageUsage]);

  // ─────────────────────────────────────────────────────────────────
  // UPLOAD HANDLERS
  // ─────────────────────────────────────────────────────────────────

  const handleFileUpload = useCallback(async (file: File) => {
    if (isUploadingRef.current) {
      return;
    }

    setUploadWarnings([]);

    if (file.size > MAX_FILE_SIZE) {
      setError(`File too large. Maximum size is ${formatFileSize(MAX_FILE_SIZE)}.`);
      return;
    }

    if (!isAllowedUploadFileMeta(file)) {
      setError(UNSUPPORTED_IMAGE_MESSAGE);
      return;
    }

    isUploadingRef.current = true;
    setIsUploading(true);
    setError(null);

    try {
      const headerBytes = await readFileHeaderBytes(file);
      let detectedMime: 'image/jpeg' | 'image/png' | 'image/webp' | null = null;
      if (headerBytes !== null) {
        detectedMime = detectAllowedImageMagicMime(headerBytes);
        if (!detectedMime) {
          setError(UNSUPPORTED_IMAGE_MESSAGE);
          return;
        }
      }

      const base64 = await readFileAsDataUrl(file);
      if (detectedMime === null) {
        const decodedBytes = decodeDataUrlHeaderBytes(base64);
        detectedMime = decodedBytes
          ? detectAllowedImageMagicMime(decodedBytes)
          : null;
        if (!detectedMime) {
          setError(UNSUPPORTED_IMAGE_MESSAGE);
          return;
        }
      }

      const normalizedImageData = normalizeDataUrlMime(base64, detectedMime);
      const { warnings } = await uploadAssetWithWarnings({
        type: uploadType,
        imageData: normalizedImageData,
        name: file.name,
      });
      cancelInFlightAssetsFetch();
      cancelInFlightUsageFetch();
      setUploadWarnings(warnings);
      invalidateUploadsCache();
      await Promise.all([fetchAssets(), fetchStorageUsage()]);
    } catch (err) {
      console.error('Upload failed:', err);
      setError(err instanceof Error ? err.message : 'Upload failed');
    } finally {
      isUploadingRef.current = false;
      setIsUploading(false);
    }
  }, [
    uploadType,
    fetchAssets,
    fetchStorageUsage,
    cancelInFlightAssetsFetch,
    cancelInFlightUsageFetch,
  ]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragActive(false);
    const file = e.dataTransfer.files[0];
    if (file) handleFileUpload(file);
  }, [handleFileUpload]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragActive(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setDragActive(false);
  }, []);

  const handleFileInputChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) handleFileUpload(file);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [handleFileUpload]);

  // ─────────────────────────────────────────────────────────────────
  // DELETE HANDLER
  // ─────────────────────────────────────────────────────────────────

  const handleDelete = useCallback(async (id: string) => {
    try {
      setIsDeleting(true);
      await deleteAsset(id);
      cancelInFlightAssetsFetch();
      invalidateUploadsCache();
      setAssets((prev) => prev.filter((a) => a.id !== id));
      setLoading(false);
      setDeleteConfirmId(null);
      await fetchStorageUsage();
    } catch (err) {
      console.error('Delete failed:', err);
      setError(err instanceof Error ? err.message : 'Failed to delete asset');
    } finally {
      setIsDeleting(false);
    }
  }, [fetchStorageUsage, cancelInFlightAssetsFetch]);

  // ─────────────────────────────────────────────────────────────────
  // SEARCH FILTER
  // ─────────────────────────────────────────────────────────────────

  const filteredAssets = searchQuery
    ? assets.filter((a) => {
        const q = searchQuery.toLowerCase();
        return (
          (a.name && a.name.toLowerCase().includes(q)) ||
          a.type.toLowerCase().includes(q)
        );
      })
    : assets;

  const handleRefresh = useCallback(() => {
    invalidateUploadsCache();
    fetchAssets();
    fetchStorageUsage();
  }, [fetchAssets, fetchStorageUsage]);

  const handleRecategorizeAsset = useCallback(async (assetId: string, newType: AssetType) => {
    try {
      await recategorizeAsset(assetId, newType);
      cancelInFlightAssetsFetch();
      invalidateUploadsCache();
      // Update local state
      setAssets((prev) =>
        prev.map((a) => (a.id === assetId ? { ...a, type: newType } : a))
      );
      setLoading(false);
      // Refresh storage counts
      fetchStorageUsage();
    } catch (err) {
      console.error('Recategorize failed:', err);
    }
  }, [fetchStorageUsage, cancelInFlightAssetsFetch]);

  // ─────────────────────────────────────────────────────────────────
  // RENDER
  // ─────────────────────────────────────────────────────────────────

  // Map filter tab value → asset type for drag-drop recategorization
  const tabToAssetType: Record<string, AssetType> = { face: 'face', background: 'background', logo: 'logo' };

  const handleDragEnd = useCallback((event: DndEvent) => {
    const source = event.operation?.source;
    const target = event.operation?.target;
    if (!source || !target) return;

    const assetId = (source.data as Record<string, unknown>)?.assetId as string | undefined;
    const tabValue = (target.data as Record<string, unknown>)?.tabValue as AssetTypeFilter | undefined;
    if (assetId && tabValue && tabValue !== 'all' && tabToAssetType[tabValue]) {
      handleRecategorizeAsset(assetId, tabToAssetType[tabValue]);
    }
  }, [handleRecategorizeAsset]);

  return (
    <DragDropProvider onDragEnd={handleDragEnd}>
    <div className="space-y-8 pb-12">
      {/* Hidden file input */}
      <input
        ref={fileInputRef}
        type="file"
        accept={ACCEPTED_IMAGE_MIMES_ATTR}
        onChange={handleFileInputChange}
        className="hidden"
      />

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-white tracking-tight">My Uploads</h1>
          <p className="text-slate-400 mt-2 text-sm max-w-2xl leading-relaxed">
            Manage your uploaded faces, images, and brand assets. Drag and drop files to upload.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 sm:flex-initial">
            <input
              type="text"
              placeholder="Search uploads..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="bg-[#0B1121] border border-slate-800 text-slate-300 text-sm rounded-lg block w-full sm:w-64 pl-10 p-2.5 placeholder-slate-500 focus:ring-blue-500 focus:border-blue-500 focus:outline-none"
            />
            <div className="absolute inset-y-0 left-0 flex items-center pl-3 pointer-events-none text-slate-500">
              <Search className="w-4 h-4" />
            </div>
          </div>
          <Tooltip content="Refresh uploads">
          <button
            onClick={handleRefresh}
            disabled={loading}
            aria-label="Refresh uploads"
            className="p-2.5 rounded-lg border border-slate-800 hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
          </Tooltip>
          <button
            onClick={() => fileInputRef.current?.click()}
            disabled={isUploading}
            className="inline-flex items-center justify-center gap-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white px-5 py-2.5 text-sm font-semibold transition-all shadow-lg shadow-blue-500/20 disabled:opacity-50"
          >
            <Upload className="w-[18px] h-[18px]" strokeWidth={2} />
            Upload New
          </button>
        </div>
      </div>

      {/* Storage Bar */}
      {storageUsage && (
        <div className="bg-slate-900/50 border border-slate-800 rounded-xl p-4">
          <div className="flex items-center justify-between mb-2">
            <span className="text-sm text-slate-300">
              {formatFileSize(storageUsage.totalBytes)} used
            </span>
            <span className="text-xs text-slate-500">
              {storageUsage.count} file{storageUsage.count !== 1 ? 's' : ''}
              {Object.keys(typeCounts).length > 0 && (
                <> &middot; {Object.entries(typeCounts).map(([type, count]) => {
                  const badge = ASSET_TYPE_BADGE[type];
                  return badge ? `${count} ${badge.label}` : null;
                }).filter(Boolean).join(' · ')}</>
              )}
            </span>
          </div>
          <div className="h-2 bg-slate-800 rounded-full overflow-hidden">
            <div
              className="h-full bg-gradient-to-r from-blue-600 to-blue-400 rounded-full transition-all duration-500"
              style={{ width: `${Math.min((storageUsage.totalBytes / (1024 * 1024 * 1024)) * 100, 100)}%` }}
            />
          </div>
        </div>
      )}

      {/* Upload Drop Zone */}
      <div
        onDrop={handleDrop}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        className={`relative border-2 border-dashed rounded-xl p-8 text-center transition-all ${
          dragActive
            ? 'border-blue-500 bg-blue-500/10'
            : 'border-slate-700 hover:border-slate-600 hover:bg-slate-900/30'
        } ${isUploading ? 'opacity-60' : ''}`}
      >
        <button
          type="button"
          onClick={() => !isUploading && fileInputRef.current?.click()}
          disabled={isUploading}
          className="w-full flex flex-col items-center gap-3 cursor-pointer disabled:cursor-not-allowed focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded-lg"
        >
          {isUploading ? (
            <>
              <Loader2 className="w-10 h-10 text-blue-500 animate-spin" />
              <p className="text-sm text-slate-300">Uploading...</p>
            </>
          ) : (
            <>
              <Upload className="w-10 h-10 text-slate-500" />
              <div>
                <p className="text-sm text-slate-300">
                  {dragActive ? 'Drop file to upload' : 'Drag and drop files here, or click to browse'}
                </p>
                <p className="text-xs text-slate-500 mt-1">JPG, PNG, or WebP up to 10MB</p>
              </div>
            </>
          )}
        </button>

        {/* Upload type selector */}
        <div role="group" aria-label="Upload category" className="flex items-center justify-center gap-2 mt-4">
          <span className="text-xs text-slate-500">Upload as:</span>
          {UPLOAD_TYPE_OPTIONS.map((opt) => (
            <button
              key={opt.value}
              type="button"
              aria-pressed={uploadType === opt.value}
              onClick={() => setUploadType(opt.value)}
              className={`text-xs px-3 py-1 rounded-full font-medium transition-colors ${
                uploadType === opt.value
                  ? 'bg-blue-600 text-white'
                  : 'bg-slate-800 text-slate-400 hover:text-slate-300 hover:bg-slate-700'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Filter Tabs */}
      <div className="flex items-center gap-8 border-b border-slate-800 pb-1">
        {FILTER_TABS.map((tab) => {
          const count = tab.value === 'all'
            ? Object.values(typeCounts).reduce((sum, c) => sum + c, 0)
            : (typeCounts[tab.value] || 0);
          return (
            <DroppableFilterTab key={tab.value} tabValue={tab.value}>
            <button
              onClick={() => setTypeFilter(tab.value)}
              className={`relative pb-4 text-sm font-semibold whitespace-nowrap transition-colors ${
                typeFilter === tab.value ? 'text-slate-50' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {tab.label} ({count})
              {typeFilter === tab.value && (
                <span className="absolute bottom-0 left-0 w-full h-0.5 bg-blue-500 shadow-[0_0_12px_rgba(59,130,246,0.6)]" />
              )}
            </button>
            </DroppableFilterTab>
          );
        })}
      </div>

      {/* Non-blocking Upload Warnings */}
      {uploadWarnings.length > 0 && (
        <div
          role="status"
          aria-live="polite"
          className="flex items-start gap-3 p-4 bg-amber-500/10 border border-amber-500/40 rounded-xl"
        >
          <AlertTriangle className="w-5 h-5 text-amber-400 flex-shrink-0 mt-0.5" />
          <div className="flex-1 space-y-1">
            <p className="text-sm font-medium text-amber-200">
              Uploaded with recommendations
            </p>
            <ul className="list-disc list-inside space-y-0.5 text-sm text-amber-300/90">
              {uploadWarnings.map((warning, index) => (
                <li key={`${index}-${warning}`}>{warning}</li>
              ))}
            </ul>
          </div>
          <button
            type="button"
            onClick={() => setUploadWarnings([])}
            aria-label="Dismiss upload warnings"
            className="text-amber-400 hover:text-amber-200 transition-colors"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Error State */}
      {error && (
        <div className="flex items-start gap-3 p-4 bg-red-500/10 border border-red-500/50 rounded-xl">
          <AlertCircle className="w-5 h-5 text-red-400 flex-shrink-0 mt-0.5" />
          <div className="flex-1">
            <p className="text-sm text-red-400 font-medium">{error}</p>
            <button
              onClick={() => { setError(null); handleRefresh(); }}
              className="text-xs text-red-300 hover:text-red-200 underline mt-1"
            >
              Try again
            </button>
          </div>
          <button onClick={() => setError(null)} className="text-red-400 hover:text-red-300">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Loading State */}
      {loading && (
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-5">
          {Array.from({ length: 10 }).map((_, i) => (
            <div key={i} className="animate-pulse">
              <div className="aspect-square bg-slate-800 rounded-xl mb-3" />
              <div className="h-3 bg-slate-800 rounded w-3/4 mb-2" />
              <div className="h-2 bg-slate-800 rounded w-1/2" />
            </div>
          ))}
        </div>
      )}

      {/* Empty State */}
      {!loading && !error && filteredAssets.length === 0 && (
        <div className="flex flex-col items-center justify-center py-16 text-center">
          <div className="w-16 h-16 rounded-full bg-slate-800/50 flex items-center justify-center mb-4">
            <Image className="w-8 h-8 text-slate-600" />
          </div>
          <h3 className="text-lg font-semibold text-slate-300 mb-2">
            {searchQuery ? 'No matching uploads' : 'No uploads yet'}
          </h3>
          <p className="text-sm text-slate-500 max-w-md">
            {searchQuery
              ? `No uploads match "${searchQuery}". Try a different search.`
              : 'Upload faces, images, and brand logos to use across your thumbnail projects.'}
          </p>
          {!searchQuery && (
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={isUploading}
              className="mt-6 inline-flex items-center gap-2 rounded-lg bg-blue-600 hover:bg-blue-500 text-white px-5 py-2.5 text-sm font-semibold transition-all shadow-lg shadow-blue-500/20 disabled:opacity-50"
            >
              <Upload className="w-4 h-4" />
              Upload Your First File
            </button>
          )}
        </div>
      )}

      {/* Asset Grid */}
      {!loading && filteredAssets.length > 0 && (
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-5">
          {filteredAssets.map((asset) => {
            const badge = ASSET_TYPE_BADGE[asset.type] || ASSET_TYPE_BADGE.other;
            return (
              <DraggableAssetCard key={asset.id} id={asset.id}>
              <AssetContextMenu
                variant="asset"
                currentType={asset.type as AssetType}
                onRecategorize={(newType) => handleRecategorizeAsset(asset.id, newType)}
              >
              <div className="group relative">
                {/* Type Badge */}
                <div className="absolute top-2 right-2 z-10">
                  <span className={`text-[10px] font-medium px-2 py-0.5 rounded border ${badge.className}`}>
                    {badge.label}
                  </span>
                </div>

                {/* Image */}
                <div
                  role="button"
                  tabIndex={0}
                  onClick={() => setPreviewIndex(filteredAssets.indexOf(asset))}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setPreviewIndex(filteredAssets.indexOf(asset));
                    }
                  }}
                  className="aspect-square bg-slate-900 rounded-xl border border-slate-800/80 overflow-hidden relative mb-3 shadow-lg transition-all duration-300 group-hover:border-slate-600 group-hover:shadow-xl cursor-pointer"
                >
                  <img
                    src={asset.url}
                    alt={asset.name || asset.type}
                    className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500"
                  />

                  {/* Hover Overlay */}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/20 to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-300">
                    <div className="absolute bottom-3 left-3 right-3 flex items-center justify-between">
                      <span className="text-xs text-slate-300 truncate">
                        {asset.sizeBytes ? formatFileSize(asset.sizeBytes) : ''}
                      </span>
                      <Tooltip content="Delete" side="top">
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          setDeleteConfirmId(asset.id);
                        }}
                        className="p-1.5 rounded-lg bg-red-500/20 hover:bg-red-500/40 text-red-300 hover:text-red-200 transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                      </Tooltip>
                    </div>
                  </div>
                </div>

                {/* Info */}
                <div>
                  <h3 className="text-sm font-semibold text-slate-200 mb-1 group-hover:text-blue-400 transition-colors truncate">
                    {asset.name || `${badge.label} upload`}
                  </h3>
                  <p className="text-xs text-slate-500">
                    {formatRelativeTime(asset.createdAt)}
                  </p>
                </div>
              </div>
              </AssetContextMenu>
              </DraggableAssetCard>
            );
          })}
        </div>
      )}

      {/* Delete Confirmation Modal */}
      {deleteConfirmId && (
        <div className="fixed inset-0 bg-black/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-700 rounded-2xl p-6 max-w-sm w-full shadow-2xl">
            <h3 className="text-lg font-semibold text-white mb-2">Delete Upload</h3>
            <p className="text-sm text-slate-400 mb-6">
              Are you sure you want to delete this upload? This action cannot be undone.
            </p>
            <div className="flex justify-end gap-3">
              <button
                onClick={() => setDeleteConfirmId(null)}
                disabled={isDeleting}
                className="px-4 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-sm font-medium transition-colors"
              >
                Cancel
              </button>
              <button
                onClick={() => handleDelete(deleteConfirmId)}
                disabled={isDeleting}
                className="px-4 py-2 rounded-lg bg-red-600 hover:bg-red-500 text-white text-sm font-medium transition-colors flex items-center gap-2 disabled:opacity-50"
              >
                {isDeleting && <Loader2 className="w-4 h-4 animate-spin" />}
                Delete
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Image Preview Modal */}
      {previewIndex !== null && filteredAssets[previewIndex] && (
        <ImagePreviewModal
          isOpen
          onClose={() => setPreviewIndex(null)}
          imageUrl={filteredAssets[previewIndex].url}
          title={filteredAssets[previewIndex].name || `${(ASSET_TYPE_BADGE[filteredAssets[previewIndex].type] || ASSET_TYPE_BADGE.other).label} upload`}
          metadata={{
            type: (ASSET_TYPE_BADGE[filteredAssets[previewIndex].type] || ASSET_TYPE_BADGE.other).label,
            size: filteredAssets[previewIndex].sizeBytes ?? undefined,
            width: filteredAssets[previewIndex].width ?? undefined,
            height: filteredAssets[previewIndex].height ?? undefined,
            date: filteredAssets[previewIndex].createdAt,
          }}
          actions={{
            onDownload: () => {
              const a = filteredAssets[previewIndex!];
              const link = document.createElement('a');
              link.href = a.url;
              link.download = a.name || 'download';
              link.click();
            },
            onDelete: () => {
              setDeleteConfirmId(filteredAssets[previewIndex!].id);
              setPreviewIndex(null);
            },
          }}
          items={filteredAssets.map((a) => ({ imageUrl: a.url, title: a.name || undefined }))}
          currentIndex={previewIndex}
          onNavigate={(i) => setPreviewIndex(i)}
        />
      )}
    </div>
    </DragDropProvider>
  );
};

export default UploadsPage;
