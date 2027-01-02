import { useState, useCallback, useEffect, useRef } from 'react';
import { authPost } from '../../../utils/api';
import { drawTiledWatermark } from '../../../utils/drawWatermark';
import { safeCanvasToBlob, safeCanvasToDataURL } from '../../../utils/browserCompat';
import type { AdjustmentState, CanvasDocument, CanvasState, Layer } from '../types/editor.types';
import { renderSceneToSrgbCanvas } from '../canvas/canvasExport';
import { getSrgbContext } from '../canvas/scratchCanvasPool';

interface UseEditorExportOptions {
  isYouTubeMode: boolean;
  shouldWatermark: boolean;
  watermarkFreeRemaining: number;
  refreshSubscription: () => void;
  /** Optional server-side pre-export gate (e.g. Wave 3C-2 texture fill entitlements) */
  onBeforeExport?: (layers: Layer[]) => Promise<{ allowed: boolean; message?: string }>;
  /** Optional scene state for decoupled 2x supersampled sRGB export */
  getScene?: () => {
    layers: Layer[];
    layerOrder: string[];
    canvas: CanvasState;
    adjustments?: AdjustmentState;
  };
}

interface UseEditorExportReturn {
  exportFormat: 'png' | 'jpg' | 'webp';
  setExportFormat: (format: 'png' | 'jpg' | 'webp') => void;
  exportQuality: number;
  setExportQuality: (quality: number) => void;
  isExporting: boolean;
  exportError: string | null;
  setExportError: (error: string | null) => void;
  lastExportSizeBytes: number | null;
  handleExport: (opts?: { layersOverride?: Layer[]; skipBeforeExport?: boolean }) => Promise<void>;
  handleSave: (opts: {
    thumbnailId?: string;
    adjustments?: AdjustmentState;
    layers: Layer[];
    layerOrder?: string[];
    canvas?: { width: number; height: number; backgroundColor: string };
    getEditVersion?: () => number;
    markSaved: () => void;
    onSave?: (data: { layers: Layer[]; preview: string; savedOnServer?: boolean }) => void;
  }) => Promise<void>;
}

const YOUTUBE_MAX_FILE_SIZE = 2 * 1024 * 1024; // 2MB
const YOUTUBE_TARGET_BUDGET = 1_950_000;
const MAX_SAVE_PAYLOAD_BYTES = Math.floor(9.5 * 1024 * 1024); // Guard under Express 10MB JSON limit

