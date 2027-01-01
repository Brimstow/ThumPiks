import { authGet, authPost, authDelete, authPatch } from '../utils/api';

// ============================================
// USER ASSETS
// ============================================

export interface UserAsset {
  id: string;
  userId: string;
  type: 'face' | 'background' | 'logo' | 'other';
  url: string;
  publicId: string;
  name: string | null;
  sizeBytes: number;
  mimeType: string | null;
  width: number | null;
  height: number | null;
  createdAt: string;
}

export async function getUserAssets(
  type?: string,
  options?: { signal?: AbortSignal }
): Promise<UserAsset[]> {
  const query = type ? `?type=${encodeURIComponent(type)}` : '';
  const res = options?.signal
    ? await authGet(`/api/user-assets${query}`, { signal: options.signal })
    : await authGet(`/api/user-assets${query}`);
  if (!res.ok) throw new Error('Failed to fetch assets');
  const data: unknown = await res.json().catch(() => {
    throw new Error('Failed to load saved assets. Please try again.');
  });
  if (
    typeof data !== 'object' ||
    data === null ||
    !('assets' in data) ||
    !Array.isArray((data as { assets?: unknown }).assets)
  ) {
    throw new Error('Failed to load saved assets. Please try again.');
  }
  return (data as { assets: UserAsset[] }).assets;
}

export interface UploadAssetPayload {
  type: 'face' | 'background' | 'logo' | 'other';
  imageData?: string;
  imageUrl?: string;
  name?: string;
}

export interface UploadAssetWithWarningsResult {
  asset: UserAsset;
  warnings: string[];
}

export async function uploadAssetWithWarnings(
  payload: UploadAssetPayload
): Promise<UploadAssetWithWarningsResult> {
  const res = await authPost('/api/user-assets', payload);
  if (!res.ok) {
    const err: unknown = await res.json().catch(() => null);
    const message =
      typeof err === 'object' &&
      err !== null &&
      'error' in err &&
      typeof err.error === 'string' &&
      err.error.trim().length > 0
        ? err.error
        : 'Upload failed';
    throw new Error(message);
  }
  const data: { asset: UserAsset; warnings?: unknown } = await res.json();
  const warnings = Array.isArray(data.warnings)
    ? data.warnings.filter(
        (w): w is string => typeof w === 'string' && w.trim().length > 0
      )
    : [];
  return {
    asset: data.asset,
    warnings,
  };
}

export async function uploadAsset(payload: UploadAssetPayload): Promise<UserAsset> {
  const result = await uploadAssetWithWarnings(payload);
  return result.asset;
}

export async function deleteAsset(id: string): Promise<void> {
  const res = await authDelete(`/api/user-assets/${id}`);
  if (!res.ok) throw new Error('Failed to delete asset');
}

export async function getStorageUsage(options?: {
  signal?: AbortSignal;
}): Promise<{
  usage: { totalBytes: number; count: number };
  counts: Record<string, number>;
}> {
  const res = options?.signal
    ? await authGet('/api/user-assets/usage', { signal: options.signal })
    : await authGet('/api/user-assets/usage');
  if (!res.ok) throw new Error('Failed to fetch storage usage');
  return res.json();
}

export async function recategorizeAsset(
  id: string,
  type: 'face' | 'background' | 'logo' | 'other'
): Promise<UserAsset> {
  const res = await authPatch(`/api/user-assets/${id}/recategorize`, { type });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Recategorize failed' }));
    throw new Error(err.error || 'Recategorize failed');
  }
  const data = await res.json();
  return data.asset;
}

export interface ReorderUserAssetsError extends Error {
  code?: string;
  status?: number;
}

export async function reorderUserAssets(
  assetIds: string[]
): Promise<UserAsset[]> {
  const res = await authPatch('/api/user-assets/reorder', { assetIds });
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => null);
    const message =
      typeof body === 'object' &&
      body !== null &&
      'error' in body &&
      typeof (body as { error?: unknown }).error === 'string' &&
      (body as { error: string }).error.trim().length > 0
        ? (body as { error: string }).error.trim()
        : 'Failed to reorder uploads. Please try again.';
    const code =
      typeof body === 'object' &&
      body !== null &&
      'code' in body &&
      typeof (body as { code?: unknown }).code === 'string' &&
      (body as { code: string }).code.trim().length > 0
        ? (body as { code: string }).code.trim()
        : undefined;
    const error: ReorderUserAssetsError = new Error(message);
    error.status = res.status;
    if (code) {
      error.code = code;
    }
    throw error;
  }

  const data: unknown = await res.json().catch(() => {
    throw new Error('Failed to reorder uploads. Please try again.');
  });
  if (
    typeof data !== 'object' ||
    data === null ||
    !('assets' in data) ||
    !Array.isArray((data as { assets?: unknown }).assets)
  ) {
    throw new Error('Failed to reorder uploads. Please try again.');
  }
  return (data as { assets: UserAsset[] }).assets;
}

