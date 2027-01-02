import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Hand,
  Loader2,
  RotateCcw,
  Sparkles,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  BeforeAfterCompare,
  type BeforeAfterMode,
} from '../../../components/ui/BeforeAfterCompare';
import { BeautyWebGLEngine } from '../engine/beauty-webgl-engine';
import { loadCorsSafeImage } from '../engine/image-loader';
import { AVATAR_ANGLE_LABELS, getSafePhotoUrl } from '../pure/display';
import { getErrorMessage } from '../pure/intake';
import {
  addSpotHeal,
  applyLookPreset,
  clearSpotHealsForPhoto,
  createDefaultBakedRecipe,
  DEFAULT_SPOT_RADIUS,
  getSpotHealsForPhoto,
  hasLandmarkRecipeDiff,
  mergeNonLandmarkRecipeEdits,
  parseBakedRecipe,
  undoSpotHeal,
} from '../pure/recipe';
import type { NormalizedPoint } from '../pure/uniforms';
import { bakeAvatarPhoto, updateFaceAvatar } from '../services/faceAvatarApi';
import type {
  BakedBeautyEyesTeethControls,
  BakedBeautyRecipe,
  BakedBeautySculptControls,
  BakedBeautySkinControls,
  FaceAvatarPhotoRecord,
  FaceAvatarRecord,
  StudioLookId,
} from '../types';
import { extractFaceLandmarks } from '../workers/face-landmarker-client';
import { BakedControlsTab } from './BakedControlsTab';

export interface AvatarEditorModalProps {
  open: boolean;
  avatar: FaceAvatarRecord;
  initialPhotoId?: string | null;
  onOpenChange: (open: boolean) => void;
  onPhotoBaked: (photo: FaceAvatarPhotoRecord) => void;
  onRecipeSaved: (updatedAvatar: FaceAvatarRecord) => void;
}

const ZOOM_PRESETS: readonly number[] = [1, 1.5, 2, 3, 4];
const MIN_ZOOM = 1;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.5;
const PIN_FLASH_MS = 500;

interface PanState {
  x: number;
  y: number;
}