export function useEditorExport({
  isYouTubeMode,
  shouldWatermark,
  watermarkFreeRemaining,
  refreshSubscription,
  onBeforeExport,
  getScene,
}: UseEditorExportOptions): UseEditorExportReturn {
  const [exportFormat, setExportFormat] = useState<'png' | 'jpg' | 'webp'>('png');
  const [exportQuality, setExportQuality] = useState(90);
  const [isExporting, setIsExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [lastExportSizeBytes, setLastExportSizeBytes] = useState<number | null>(null);
  const inFlightSaveRef = useRef(false);
  const pendingSaveRef = useRef(false);
  const latestSaveOptsRef = useRef<Parameters<UseEditorExportReturn['handleSave']>[0] | null>(null);

  // YouTube rejects WebP; auto-switch to JPG when YouTube mode is activated
  useEffect(() => {
    if (isYouTubeMode && (exportFormat === 'webp' || exportFormat !== 'jpg')) {
      setExportFormat('jpg');
      setExportQuality(90);
    }
  }, [isYouTubeMode]);

  const canvasToOptimizedBlob = useCallback(async (
    canvas: HTMLCanvasElement,
    format: 'png' | 'jpg' | 'webp',
    initialQuality: number,
    maxSizeBytes?: number
  ): Promise<{ blob: Blob; finalQuality: number; usedFormat: 'png' | 'jpg' | 'webp' }> => {
    const effectiveFormat = isYouTubeMode && format === 'webp' ? 'jpg' : format;
    const mimeType =
      effectiveFormat === 'jpg'
        ? 'image/jpeg'
        : effectiveFormat === 'webp'
          ? 'image/webp'
          : 'image/png';

    if (effectiveFormat === 'png') {
      const blob = await safeCanvasToBlob(canvas, mimeType);
      if (!blob) throw new Error('Failed to create PNG blob');
      // If YouTube mode PNG exceeds 2MB, binary-search JPG quality cleanly
      if (maxSizeBytes && blob.size > maxSizeBytes) {
        let low = 0.55;
        let high = 0.95;
        let bestBlob: Blob = blob;
        let bestQ = 0.9;
        for (let i = 0; i < 6; i++) {
          const mid = (low + high) / 2;
          const candidate = await safeCanvasToBlob(canvas, 'image/jpeg', mid);
          if (!candidate) break;
          if (candidate.size <= YOUTUBE_TARGET_BUDGET) {
            bestBlob = candidate;
            bestQ = mid;
            low = mid;
          } else {
            high = mid;
          }
        }
        return { blob: bestBlob, finalQuality: Math.round(bestQ * 100), usedFormat: 'jpg' };
      }
      return { blob, finalQuality: 100, usedFormat: 'png' };
    }

    // 6-step binary search when maxSizeBytes applies (YouTube <= 2MB)
    if (maxSizeBytes) {
      const initialBlob = await safeCanvasToBlob(canvas, mimeType, initialQuality / 100);
      if (initialBlob && initialBlob.size <= maxSizeBytes) {
        return { blob: initialBlob, finalQuality: initialQuality, usedFormat: effectiveFormat };
      }
      let low = 0.55;
      let high = Math.max(0.56, Math.min(0.95, initialQuality / 100));
      let bestBlob: Blob | null = initialBlob;
      let bestQ = low;
      for (let i = 0; i < 6; i++) {
        const mid = (low + high) / 2;
        const candidate = await safeCanvasToBlob(canvas, mimeType, mid);
        if (!candidate) continue;
        if (candidate.size <= YOUTUBE_TARGET_BUDGET) {
          bestBlob = candidate;
          bestQ = mid;
          low = mid;
        } else {
          high = mid;
        }
      }
      if (!bestBlob) throw new Error(`Failed to create ${effectiveFormat.toUpperCase()} blob`);
      return { blob: bestBlob, finalQuality: Math.round(bestQ * 100), usedFormat: effectiveFormat };
    }

    const blob = await safeCanvasToBlob(canvas, mimeType, initialQuality / 100);
    if (!blob) throw new Error(`Failed to create ${effectiveFormat.toUpperCase()} blob`);
    return { blob, finalQuality: initialQuality, usedFormat: effectiveFormat };
  }, [isYouTubeMode]);

  const handleExport = useCallback(async (opts?: { layersOverride?: Layer[]; skipBeforeExport?: boolean }) => {
    setIsExporting(true);
    setExportError(null);

    try {
      const scene = getScene?.();
      const exportLayers = opts?.layersOverride ?? scene?.layers ?? [];
      if (onBeforeExport && !opts?.skipBeforeExport && exportLayers.length > 0) {
        const gate = await onBeforeExport(exportLayers);
        if (!gate.allowed) {
          if (gate.message) setExportError(gate.message);
          return;
        }
      }
      let sourceCanvas: HTMLCanvasElement | null = null;
      let disposeSource = false;

      if (scene && exportLayers.length > 0) {
        sourceCanvas = await renderSceneToSrgbCanvas({
          layers: exportLayers,
          layerOrder: scene.layerOrder,
          width: scene.canvas.width,
          height: scene.canvas.height,
          backgroundColor: scene.canvas.backgroundColor,
          adjustments: scene.adjustments,
          supersample: 2,
        });
        disposeSource = true;
      } else {
        sourceCanvas = document.querySelector('.canvas-wrapper canvas') as HTMLCanvasElement | null;
      }

      if (!sourceCanvas) return;

      const maxSize = isYouTubeMode ? YOUTUBE_MAX_FILE_SIZE : undefined;
      let exportCanvas = sourceCanvas;
      let watermarkClone: HTMLCanvasElement | null = null;
      let usedWatermarkFree = false;

      try {
        if (shouldWatermark) {
          if (watermarkFreeRemaining > 0) {
            try {
              const wmResponse = await authPost('/api/subscription/use-watermark-free-export', {});
              if (wmResponse.ok) usedWatermarkFree = true;
            } catch { /* fall through to watermarked export */ }
          }

          if (!usedWatermarkFree) {
            watermarkClone = document.createElement('canvas');
            watermarkClone.width = sourceCanvas.width;
            watermarkClone.height = sourceCanvas.height;
            const ctx = getSrgbContext(watermarkClone);
            if (ctx) {
              ctx.drawImage(sourceCanvas, 0, 0);
              drawTiledWatermark(ctx, watermarkClone.width, watermarkClone.height);
              exportCanvas = watermarkClone;
            }
          }
        }

        const { blob, finalQuality, usedFormat } = await canvasToOptimizedBlob(
          exportCanvas,
          exportFormat,
          exportQuality,
          maxSize
        );
        setLastExportSizeBytes(blob.size);

        if (isYouTubeMode && blob.size > YOUTUBE_MAX_FILE_SIZE) {
          setExportError(`File size (${(blob.size / 1024 / 1024).toFixed(2)}MB) exceeds YouTube's 2MB limit. Try reducing canvas size or using simpler content.`);
          return;
        }

        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.download = `thumbnail-${Date.now()}${isYouTubeMode ? '-youtube' : ''}.${usedFormat}`;
        link.href = url;
        link.click();
        URL.revokeObjectURL(url);

        if (finalQuality !== exportQuality && usedFormat === 'jpg') {
          setExportQuality(finalQuality);
        }

        if (usedWatermarkFree) {
          refreshSubscription();
        }
      } finally {
        if (watermarkClone) {
          watermarkClone.width = 1;
          watermarkClone.height = 1;
        }
        if (disposeSource && sourceCanvas) {
          sourceCanvas.width = 1;
          sourceCanvas.height = 1;
        }
      }
    } catch (error) {
      console.error('[Export] Error:', error);
      setExportError(error instanceof Error ? error.message : 'Export failed');
    } finally {
      setIsExporting(false);
    }
  }, [exportFormat, exportQuality, isYouTubeMode, canvasToOptimizedBlob, shouldWatermark, watermarkFreeRemaining, refreshSubscription, onBeforeExport, getScene]);

  const handleSave = useCallback(async (opts: {
    thumbnailId?: string;
    adjustments?: AdjustmentState;
    layers: Layer[];
    layerOrder?: string[];
    canvas?: { width: number; height: number; backgroundColor: string };
    getEditVersion?: () => number;
    markSaved: () => void;
    onSave?: (data: { layers: Layer[]; preview: string; savedOnServer?: boolean }) => void;
  }) => {
    // Coalesce concurrent saves into one trailing request so edits made during save are never dropped
    latestSaveOptsRef.current = opts;
    if (inFlightSaveRef.current) {
      pendingSaveRef.current = true;
      return;
    }

    inFlightSaveRef.current = true;
    try {
      const startedVersion = opts.getEditVersion?.();
      const domCanvas = document.querySelector('.canvas-wrapper canvas') as HTMLCanvasElement | null;
      const preview = domCanvas ? safeCanvasToDataURL(domCanvas, 'image/png') : '';
      // Strip inline data: baseSrc copies from serialized polishMeta so saves never duplicate multi-MB blobs
      const serializableLayers: Layer[] = opts.layers.map(layer => {
        if (
          layer.type !== 'image' ||
          !layer.polishMeta?.baseSrc?.startsWith('data:')
        ) {
          return layer;
        }
        const nextMeta = { ...layer.polishMeta };
        delete nextMeta.baseSrc;
        return { ...layer, polishMeta: nextMeta };
      });
      const canvasDocument: CanvasDocument = {
        schemaVersion: 1,
        canvas: opts.canvas,
        layers: serializableLayers,
        layerOrder: opts.layerOrder ?? serializableLayers.map((l) => l.id),
        updatedAt: new Date().toISOString(),
      };

      let savedOnServer = false;
      if (opts.thumbnailId) {
        // Strip unused previewImage PNG data URL from server JSON body and guard against 10MB Express limit
        const saveBody = {
          edits: opts.adjustments,
          canvasDocument,
        };
        const serialized = JSON.stringify(saveBody);
        const byteLength =
          typeof TextEncoder !== 'undefined'
            ? new TextEncoder().encode(serialized).byteLength
            : serialized.length;
        if (byteLength > MAX_SAVE_PAYLOAD_BYTES) {
          throw new Error(
            `Save payload is too large (${(byteLength / (1024 * 1024)).toFixed(1)} MB / 9.5 MB max). Remove or resize large pasted image layers before saving.`
          );
        }

        const response = await authPost(`/api/thumbnails/${opts.thumbnailId}/edit`, saveBody);
        if (!response.ok) throw new Error('Failed to save thumbnail');
        savedOnServer = true;
      }

      // Only clear dirty state if no newer edits landed while this save was in flight
      const currentVersion = opts.getEditVersion?.();
      if (startedVersion === undefined || currentVersion === startedVersion) {
        opts.markSaved();
      }
      opts.onSave?.({ layers: opts.layers, preview, savedOnServer });
    } catch (error) {
      console.error('Error saving thumbnail:', error);
      setExportError(error instanceof Error ? error.message : 'Failed to save thumbnail');
    } finally {
      inFlightSaveRef.current = false;
      if (pendingSaveRef.current && latestSaveOptsRef.current) {
        pendingSaveRef.current = false;
        const queued = latestSaveOptsRef.current;
        void handleSave(queued);
      }
    }
  }, []);

  return {
    exportFormat,
    setExportFormat,
    exportQuality,
    setExportQuality,
    isExporting,
    exportError,
    setExportError,
    lastExportSizeBytes,
    handleExport,
    handleSave,
  };
}