export async function recategorizeThumbnail(
  id: string,
  platform: 'youtube' | 'tiktok' | 'instagram' | 'twitter'
): Promise<void> {
  const res = await authPatch(`/api/thumbnails/${id}/recategorize`, { platform });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Recategorize failed' }));
    throw new Error(err.error || 'Recategorize failed');
  }
}

// ============================================
// URL HISTORY
// ============================================

export interface UrlHistoryEntry {
  id: string;
  userId: string;
  url: string;
  title: string | null;
  platform: string | null;
  thumbnailUrl: string | null;
  selectedFrameTime: number | null;
  pinned: boolean;
  createdAt: string;
}

export async function getUrlHistory(limit = 50): Promise<UrlHistoryEntry[]> {
  const res = await authGet(`/api/url-history?limit=${limit}`);
  if (!res.ok) throw new Error('Failed to fetch URL history');
  const data = await res.json();
  return data.history;
}

export async function saveUrlHistory(payload: {
  url: string;
  title?: string;
  platform?: string;
  thumbnailUrl?: string;
  selectedFrameTime?: number;
}): Promise<UrlHistoryEntry> {
  const res = await authPost('/api/url-history', payload);
  if (!res.ok) throw new Error('Failed to save URL');
  const data = await res.json();
  return data.entry;
}

export async function deleteUrlHistoryEntry(id: string): Promise<void> {
  const res = await authDelete(`/api/url-history/${id}`);
  if (!res.ok) throw new Error('Failed to delete entry');
}

export async function clearAllUrlHistory(includePinned = false): Promise<void> {
  const res = await authDelete(`/api/url-history/all${includePinned ? '?includePinned=true' : ''}`);
  if (!res.ok) throw new Error('Failed to clear URL history');
}

export async function togglePinUrl(id: string): Promise<UrlHistoryEntry> {
  const res = await authPatch(`/api/url-history/${id}/pin`, {});
  if (!res.ok) throw new Error('Failed to toggle pin');
  const data = await res.json();
  return data.entry;
}

export async function bulkDeleteUrls(ids: string[]): Promise<void> {
  const res = await authPost('/api/url-history/bulk-delete', { ids });
  if (!res.ok) throw new Error('Failed to bulk delete');
}

// ============================================
// VIDEO FRAMES (Frame Picker)
// ============================================

export interface VideoFrame {
  url: string;
  label: string;
  width?: number;
  height?: number;
}

export interface VideoFramesResult {
  frames: VideoFrame[];
  videoInfo: {
    title: string;
    videoId: string;
    platform: string;
    duration?: number;
    uploader?: string;
  };
  /** Index of the current frame cycle (0-based) */
  cycleIndex?: number;
  /** Total number of stored cycles for this user+video */
  totalCycles?: number;
}

/** Rate limit info returned by the SSE ratelimit event */
export interface FrameRateLimitInfo {
  dailyUsed: number;
  dailyLimit: number;
  urlRegenerateUsed: number;
  urlRegenerateLimit: number;
  planType: string;
}

/** Metadata about stored frame cycles */
export interface FrameCyclesMeta {
  videoId: string;
  totalCycles: number;
  cycles: { cycleIndex: number; frameCount: number; extractedAt: string }[];
  rateLimit: FrameRateLimitInfo;
}