interface DragPanOrigin {
  pointerId: number;
  startX: number;
  startY: number;
  originX: number;
  originY: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export const AvatarEditorModal: React.FC<AvatarEditorModalProps> = ({
  open,
  avatar,
  initialPhotoId,
  onOpenChange,
  onPhotoBaked,
  onRecipeSaved,
}) => {
  const photos = avatar.photos;
  const referencePhotos = useMemo(
    () => photos.filter(p => (p.pool ?? 'reference') !== 'gallery'),
    [photos]
  );
  const resolvedInitialPhotoId = useMemo(() => {
    if (initialPhotoId && photos.some(p => p.id === initialPhotoId)) {
      return initialPhotoId;
    }
    return photos.find(p => p.isPrimary)?.id ?? photos[0]?.id ?? null;
  }, [initialPhotoId, photos]);

  const [activePhotoId, setActivePhotoId] = useState<string | null>(
    resolvedInitialPhotoId
  );
  const [recipe, setRecipe] = useState<BakedBeautyRecipe>(() =>
    parseBakedRecipe(avatar.bakedRecipeJson)
  );
  const [compareMode, setCompareMode] =
    useState<BeforeAfterMode>('side-by-side');

  // Tap-to-Heal state
  const [spotHealActive, setSpotHealActive] = useState(false);
  const [showSpotPins, setShowSpotPins] = useState(false);
  const [spotBrushRadius, setSpotBrushRadius] = useState(DEFAULT_SPOT_RADIUS);
  const [brushCursor, setBrushCursor] = useState<{ x: number; y: number } | null>(
    null
  );
  const [flashingSpotId, setFlashingSpotId] = useState<string | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Synchronized Zoom & Pan state (applied identically to Before & After)
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<PanState>({ x: 0, y: 0 });
  const [panMode, setPanMode] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
  const dragPanRef = useRef<DragPanOrigin | null>(null);

  const [isLoadingPhoto, setIsLoadingPhoto] = useState(false);
  const [isDetectingFace, setIsDetectingFace] = useState(false);
  const [hasFace, setHasFace] = useState<boolean | null>(null);
  const [showCropHint, setShowCropHint] = useState(false);
  const [usingFallback2d, setUsingFallback2d] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [isSaving, setIsSaving] = useState(false);
  const [applyAllProgress, setApplyAllProgress] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [recipeSavePendingRetry, setRecipeSavePendingRetry] = useState(false);
  const [saveSuccess, setSaveSuccess] = useState<string | null>(null);
  const [includeUnpreviewedLandmarkEdits, setIncludeUnpreviewedLandmarkEdits] =
    useState(false);
  const includeUnpreviewedLandmarkEditsRef = useRef(
    includeUnpreviewedLandmarkEdits
  );
  includeUnpreviewedLandmarkEditsRef.current = includeUnpreviewedLandmarkEdits;
  const pendingRecipeSaveRef = useRef<{
    recipe: BakedBeautyRecipe;
    preservedUnpreviewedLandmarkEdits: boolean;
  } | null>(null);

  const [workingDims, setWorkingDims] = useState<{
    width: number;
    height: number;
  } | null>(null);
  const [canvasEl, setCanvasEl] = useState<HTMLCanvasElement | null>(null);
  const engineRef = useRef<BeautyWebGLEngine | null>(null);
  const loadedSourceRef = useRef<{
    photoId: string;
    blob: Blob;
    landmarks: NormalizedPoint[];
  } | null>(null);
  const pendingSourceRef = useRef<{
    bitmap: ImageBitmap;
    blob: Blob;
    landmarks: NormalizedPoint[];
    photoId: string;
  } | null>(null);
  const loadSeqRef = useRef(0);
  const recipeRef = useRef<BakedBeautyRecipe>(recipe);
  recipeRef.current = recipe;
  const prevSessionKeyRef = useRef<string | null>(null);
  const bakedRecipeJsonRef = useRef(avatar.bakedRecipeJson);
  bakedRecipeJsonRef.current = avatar.bakedRecipeJson;

  const savedBaseRecipe = useMemo(
    () => parseBakedRecipe(avatar.bakedRecipeJson),
    [avatar.bakedRecipeJson]
  );
  const hasUnpreviewedLandmarkDiff =
    hasFace === false && hasLandmarkRecipeDiff(savedBaseRecipe, recipe);

  const activePhoto = useMemo(
    () => photos.find(p => p.id === activePhotoId) ?? photos[0] ?? null,
    [photos, activePhotoId]
  );

  const resetView = useCallback(() => {
    dragPanRef.current = null;
    setIsPanning(false);
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setPanMode(false);
  }, []);

  const updateZoomLevel = useCallback((nextZoom: number) => {
    const clamped = clamp(Math.round(nextZoom * 10) / 10, MIN_ZOOM, MAX_ZOOM);
    setZoom(clamped);
    if (clamped <= 1) {
      setPan({ x: 0, y: 0 });
      setPanMode(false);
    }
  }, []);

  // Cleanup flash timer on unmount
  useEffect(() => {
    return () => {
      if (flashTimerRef.current) {
        clearTimeout(flashTimerRef.current);
      }
    };
  }, []);

  // Sync recipe, initial photo, and view only when opening a new modal session
  // (never reset saveSuccess/zoom/pan/photo when parent updates avatar.bakedRecipeJson on save).
  useEffect(() => {
    if (!open) {
      prevSessionKeyRef.current = null;
      return;
    }
    const sessionKey = `${avatar.id}:${resolvedInitialPhotoId ?? ''}`;
    if (prevSessionKeyRef.current === sessionKey) {
      return;
    }
    prevSessionKeyRef.current = sessionKey;
    setRecipe(parseBakedRecipe(bakedRecipeJsonRef.current));
    setActivePhotoId(resolvedInitialPhotoId);
    setSpotHealActive(false);
    setShowSpotPins(false);
    setBrushCursor(null);
    setFlashingSpotId(null);
    resetView();
    setSaveError(null);
    setSaveSuccess(null);
    setRecipeSavePendingRetry(false);
    setIncludeUnpreviewedLandmarkEdits(false);
    pendingRecipeSaveRef.current = null;
    setApplyAllProgress(null);
    loadedSourceRef.current = null;
    if (pendingSourceRef.current) {
      try {
        pendingSourceRef.current.bitmap.close();
      } catch {
        // ignore already-closed bitmap
      }
      pendingSourceRef.current = null;
    }
    setWorkingDims(null);
  }, [open, avatar.id, resolvedInitialPhotoId, resetView]);

  // Reset zoom/pan cleanly when switching between avatar photos
  useEffect(() => {
    resetView();
    setBrushCursor(null);
    setFlashingSpotId(null);
    setIncludeUnpreviewedLandmarkEdits(false);
  }, [activePhoto?.id, resetView]);

  // Mount/dispose WebGL2 engine whenever Radix Portal mounts the canvas element
  useEffect(() => {
    if (!open || !canvasEl) return;
    const engine = new BeautyWebGLEngine(canvasEl, {
      onContextFallback: () => setUsingFallback2d(true),
      onContextRestored: () => setUsingFallback2d(false),
      onCropHintChange: hint => setShowCropHint(hint),
    });
    engineRef.current = engine;
    setUsingFallback2d(engine.isUsingFallback());

    const pending = pendingSourceRef.current;
    if (pending) {
      pendingSourceRef.current = null;
      engine.uploadSourceBitmap(pending.bitmap, pending.blob);
      engine.setLandmarks(pending.landmarks);
      engine.renderImmediate(recipeRef.current, pending.photoId);
    } else if (
      loadedSourceRef.current &&
      loadedSourceRef.current.photoId === activePhoto?.id
    ) {
      // Defense-in-depth: re-hydrate WebGL texture if canvas ever remounts
      const cached = loadedSourceRef.current;
      let cancelled = false;
      void (async () => {
        if (typeof createImageBitmap !== 'function') return;
        try {
          const bitmap = await createImageBitmap(cached.blob, {
            imageOrientation: 'from-image',
          });
          if (cancelled || engineRef.current !== engine) {
            bitmap.close();
            return;
          }
          engine.uploadSourceBitmap(bitmap, cached.blob);
          engine.setLandmarks(cached.landmarks);
          engine.renderImmediate(recipeRef.current, cached.photoId);
        } catch {
          // ignore re-hydration failures on disposed/unsupported contexts
        }
      })();
      return () => {
        cancelled = true;
        engine.dispose();
        engineRef.current = null;
      };
    }

    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, [open, canvasEl, activePhoto?.id]);

  // Load photo & run disposable MediaPipe CPU worker whenever active photo changes
  useEffect(() => {
    if (!open || !activePhoto) return;
    const controller = new AbortController();
    const seq = loadSeqRef.current + 1;
    loadSeqRef.current = seq;

    const loadAndAnalyze = async () => {
      setIsLoadingPhoto(true);
      setIsDetectingFace(false);
      setLoadError(null);
      setHasFace(null);
      setShowCropHint(false);

      try {
        const source = await loadCorsSafeImage(activePhoto.rawUrl, {
          signal: controller.signal,
        });
        let handedOff = false;
        try {
          if (seq !== loadSeqRef.current) {
            return;
          }

          // 1. Run disposable MediaPipe worker first so WASM heap is freed before WebGL upload
          setIsLoadingPhoto(false);
          setIsDetectingFace(true);
          let landmarks: NormalizedPoint[] = [];
          try {
            landmarks = await extractFaceLandmarks(source.landmarkBitmap);
          } catch {
            // Graceful YCbCr fallback if worker fails on restricted environments
            try {
              source.landmarkBitmap.close();
            } catch {
              // ignore
            }
            landmarks = [];
          }
          if (seq !== loadSeqRef.current) {
            return;
          }
          setIsDetectingFace(false);
          setHasFace(landmarks.length >= 468);
          setWorkingDims({
            width: source.workingWidth,
            height: source.workingHeight,
          });
          loadedSourceRef.current = {
            photoId: activePhoto.id,
            blob: source.sourceBlob,
            landmarks,
          };

          // 2. Upload working bitmap + landmarks to WebGL2 engine (or buffer until canvas mounts)
          const engine = engineRef.current;
          handedOff = true;
          if (engine) {
            engine.uploadSourceBitmap(source.workingBitmap, source.sourceBlob);
            engine.setLandmarks(landmarks);
            engine.renderImmediate(recipeRef.current, activePhoto.id);
          } else {
            pendingSourceRef.current = {
              bitmap: source.workingBitmap,
              blob: source.sourceBlob,
              landmarks,
              photoId: activePhoto.id,
            };
          }
        } finally {
          if (!handedOff) {
            source.dispose();
          }
        }
      } catch (err) {
        if (controller.signal.aborted || seq !== loadSeqRef.current) return;
        setIsLoadingPhoto(false);
        setIsDetectingFace(false);
        setLoadError(getErrorMessage(err, 'Failed to load photo for editing.'));
      }
    };

    void loadAndAnalyze();
    return () => {
      controller.abort();
      loadSeqRef.current += 1;
    };
  }, [open, activePhoto?.id, activePhoto?.rawUrl]);

  // Schedule coalesced WebGL render on every recipe/photo change
  useEffect(() => {
    if (!open || !activePhoto || !engineRef.current) return;
    engineRef.current.scheduleRender(recipe, activePhoto.id);
  }, [open, activePhoto?.id, recipe]);

  const activePhotoSpots = useMemo(
    () => (activePhoto ? getSpotHealsForPhoto(recipe, activePhoto.id) : []),
    [recipe, activePhoto]
  );

  const handleSelectLook = useCallback((lookId: StudioLookId) => {
    setRecipe(prev => applyLookPreset(prev, lookId));
    setSaveSuccess(null);
  }, []);

  const handleMasterIntensityChange = useCallback((value: number) => {
    setRecipe(prev => ({ ...prev, masterIntensity: value }));
    setSaveSuccess(null);
  }, []);

  const handleSkinChange = useCallback(
    <K extends keyof BakedBeautySkinControls>(
      key: K,
      value: BakedBeautySkinControls[K]
    ) => {
      setRecipe(prev => ({ ...prev, skin: { ...prev.skin, [key]: value } }));
      setSaveSuccess(null);
    },
    []
  );

  const handleEyesTeethChange = useCallback(
    <K extends keyof BakedBeautyEyesTeethControls>(
      key: K,
      value: BakedBeautyEyesTeethControls[K]
    ) => {
      setRecipe(prev => ({
        ...prev,
        eyesAndTeeth: { ...prev.eyesAndTeeth, [key]: value },
      }));
      setSaveSuccess(null);
    },
    []
  );

  const handleSculptChange = useCallback(
    <K extends keyof BakedBeautySculptControls>(
      key: K,
      value: BakedBeautySculptControls[K]
    ) => {
      setRecipe(prev => ({
        ...prev,
        sculpt: { ...prev.sculpt, [key]: value },
      }));
      setSaveSuccess(null);
    },
    []
  );

  // Computes normalized [0..1] coords strictly against the actual canvas bounding rect
  // (automatically accurate under CSS zoom & pan transforms with zero letterbox drift)
  const getNormalizedCanvasPoint = useCallback(
    (clientX: number, clientY: number): NormalizedPoint | null => {
      const target = canvasEl;
      if (!target) return null;
      const rect = target.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      return {
        x: clamp((clientX - rect.left) / rect.width, 0, 1),
        y: clamp((clientY - rect.top) / rect.height, 0, 1),
      };
    },
    [canvasEl]
  );

  const handleSpotHealClick = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      if (!spotHealActive || panMode || !activePhoto) return;
      const pt = getNormalizedCanvasPoint(event.clientX, event.clientY);
      if (!pt) return;
      const id = `spot-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const nextRecipe = addSpotHeal(recipeRef.current, activePhoto.id, {
        id,
        x: pt.x,
        y: pt.y,
        radius: spotBrushRadius,
      });
      setRecipe(nextRecipe);
      // Instant zero-latency heal render on click
      engineRef.current?.renderImmediate(nextRecipe, activePhoto.id);
      setSaveSuccess(null);

      // Briefly flash a soft confirmation ring then fade it so user sees clean skin
      if (flashTimerRef.current) {
        clearTimeout(flashTimerRef.current);
      }
      setFlashingSpotId(id);
      flashTimerRef.current = setTimeout(() => {
        setFlashingSpotId(prev => (prev === id ? null : prev));
      }, PIN_FLASH_MS);
    },
    [spotHealActive, panMode, activePhoto, spotBrushRadius, getNormalizedCanvasPoint]
  );

  const handleStageWheel = useCallback(
    (event: React.WheelEvent<HTMLDivElement>) => {
      if (!event.ctrlKey && !event.metaKey && zoom <= 1) return;
      event.preventDefault();
      const delta = event.deltaY < 0 ? 0.25 : -0.25;
      updateZoomLevel(zoom + delta);
    },
    [zoom, updateZoomLevel]
  );

  const handleStagePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (zoom <= 1) return;
      const target = event.target as HTMLElement | null;
      if (
        target?.closest(
          'button, input, select, textarea, a, [role="slider"], [role="button"]'
        )
      ) {
        return;
      }
      const canLeftPan = panMode || !spotHealActive;
      const isRightOrMiddle = event.button === 1 || event.button === 2;
      if (!isRightOrMiddle && !(event.button === 0 && canLeftPan)) return;

      event.preventDefault();
      event.currentTarget.setPointerCapture?.(event.pointerId);
      setIsPanning(true);
      dragPanRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: pan.x,
        originY: pan.y,
      };
    },
    [zoom, panMode, spotHealActive, pan.x, pan.y]
  );

  const handleStagePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragPanRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const maxOffset = Math.max(200, (zoom - 1) * 320);
      setPan({
        x: clamp(drag.originX + (event.clientX - drag.startX), -maxOffset, maxOffset),
        y: clamp(drag.originY + (event.clientY - drag.startY), -maxOffset, maxOffset),
      });
    },
    [zoom]
  );

  const handleStagePointerUp = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragPanRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      dragPanRef.current = null;
      setIsPanning(false);
    },
    []
  );

  const resolveRecipeForPersist = (): {
    recipe: BakedBeautyRecipe;
    preservedUnpreviewedLandmarkEdits: boolean;
  } => {
    const draft = recipeRef.current;
    if (hasFace === false && !includeUnpreviewedLandmarkEditsRef.current) {
      const savedBase = parseBakedRecipe(bakedRecipeJsonRef.current);
      if (hasLandmarkRecipeDiff(savedBase, draft)) {
        return {
          recipe: mergeNonLandmarkRecipeEdits(savedBase, draft),
          preservedUnpreviewedLandmarkEdits: true,
        };
      }
    }
    return {
      recipe: draft,
      preservedUnpreviewedLandmarkEdits: false,
    };
  };

  const persistRecipeOnly = async (payload?: {
    recipe: BakedBeautyRecipe;
    preservedUnpreviewedLandmarkEdits: boolean;
  }) => {
    const target =
      payload ?? pendingRecipeSaveRef.current ?? resolveRecipeForPersist();
    pendingRecipeSaveRef.current = target;
    setSaveError(null);
    try {
      const updated = await updateFaceAvatar(avatar.id, {
        bakedRecipeJson: target.recipe as unknown as Record<string, unknown>,
      });
      pendingRecipeSaveRef.current = null;
      setRecipeSavePendingRetry(false);
      recipeRef.current = target.recipe;
      setRecipe(target.recipe);
      setIncludeUnpreviewedLandmarkEdits(false);
      onRecipeSaved(updated);
      setSaveSuccess(
        target.preservedUnpreviewedLandmarkEdits
          ? 'Polished photo saved. Avatar eye/teeth/sculpt settings were preserved (not previewed on this photo).'
          : 'Polished photo and beauty recipe saved.'
      );
    } catch (err) {
      setRecipeSavePendingRetry(true);
      setSaveError(
        `Photo baked, but saving recipe metadata failed: ${getErrorMessage(err, 'Please retry saving the recipe.')}`
      );
    }
  };

  const handleSaveBake = async () => {
    if (!activePhoto || !engineRef.current || isSaving) return;
    setIsSaving(true);
    setSaveError(null);
    setSaveSuccess(null);
    setRecipeSavePendingRetry(false);
    const persistTarget = resolveRecipeForPersist();

    try {
      const blob = await engineRef.current.exportBakeBlob(
        recipeRef.current,
        activePhoto.id
      );
      const updatedPhoto = await bakeAvatarPhoto(
        avatar.id,
        activePhoto.id,
        blob
      );
      onPhotoBaked(updatedPhoto);
      await persistRecipeOnly(persistTarget);
    } catch (err) {
      setSaveError(
        getErrorMessage(err, 'Failed to bake and save polished photo.')
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleApplyToAllPhotos = async () => {
    if (isSaving || usingFallback2d || referencePhotos.length <= 1) return;
    setIsSaving(true);
    setSaveError(null);
    setSaveSuccess(null);
    setRecipeSavePendingRetry(false);
    const persistTarget = resolveRecipeForPersist();

    let offscreen: HTMLCanvasElement | null = null;
    let tempEngine: BeautyWebGLEngine | null = null;
    let bakedCount = 0;

    try {
      offscreen = document.createElement('canvas');
      tempEngine = new BeautyWebGLEngine(offscreen);
      if (tempEngine.isUsingFallback()) {
        throw new Error(
          'WebGL2 is unavailable on this browser/device — cannot save baked edits.'
        );
      }

      for (let i = 0; i < referencePhotos.length; i += 1) {
        const photo = referencePhotos[i];
        setApplyAllProgress(`Baking ${i + 1} / ${referencePhotos.length}…`);
        const source = await loadCorsSafeImage(photo.rawUrl);
        try {
          let landmarks: NormalizedPoint[] = [];
          try {
            landmarks = await extractFaceLandmarks(source.landmarkBitmap);
          } catch {
            try {
              source.landmarkBitmap.close();
            } catch {
              // ignore
            }
            landmarks = [];
          }
          tempEngine.uploadSourceBitmap(source.workingBitmap, source.sourceBlob);
          tempEngine.setLandmarks(landmarks);
          const blob = await tempEngine.exportBakeBlob(
            persistTarget.recipe,
            photo.id
          );
          const baked = await bakeAvatarPhoto(avatar.id, photo.id, blob);
          onPhotoBaked(baked);
          bakedCount += 1;
        } finally {
          source.dispose();
        }
      }

      setApplyAllProgress(null);
      await persistRecipeOnly(persistTarget);
    } catch (err) {
      setApplyAllProgress(null);
      if (bakedCount > 0) {
        await persistRecipeOnly(persistTarget);
      }
      setSaveError(
        getErrorMessage(err, 'Failed while baking one or more avatar photos.')
      );
    } finally {
      tempEngine?.dispose();
      if (offscreen) {
        offscreen.width = 0;
        offscreen.height = 0;
      }
      setIsSaving(false);
      setApplyAllProgress(null);
    }
  };

  const activeRawUrl = activePhoto?.rawUrl ?? null;
  const mediaBoxStyle: React.CSSProperties = workingDims
    ? {
        aspectRatio: `${workingDims.width} / ${workingDims.height}`,
        maxHeight: '62vh',
        maxWidth: '100%',
      }
    : { maxHeight: '62vh', maxWidth: '100%' };
  const mediaTransformStyle: React.CSSProperties = {
    transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
    transformOrigin: 'center center',
    transition: isPanning ? 'none' : 'transform 120ms ease-out',
  };

  const isHealInteractive =
    spotHealActive && !panMode && !usingFallback2d && Boolean(activePhoto);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[150] bg-black/80 backdrop-blur-sm" />
        <Dialog.Content className="fixed inset-2 sm:inset-4 z-[150] flex flex-col rounded-2xl border border-slate-700/80 bg-slate-950 text-slate-100 shadow-2xl overflow-hidden focus:outline-none">
          {/* Header */}
          <header className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-slate-800 bg-slate-900/80">
            <div className="min-w-0">
              <Dialog.Title className="flex items-center gap-2 text-base font-semibold text-white">
                <Sparkles className="w-4 h-4 text-indigo-400" aria-hidden="true" />
                Beauty Studio — {avatar.name}
              </Dialog.Title>
              <Dialog.Description className="text-xs text-slate-400">
                Always editable. Your original photo stays untouched on the server.
              </Dialog.Description>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {referencePhotos.length > 1 && (
                <button
                  type="button"
                  disabled={
                    isSaving ||
                    isLoadingPhoto ||
                    isDetectingFace ||
                    Boolean(loadError) ||
                    usingFallback2d
                  }
                  onClick={() => {
                    void handleApplyToAllPhotos();
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-medium bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 transition-colors disabled:opacity-50"
                >
                  {applyAllProgress ??
                    `Apply to Reference Pool (${referencePhotos.length})`}
                </button>
              )}

              <button
                type="button"
                disabled={
                  isSaving ||
                  isLoadingPhoto ||
                  isDetectingFace ||
                  Boolean(loadError) ||
                  usingFallback2d ||
                  !activePhoto
                }
                onClick={() => {
                  void handleSaveBake();
                }}
                className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors disabled:opacity-50"
              >
                {isSaving && !applyAllProgress ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Check className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                Save & Bake Photo
              </button>

              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="Close Beauty Studio"
                  className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
                >
                  <X className="w-5 h-5" aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
          </header>

          {/* Photo Selector Strip */}
          {photos.length > 1 && (
            <div className="flex items-center gap-2 px-4 py-2 border-b border-slate-800/80 bg-slate-900/40 overflow-x-auto">
              {photos.map(photo => {
                const thumb = getSafePhotoUrl(photo);
                const selected = photo.id === activePhoto?.id;
                return (
                  <button
                    key={photo.id}
                    type="button"
                    disabled={isSaving}
                    onClick={() => setActivePhotoId(photo.id)}
                    className={`flex items-center gap-2 px-2 py-1 rounded-lg border text-xs flex-shrink-0 transition-all ${
                      selected
                        ? 'border-indigo-400 bg-indigo-600/20 text-white'
                        : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-white'
                    }`}
                  >
                    {thumb && (
                      <img
                        src={thumb}
                        alt={AVATAR_ANGLE_LABELS[photo.angle]}
                        className="w-7 h-7 rounded object-cover"
                      />
                    )}
                    <span>{AVATAR_ANGLE_LABELS[photo.angle]}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* Body: Stage + Controls */}
          <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12 overflow-hidden">
            {/* Left Stage */}
            <div className="lg:col-span-8 flex flex-col gap-2.5 p-4 min-h-0 overflow-hidden">
              {/* Synchronized Zoom & Pan Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div
                  role="group"
                  aria-label="Preview zoom controls"
                  className="inline-flex items-center gap-1 rounded-lg bg-slate-900 border border-slate-700/80 p-0.5"
                >
                  <button
                    type="button"
                    aria-label="Zoom out"
                    disabled={zoom <= MIN_ZOOM}
                    onClick={() => updateZoomLevel(zoom - ZOOM_STEP)}
                    className="p-1.5 rounded-md text-slate-300 hover:text-white hover:bg-slate-800 disabled:opacity-40"
                  >
                    <ZoomOut className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>

                  {ZOOM_PRESETS.map(level => {
                    const isActive = Math.abs(zoom - level) < 0.05;
                    return (
                      <button
                        key={level}
                        type="button"
                        aria-pressed={isActive}
                        onClick={() => updateZoomLevel(level)}
                        className={`px-2 py-1 rounded-md text-[11px] font-semibold transition-colors ${
                          isActive
                            ? 'bg-indigo-600 text-white'
                            : 'text-slate-300 hover:text-white hover:bg-slate-800'
                        }`}
                      >
                        {level === 1 ? 'Fit' : `${level}×`}
                      </button>
                    );
                  })}

                  <button
                    type="button"
                    aria-label="Zoom in"
                    disabled={zoom >= MAX_ZOOM}
                    onClick={() => updateZoomLevel(zoom + ZOOM_STEP)}
                    className="p-1.5 rounded-md text-slate-300 hover:text-white hover:bg-slate-800 disabled:opacity-40"
                  >
                    <ZoomIn className="w-3.5 h-3.5" aria-hidden="true" />
                  </button>
                </div>

                <div className="flex items-center gap-2">
                  {zoom > 1 && spotHealActive && (
                    <button
                      type="button"
                      aria-pressed={panMode}
                      title="Temporarily drag the zoomed photo around without placing blemish spots"
                      onClick={() => setPanMode(prev => !prev)}
                      className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium border transition-colors ${
                        panMode
                          ? 'bg-amber-500/20 border-amber-400 text-amber-200'
                          : 'bg-slate-900 border-slate-700 text-slate-300 hover:text-white'
                      }`}
                    >
                      <Hand className="w-3 h-3" aria-hidden="true" />
                      {panMode ? 'Moving Photo (Done)' : 'Move Photo'}
                    </button>
                  )}

                  {(zoom > 1 || pan.x !== 0 || pan.y !== 0) && (
                    <button
                      type="button"
                      onClick={resetView}
                      className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-300 hover:text-white"
                    >
                      <RotateCcw className="w-3 h-3" aria-hidden="true" />
                      Reset View
                    </button>
                  )}
                </div>
              </div>

              {/* Status / Advisory Banners */}
              {(isLoadingPhoto || isDetectingFace) && (
                <div className="flex items-center gap-2 rounded-lg border border-indigo-500/30 bg-indigo-500/10 px-3 py-2 text-xs text-indigo-200">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  <span>
                    {isLoadingPhoto
                      ? 'Loading full-resolution portrait...'
                      : 'Mapping facial landmarks locally (never uploaded)...'}
                  </span>
                </div>
              )}

              {showCropHint && !isDetectingFace && (
                <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                  <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
                  <span>
                    Face is small in frame — subtle sculpt warps are faded out. Upload a closer portrait for best polish.
                  </span>
                </div>
              )}

              {hasFace === false && !isDetectingFace && !loadError && (
                <div className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-slate-300 space-y-2">
                  <div className="flex items-center gap-2">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-400 flex-shrink-0" aria-hidden="true" />
                    <span>
                      No clear face landmarks detected — running skin-tone fallback mode. Eye/teeth/sculpt controls are paused.
                    </span>
                  </div>
                  {hasUnpreviewedLandmarkDiff && (
                    <div className="rounded-md border border-amber-500/30 bg-amber-500/10 px-2.5 py-2 text-amber-200 space-y-1.5">
                      <p>
                        This preset includes eye, teeth, or sculpt changes that cannot be previewed on this photo. Saving preserves your avatar&apos;s existing face settings unless you opt in below.
                      </p>
                      <label className="flex items-center gap-2 cursor-pointer text-amber-100">
                        <input
                          type="checkbox"
                          checked={includeUnpreviewedLandmarkEdits}
                          onChange={e =>
                            setIncludeUnpreviewedLandmarkEdits(e.target.checked)
                          }
                          className="rounded border-amber-400/60 bg-slate-950 text-amber-500 focus:ring-amber-400"
                        />
                        <span>
                          Also apply unpreviewed eye/teeth/sculpt preset values to face photos
                        </span>
                      </label>
                    </div>
                  )}
                </div>
              )}

              {usingFallback2d && (
                <div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
                  <AlertTriangle className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
                  <span>
                    WebGL2 is unavailable on this browser/device — showing original preview only. Saving baked edits requires WebGL2.
                  </span>
                </div>
              )}

              {loadError && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200"
                >
                  <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
                  <span>{loadError}</span>
                </div>
              )}

              {saveError && (
                <div
                  role="alert"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200"
                >
                  <span className="inline-flex items-center gap-2">
                    <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
                    {saveError}
                  </span>
                  {recipeSavePendingRetry && (
                    <button
                      type="button"
                      onClick={() => {
                        void persistRecipeOnly();
                      }}
                      className="px-2.5 py-1 rounded-md bg-red-600 hover:bg-red-500 text-white font-semibold"
                    >
                      Retry Saving Recipe
                    </button>
                  )}
                </div>
              )}

              {saveSuccess && (
                <div
                  role="status"
                  className="flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-200"
                >
                  <Check className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
                  <span>{saveSuccess}</span>
                </div>
              )}

              <div
                className="flex-1 min-h-0 flex flex-col"
                onWheel={handleStageWheel}
                onPointerDown={handleStagePointerDown}
                onPointerMove={handleStagePointerMove}
                onPointerUp={handleStagePointerUp}
                onPointerCancel={handleStagePointerUp}
                onContextMenu={e => {
                  if (zoom > 1) e.preventDefault();
                }}
              >
              <BeforeAfterCompare
                mode={compareMode}
                onModeChange={setCompareMode}
                enableKeyboardShortcuts={open}
                beforeLabel="Original"
                afterLabel="Polished"
                className={`flex-1 min-h-0 ${zoom > 1 && (panMode || !spotHealActive) ? (isPanning ? 'cursor-grabbing' : 'cursor-grab') : ''}`}
                before={
                  activeRawUrl ? (
                    <div
                      className="inline-flex items-center justify-center max-w-full max-h-full"
                      style={mediaTransformStyle}
                    >
                      <img
                        src={activeRawUrl}
                        alt={`${avatar.name} original`}
                        draggable={false}
                        style={mediaBoxStyle}
                        className="w-auto h-auto max-w-full max-h-[62vh] object-contain select-none"
                      />
                    </div>
                  ) : null
                }
                after={
                  <div
                    className="relative inline-flex items-center justify-center max-w-full max-h-full"
                    style={mediaTransformStyle}
                  >
                    {usingFallback2d && activeRawUrl && (
                      <img
                        src={activeRawUrl}
                        alt={`${avatar.name} original preview`}
                        data-testid="beauty-studio-fallback-img"
                        draggable={false}
                        style={mediaBoxStyle}
                        className="w-auto h-auto max-w-full max-h-[62vh] object-contain select-none"
                      />
                    )}
                    <canvas
                      ref={setCanvasEl}
                      data-testid="beauty-studio-canvas"
                      style={mediaBoxStyle}
                      className={`w-auto h-auto max-w-full max-h-[62vh] object-contain ${usingFallback2d ? 'hidden' : 'block'}`}
                    />

                    {/* Canvas-locked Tap-to-Heal overlay (exact 1:1 with pixels at any zoom/pan) */}
                    {isHealInteractive && (
                      <button
                        type="button"
                        data-testid="spot-heal-overlay"
                        aria-label="Click a blemish on the polished preview to heal it"
                        onPointerDown={event => event.stopPropagation()}
                        onClick={handleSpotHealClick}
                        onMouseMove={event => {
                          const pt = getNormalizedCanvasPoint(
                            event.clientX,
                            event.clientY
                          );
                          setBrushCursor(pt);
                        }}
                        onMouseLeave={() => setBrushCursor(null)}
                        className="absolute inset-0 z-10 w-full h-full bg-transparent border-0 p-0 cursor-none focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-emerald-400"
                      >
                        {/* Live hollow brush-size cursor matching shader height-normalized radius */}
                        {brushCursor && (
                          <span
                            aria-hidden="true"
                            className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-white/90 shadow-[0_0_0_1px_rgba(0,0,0,0.6)]"
                            style={{
                              left: `${brushCursor.x * 100}%`,
                              top: `${brushCursor.y * 100}%`,
                              height: `${spotBrushRadius * 200}%`,
                              aspectRatio: '1 / 1',
                            }}
                          />
                        )}
                      </button>
                    )}

                    {/* Spot pins: auto-fade 500ms after click unless user toggles Show Pins */}
                    {activePhotoSpots.map(spot => {
                      const visible =
                        showSpotPins || flashingSpotId === spot.id;
                      if (!visible) return null;
                      return (
                        <span
                          key={spot.id}
                          aria-hidden="true"
                          data-testid="spot-heal-pin"
                          className={`pointer-events-none absolute z-20 -translate-x-1/2 -translate-y-1/2 rounded-full border transition-opacity duration-300 ${
                            showSpotPins
                              ? 'border-emerald-300/90 bg-emerald-400/10'
                              : 'border-white/90 bg-white/10'
                          }`}
                          style={{
                            left: `${spot.x * 100}%`,
                            top: `${spot.y * 100}%`,
                            height: `${spot.radius * 200}%`,
                            aspectRatio: '1 / 1',
                          }}
                        />
                      );
                    })}
                  </div>
                }
              />
              </div>
            </div>

            {/* Right Controls Rail (pb-20 keeps bottom sliders clear of floating widgets) */}
            <aside className="lg:col-span-4 border-t lg:border-t-0 lg:border-l border-slate-800 bg-slate-950/90 p-4 pb-20 overflow-y-auto">
              <BakedControlsTab
                recipe={recipe}
                activePhotoSpotCount={activePhotoSpots.length}
                spotHealActive={spotHealActive}
                showSpotPins={showSpotPins}
                spotBrushRadius={spotBrushRadius}
                onSelectLook={handleSelectLook}
                onMasterIntensityChange={handleMasterIntensityChange}
                onSkinChange={handleSkinChange}
                onEyesTeethChange={handleEyesTeethChange}
                onSculptChange={handleSculptChange}
                onToggleSpotHeal={() => {
                  setSpotHealActive(prev => !prev);
                  setPanMode(false);
                }}
                onToggleShowSpotPins={() => setShowSpotPins(prev => !prev)}
                onSpotBrushRadiusChange={setSpotBrushRadius}
                onUndoSpotHeal={() => {
                  if (!activePhoto) return;
                  const next = undoSpotHeal(recipeRef.current, activePhoto.id);
                  setRecipe(next);
                  engineRef.current?.renderImmediate(next, activePhoto.id);
                }}
                onClearSpotHeals={() => {
                  if (!activePhoto) return;
                  const next = clearSpotHealsForPhoto(
                    recipeRef.current,
                    activePhoto.id
                  );
                  setRecipe(next);
                  engineRef.current?.renderImmediate(next, activePhoto.id);
                  setShowSpotPins(false);
                }}
                onResetAll={() => {
                  const next = createDefaultBakedRecipe('raw_pore_true');
                  setRecipe(next);
                  setSpotHealActive(false);
                  setShowSpotPins(false);
                  if (activePhoto) {
                    engineRef.current?.renderImmediate(next, activePhoto.id);
                  }
                }}
                disabled={
                  isSaving ||
                  isLoadingPhoto ||
                  isDetectingFace ||
                  Boolean(loadError) ||
                  usingFallback2d
                }
                landmarkControlsDisabled={hasFace === false || isDetectingFace}
              />
            </aside>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};