export async function fetchVideoFrames(url: string): Promise<VideoFramesResult> {
  const res = await authGet(`/api/video/frames?url=${encodeURIComponent(url)}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to fetch frames' }));
    throw new Error(err.error || 'Failed to fetch frames');
  }
  const json = await res.json();
  return json.data;
}

/** Progress event emitted during streaming frame extraction */
export interface FrameExtractionProgress {
  phase: 'connecting' | 'analyzing' | 'preparing' | 'resolving' | 'extracting' | 'done' | 'error';
  message: string;
  current?: number;
  total?: number;
  /** Partial frame received — can be shown as a preview immediately */
  frame?: VideoFrame;
  /** Rate limit info (sent once at start of extraction) */
  rateLimit?: FrameRateLimitInfo;
}

/**
 * Streaming version of fetchVideoFrames using SSE.
 * Calls onProgress as each frame is extracted so the UI can show real progress.
 * Returns the complete VideoFramesResult when done.
 *
 * @param url        Video URL to extract frames from
 * @param onProgress Callback for extraction progress events
 * @param cycle      "new" to regenerate fresh frames, or a cycle index number to load cached
 */
export async function fetchVideoFramesStreaming(
  url: string,
  onProgress: (progress: FrameExtractionProgress) => void,
  cycle?: 'new' | number,
): Promise<VideoFramesResult> {
  const apiBaseUrl = (await import('../config/environment')).default.apiBaseUrl;
  const cycleParam = cycle !== undefined ? `&cycle=${cycle}` : '';
  const endpoint = `${apiBaseUrl}/api/video/frames/stream?url=${encodeURIComponent(url)}${cycleParam}`;

  const res = await fetch(endpoint, {
    method: 'GET',
    credentials: 'include',
  });

  if (!res.ok) {
    throw new Error(`Frame extraction failed (${res.status})`);
  }

  if (!res.body) {
    throw new Error('Streaming not supported by browser');
  }

  return new Promise<VideoFramesResult>((resolve, reject) => {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let result: VideoFramesResult | null = null;

    // Persist across processSSELines calls — large base64 payloads
    // arrive in multiple ReadableStream chunks, so event/data state
    // must survive between calls.
    let currentEvent = '';
    let currentData = '';

    function processSSELines(text: string) {
      buffer += text;
      const lines = buffer.split('\n');
      // Keep the last potentially incomplete line in the buffer
      buffer = lines.pop() || '';

      for (const line of lines) {
        if (line.startsWith('event: ')) {
          currentEvent = line.slice(7).trim();
        } else if (line.startsWith('data: ')) {
          currentData = line.slice(6).trim();
        } else if (line === '' && currentEvent && currentData) {
          // End of SSE message — process it
          try {
            const data = JSON.parse(currentData);
            if (currentEvent === 'progress') {
              onProgress({
                phase: data.phase || 'resolving',
                message: data.message || '',
                current: data.current,
                total: data.total,
              });
            } else if (currentEvent === 'frame') {
              onProgress({
                phase: 'extracting',
                message: `Extracted frame ${data.current} of ${data.total}`,
                current: data.current,
                total: data.total,
                frame: {
                  url: data.url,
                  label: data.label,
                  width: data.width,
                  height: data.height,
                },
              });
            } else if (currentEvent === 'ratelimit') {
              onProgress({
                phase: 'resolving',
                message: 'Checking rate limits...',
                rateLimit: data as FrameRateLimitInfo,
              });
            } else if (currentEvent === 'complete') {
              result = {
                frames: data.frames,
                videoInfo: data.videoInfo,
                cycleIndex: data.cycleIndex,
                totalCycles: data.totalCycles,
              };
              onProgress({ phase: 'done', message: 'Frames ready!' });
            } else if (currentEvent === 'error') {
              reject(new Error(data.message || 'Frame extraction failed'));
            }
          } catch {
            // Ignore malformed SSE data
          }
          currentEvent = '';
          currentData = '';
        }
      }
    }

    function pump(): void {
      reader.read().then(({ done, value }) => {
        if (done) {
          // Process any remaining buffer
          if (buffer.trim()) processSSELines('\n\n');
          if (result) {
            resolve(result);
          } else {
            reject(new Error('Stream ended without complete result'));
          }
          return;
        }
        processSSELines(decoder.decode(value, { stream: true }));
        pump();
      }).catch(reject);
    }

    pump();
  });
}

/**
 * Fetch metadata about stored frame cycles for a video URL.
 * Returns cycle count, per-cycle info, and rate limit status.
 */
export async function fetchFrameCyclesMeta(
  url: string,
): Promise<FrameCyclesMeta> {
  const res = await authGet(`/api/video/frames/cycles?url=${encodeURIComponent(url)}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to fetch cycles' }));
    throw new Error(err.error || 'Failed to fetch cycles');
  }
  const json = await res.json();
  return json.data;
}

// ============================================
// AI GENERATION (uses existing thumbnail endpoints)
// ============================================

export async function generateThumbnail(payload: {
  prompt: string;
  style?: string;
  negativePrompt?: string;
}): Promise<{ imageUrl: string; thumbnailId: string }> {
  const res = await authPost('/api/thumbnails/generate', payload);
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Generation failed' }));
    throw new Error(err.error || 'Generation failed');
  }
  return res.json();
}

// ============================================
// PLATFORM DETECTION
// ============================================

export function detectPlatform(url: string): string | null {
  if (/youtube\.com|youtu\.be/i.test(url)) return 'youtube';
  if (/tiktok\.com/i.test(url)) return 'tiktok';
  if (/instagram\.com/i.test(url)) return 'instagram';
  if (/twitter\.com|x\.com/i.test(url)) return 'twitter';
  if (/facebook\.com|fb\.watch/i.test(url)) return 'facebook';
  if (/twitch\.tv/i.test(url)) return 'twitch';
  return null;
}

export function isValidUrl(url: string): boolean {
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}
