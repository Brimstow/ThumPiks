import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  AlertTriangle,
  BookmarkCheck,
  Check,
  Download,
  Loader2,
  Sparkles,
  Users,
  X,
} from 'lucide-react';
import {
  BeforeAfterCompare,
  type BeforeAfterMode,
} from '../../../components/ui/BeforeAfterCompare';
import { BeautyWebGLEngine } from '../engine/beauty-webgl-engine';
import { loadCorsSafeImage } from '../engine/image-loader';
import { getErrorMessage } from '../pure/intake';
import {
  addSpotHeal,
  applyLookPreset,
  clearSpotHealsForPhoto,
  createDefaultBakedRecipe,
  DEFAULT_SPOT_RADIUS,
  getSpotHealsForPhoto,
  parseBakedRecipe,
  undoSpotHeal,
} from '../pure/recipe';
import {
  listFaceAvatars,
  updateFaceAvatar,
} from '../services/faceAvatarApi';
import type {
  BakedBeautyEyesTeethControls,
  BakedBeautyRecipe,
  BakedBeautySculptControls,
  BakedBeautySkinControls,
  FaceAvatarRecord,
  StudioLookId,
} from '../types';
import {
  extractMultiFaceLandmarks,
  type DetectedFace,
} from '../workers/face-landmarker-client';
import { BakedControlsTab } from './BakedControlsTab';

const POST_GEN_SPOT_KEY = 'postgen';

export interface FacePolishModalProps {
  open: boolean;
  sourceImageUrl: string | null;
  initialRecipe?: BakedBeautyRecipe | null;
  initialTargetFace?: 'all' | number;
  avatarId?: string | null;
  preserveAlpha?: boolean;
  title?: string;
  onOpenChange: (open: boolean) => void;
  onApply: (result: {
    dataUrl: string;
    recipe: BakedBeautyRecipe;
    targetFace: 'all' | number;
  }) => void;
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Failed to encode polished image'));
      }
    };
    reader.onerror = () => reject(new Error('Failed to read polished image'));
    reader.readAsDataURL(blob);
  });
}

export const FacePolishModal: React.FC<FacePolishModalProps> = ({
  open,
  sourceImageUrl,
  initialRecipe,
  initialTargetFace = 'all',
  avatarId,
  preserveAlpha = false,
  title = 'Face Polish',
  onOpenChange,
  onApply,
}) => {
  const [recipe, setRecipe] = useState<BakedBeautyRecipe>(
    () => initialRecipe ?? createDefaultBakedRecipe()
  );
  const [compareMode, setCompareMode] =
    useState<BeforeAfterMode>('side-by-side');

  const [spotHealActive, setSpotHealActive] = useState(false);
  const [showSpotPins, setShowSpotPins] = useState(false);
  const [spotBrushRadius, setSpotBrushRadius] = useState(DEFAULT_SPOT_RADIUS);

  const [detectedFaces, setDetectedFaces] = useState<DetectedFace[]>([]);
  const [targetFace, setTargetFace] = useState<'all' | number>(
    initialTargetFace
  );

  const [isLoading, setIsLoading] = useState(false);
  const [isDetecting, setIsDetecting] = useState(false);
  const [detectionError, setDetectionError] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [usingFallback2d, setUsingFallback2d] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isApplying, setIsApplying] = useState(false);

  const [avatars, setAvatars] = useState<FaceAvatarRecord[]>([]);
  const [syncAvatarId, setSyncAvatarId] = useState<string>(avatarId ?? '');
  const [isSavingDefault, setIsSavingDefault] = useState(false);
  const [statusMessage, setStatusMessage] = useState<{
    kind: 'success' | 'error';
    text: string;
  } | null>(null);

  const [canvasEl, setCanvasEl] = useState<HTMLCanvasElement | null>(null);
  const engineRef = useRef<BeautyWebGLEngine | null>(null);
  const pendingSourceRef = useRef<{
    bitmap: ImageBitmap;
    blob: Blob;
    faces: DetectedFace[];
  } | null>(null);
  const loadSeqRef = useRef(0);
  const openSessionRef = useRef(0);
  const recipeRef = useRef<BakedBeautyRecipe>(recipe);
  recipeRef.current = recipe;

  const activeSpots = useMemo(
    () => getSpotHealsForPhoto(recipe, POST_GEN_SPOT_KEY),
    [recipe]
  );
  const activeSpotCount = activeSpots.length;

  const selectedAvatar = useMemo(
    () => avatars.find(a => a.id === syncAvatarId) ?? null,
    [avatars, syncAvatarId]
  );

  const applyFacesToEngine = useCallback(
    (
      engine: BeautyWebGLEngine,
      faces: DetectedFace[],
      selection: 'all' | number
    ) => {
      if (faces.length === 0) {
        engine.setMultiFaceLandmarks([], 0);
        return;
      }
      if (selection === 'all') {
        engine.setMultiFaceLandmarks(
          faces.map(f => f.landmarks),
          0
        );
        return;
      }
      const chosen = faces[selection] ?? faces[0];
      engine.setMultiFaceLandmarks([chosen.landmarks], 0);
    },
    []
  );

  useEffect(() => {
    openSessionRef.current += 1;
    if (!open) return;
    setRecipe(initialRecipe ?? createDefaultBakedRecipe());
    setSpotHealActive(false);
    setShowSpotPins(false);
    setStatusMessage(null);
    setLoadError(null);
    setDetectionError(null);
    setUsingFallback2d(false);
    setIsApplying(false);
    setTargetFace(initialTargetFace);
    if (avatarId) setSyncAvatarId(avatarId);

    const controller = new AbortController();
    void Promise.resolve(listFaceAvatars({ signal: controller.signal }))
      .then(list => {
        if (controller.signal.aborted || !Array.isArray(list)) return;
        setAvatars(list);
        if (!avatarId && list.length > 0) {
          const def = list.find(a => a.isDefault) ?? list[0];
          setSyncAvatarId(prev => prev || def.id);
        }
      })
      .catch(() => undefined);
    return () => {
      openSessionRef.current += 1;
      controller.abort();
    };
  }, [open, initialRecipe, initialTargetFace, avatarId]);

  useEffect(() => {
    if (!open || !canvasEl) return;
    const engine = new BeautyWebGLEngine(canvasEl, {
      disableYcbcrFallback: true,
      preserveAlpha,
      onContextFallback: () => setUsingFallback2d(true),
      onContextRestored: () => setUsingFallback2d(false),
    });
    engineRef.current = engine;
    setUsingFallback2d(engine.isUsingFallback());

    const pending = pendingSourceRef.current;
    if (pending) {
      pendingSourceRef.current = null;
      engine.uploadSourceBitmap(pending.bitmap, pending.blob);
      const validSelection =
        typeof initialTargetFace === 'number' &&
        initialTargetFace < pending.faces.length
          ? initialTargetFace
          : 'all';
      applyFacesToEngine(engine, pending.faces, validSelection);
      engine.renderImmediate(recipeRef.current, POST_GEN_SPOT_KEY);
    }

    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, [open, canvasEl, preserveAlpha, initialTargetFace, applyFacesToEngine]);

  useEffect(() => {
    if (!open || !sourceImageUrl) return;
    const seq = loadSeqRef.current + 1;
    loadSeqRef.current = seq;
    const controller = new AbortController();

    setIsLoading(true);
    setIsDetecting(true);
    setLoadError(null);
    setDetectionError(null);
    setDetectedFaces([]);

    void (async () => {
      let loaded: Awaited<ReturnType<typeof loadCorsSafeImage>> | null = null;
      try {
        loaded = await loadCorsSafeImage(sourceImageUrl, {
          maxWorkingDim: 1920,
          maxLandmarkDim: 1280,
          signal: controller.signal,
        });
        if (controller.signal.aborted || loadSeqRef.current !== seq) {
          loaded.dispose();
          return;
        }

        // Run disposable MediaPipe worker BEFORE WebGL2 FBO upload (reclaims WASM heap first)
        let faces: DetectedFace[] = [];
        let workerErr: string | null = null;
        try {
          faces = await extractMultiFaceLandmarks(loaded.landmarkBitmap, {
            mode: 'thumbnail',
            maxFaces: 4,
            minFaceDetectionConfidence: 0.35,
          });
        } catch (err) {
          workerErr = getErrorMessage(
            err,
            'Face detection failed to run. Retry or use Tap-to-Heal.'
          );
          faces = [];
        }
        if (controller.signal.aborted || loadSeqRef.current !== seq) {
          try {
            loaded.workingBitmap.close();
          } catch {
            // ignore
          }
          return;
        }

        const resolvedTarget: 'all' | number =
          typeof initialTargetFace === 'number' &&
          initialTargetFace >= 0 &&
          initialTargetFace < faces.length
            ? initialTargetFace
            : 'all';
        setDetectionError(workerErr);
        setDetectedFaces(faces);
        setTargetFace(resolvedTarget);
        setIsDetecting(false);

        const engine = engineRef.current;
        if (engine) {
          engine.uploadSourceBitmap(loaded.workingBitmap, loaded.sourceBlob);
          applyFacesToEngine(engine, faces, resolvedTarget);
          engine.renderImmediate(recipeRef.current, POST_GEN_SPOT_KEY);
        } else {
          pendingSourceRef.current?.bitmap.close();
          pendingSourceRef.current = {
            bitmap: loaded.workingBitmap,
            blob: loaded.sourceBlob,
            faces,
          };
        }
      } catch (err) {
        if (controller.signal.aborted || loadSeqRef.current !== seq) return;
        loaded?.dispose();
        setLoadError(
          getErrorMessage(err, 'Could not load thumbnail for face polish.')
        );
      } finally {
        if (loadSeqRef.current === seq) {
          setIsLoading(false);
          setIsDetecting(false);
        }
      }
    })();

    return () => {
      loadSeqRef.current += 1;
      controller.abort();
      if (pendingSourceRef.current) {
        try {
          pendingSourceRef.current.bitmap.close();
        } catch {
          // ignore
        }
        pendingSourceRef.current = null;
      }
    };
  }, [open, sourceImageUrl, retryNonce, initialTargetFace, applyFacesToEngine]);

  useEffect(() => {
    const engine = engineRef.current;
    if (!open || !engine || usingFallback2d) return;
    applyFacesToEngine(engine, detectedFaces, targetFace);
    engine.scheduleRender(recipeRef.current, POST_GEN_SPOT_KEY);
  }, [open, detectedFaces, targetFace, usingFallback2d, applyFacesToEngine]);

  useEffect(() => {
    const engine = engineRef.current;
    if (!open || !engine || usingFallback2d) return;
    engine.scheduleRender(recipe, POST_GEN_SPOT_KEY);
  }, [open, recipe, usingFallback2d]);

  const handleSelectLook = (lookId: StudioLookId) => {
    setRecipe(prev => applyLookPreset(prev, lookId));
  };

  const handleSkinChange = <K extends keyof BakedBeautySkinControls>(
    key: K,
    value: BakedBeautySkinControls[K]
  ) => {
    setRecipe(prev => ({ ...prev, skin: { ...prev.skin, [key]: value } }));
  };

  const handleEyesTeethChange = <K extends keyof BakedBeautyEyesTeethControls>(
    key: K,
    value: BakedBeautyEyesTeethControls[K]
  ) => {
    setRecipe(prev => ({
      ...prev,
      eyesAndTeeth: { ...prev.eyesAndTeeth, [key]: value },
    }));
  };

  const handleSculptChange = <K extends keyof BakedBeautySculptControls>(
    key: K,
    value: BakedBeautySculptControls[K]
  ) => {
    setRecipe(prev => ({
      ...prev,
      sculpt: { ...prev.sculpt, [key]: value },
    }));
  };

  const handleLoadAvatarDefault = () => {
    if (!selectedAvatar) return;
    const raw = selectedAvatar.postGenRecipeJson;
    if (!raw || Object.keys(raw).length === 0) {
      setStatusMessage({
        kind: 'error',
        text: `${selectedAvatar.name} has no saved default polish yet.`,
      });
      return;
    }
    const parsed = parseBakedRecipe(raw);
    setRecipe(prev => ({
      ...parsed,
      spotHealsByPhotoId: prev.spotHealsByPhotoId,
    }));
    setStatusMessage({
      kind: 'success',
      text: `Loaded default polish from ${selectedAvatar.name}.`,
    });
  };

  const handleSaveAvatarDefault = async () => {
    if (!selectedAvatar || isSavingDefault) return;
    setIsSavingDefault(true);
    setStatusMessage(null);
    try {
      const sanitizedRecipe: BakedBeautyRecipe = {
        ...recipe,
        spotHealsByPhotoId: {},
      };
      const updated = await updateFaceAvatar(selectedAvatar.id, {
        postGenRecipeJson: sanitizedRecipe as unknown as Record<string, unknown>,
      });
      setAvatars(prev => prev.map(a => (a.id === updated.id ? updated : a)));
      setStatusMessage({
        kind: 'success',
        text: `Saved polish defaults to ${updated.name}.`,
      });
    } catch (err) {
      setStatusMessage({
        kind: 'error',
        text: getErrorMessage(err, 'Could not save polish defaults.'),
      });
    } finally {
      setIsSavingDefault(false);
    }
  };

  const handleApply = async () => {
    const engine = engineRef.current;
    if (!engine || usingFallback2d || isApplying) return;
    const sessionId = openSessionRef.current;
    setIsApplying(true);
    setStatusMessage(null);
    try {
      const blob = await engine.exportBakeBlob(recipe, POST_GEN_SPOT_KEY, {
        mimeType: preserveAlpha ? 'image/png' : 'image/jpeg',
        quality: 0.95,
      });
      const dataUrl = await blobToDataUrl(blob);
      if (openSessionRef.current !== sessionId) return;
      onApply({ dataUrl, recipe, targetFace });
      onOpenChange(false);
    } catch (err) {
      if (openSessionRef.current !== sessionId) return;
      setStatusMessage({
        kind: 'error',
        text: getErrorMessage(err, 'Failed to apply face polish.'),
      });
    } finally {
      if (openSessionRef.current === sessionId) {
        setIsApplying(false);
      }
    }
  };

  const handleCanvasTap = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!spotHealActive || usingFallback2d || !canvasEl) return;
    const rect = canvasEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const rawX = (e.clientX - rect.left) / rect.width;
    const rawY = (e.clientY - rect.top) / rect.height;
    if (rawX < 0 || rawX > 1 || rawY < 0 || rawY > 1) return;
    const id =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `spot-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setRecipe(prev =>
      addSpotHeal(prev, POST_GEN_SPOT_KEY, {
        id,
        x: rawX,
        y: rawY,
        radius: spotBrushRadius,
      })
    );
  };

  const noFaceDetected =
    !isLoading &&
    !isDetecting &&
    !loadError &&
    !detectionError &&
    detectedFaces.length === 0;
  const faceSlidersDisabled = noFaceDetected || Boolean(detectionError);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[170] bg-black/80 backdrop-blur-sm" />
        <Dialog.Content className="fixed inset-2 sm:inset-6 z-[170] flex flex-col rounded-2xl border border-slate-700 bg-slate-950 text-slate-100 shadow-2xl overflow-hidden focus:outline-none">
          {/* Header */}
          <div className="shrink-0 flex items-center justify-between gap-3 px-4 sm:px-5 py-3 border-b border-slate-800 bg-slate-900/90">
            <div className="min-w-0">
              <Dialog.Title className="flex items-center gap-2 text-base font-semibold text-white">
                <Sparkles className="w-4 h-4 text-indigo-400" aria-hidden="true" />
                {title}
                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                  0 cr · Live
                </span>
              </Dialog.Title>
              <Dialog.Description className="text-xs text-slate-400 mt-0.5">
                Non-destructive polish — text and logo layers stay untouched.
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close face polish"
                className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </Dialog.Close>
          </div>

          {/* Body */}
          <div className="flex-1 min-h-0 flex flex-col lg:flex-row overflow-y-auto lg:overflow-hidden">
            {/* Preview column */}
            <div className="min-h-[260px] lg:flex-1 lg:min-h-0 flex flex-col p-3 sm:p-4 gap-3 bg-slate-950 lg:overflow-y-auto">
              {/* Multi-face selector pills */}
              {detectedFaces.length > 1 && (
                <div
                  className="flex items-center flex-wrap gap-1.5"
                  role="group"
                  aria-label="Target face selection"
                >
                  <span className="inline-flex items-center gap-1 text-[11px] text-slate-400 mr-1">
                    <Users className="w-3.5 h-3.5" aria-hidden="true" />
                    Target:
                  </span>
                  <button
                    type="button"
                    aria-pressed={targetFace === 'all'}
                    onClick={() => setTargetFace('all')}
                    className={`px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors ${
                      targetFace === 'all'
                        ? 'bg-indigo-600 border-indigo-400 text-white'
                        : 'bg-slate-900 border-slate-700 text-slate-300 hover:border-slate-500'
                    }`}
                  >
                    All Faces ({detectedFaces.length})
                  </button>
                  {detectedFaces.map((_face, idx) => (
                    <button
                      key={`face-target-${idx}`}
                      type="button"
                      aria-pressed={targetFace === idx}
                      onClick={() => setTargetFace(idx)}
                      className={`px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors ${
                        targetFace === idx
                          ? 'bg-indigo-600 border-indigo-400 text-white'
                          : 'bg-slate-900 border-slate-700 text-slate-300 hover:border-slate-500'
                      }`}
                    >
                      Face {idx + 1}
                    </button>
                  ))}
                </div>
              )}

              {detectionError && (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-2 rounded-xl border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200"
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <AlertCircle className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
                    <span className="truncate">{detectionError}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => setRetryNonce(n => n + 1)}
                    className="shrink-0 px-2.5 py-1 rounded-lg bg-red-500/20 hover:bg-red-500/30 border border-red-400/40 text-red-100 font-medium"
                  >
                    Retry Detection
                  </button>
                </div>
              )}

              {noFaceDetected && (
                <div
                  role="status"
                  className="flex items-center gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
                >
                  <AlertTriangle className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
                  <span>
                    No face detected in this thumbnail — face-only sliders are disabled to protect backgrounds and text. You can still use Tap-to-Heal spot touch-up.
                  </span>
                </div>
              )}

              {loadError && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200"
                >
                  <AlertCircle className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
                  <span>{loadError}</span>
                </div>
              )}

              {usingFallback2d && (
                <div
                  role="status"
                  className="flex items-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
                >
                  <AlertTriangle className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
                  <span>
                    WebGL2 is unavailable on this browser/device — live polish and Apply are disabled.
                  </span>
                </div>
              )}

              <div className="relative flex-1 min-h-[260px] flex items-center justify-center">
                {sourceImageUrl && (
                  <BeforeAfterCompare
                    mode={compareMode}
                    onModeChange={setCompareMode}
                    before={
                      <img
                        src={sourceImageUrl}
                        alt="Original thumbnail"
                        className="max-h-full max-w-full object-contain select-none"
                        draggable={false}
                      />
                    }
                    after={
                      usingFallback2d ? (
                        <img
                          src={sourceImageUrl}
                          alt="Thumbnail preview (WebGL2 unavailable)"
                          className="max-h-full max-w-full object-contain select-none"
                          draggable={false}
                        />
                      ) : (
                        <div
                          className={`relative inline-flex items-center justify-center max-h-full max-w-full ${
                            spotHealActive ? 'cursor-crosshair' : ''
                          }`}
                          onClick={handleCanvasTap}
                          role="presentation"
                        >
                          <canvas
                            ref={setCanvasEl}
                            className="block max-h-full max-w-full object-contain"
                          />
                          {showSpotPins && activeSpots.length > 0 && (
                            <div
                              className="pointer-events-none absolute inset-0"
                              aria-label="Spot heal pins"
                            >
                              {activeSpots.map((spot, idx) => (
                                <span
                                  key={spot.id}
                                  data-testid={`spot-pin-${idx}`}
                                  style={{
                                    left: `${spot.x * 100}%`,
                                    top: `${spot.y * 100}%`,
                                  }}
                                  className="absolute -translate-x-1/2 -translate-y-1/2 w-3.5 h-3.5 rounded-full border-2 border-emerald-400 bg-emerald-400/25 shadow"
                                />
                              ))}
                            </div>
                          )}
                        </div>
                      )
                    }
                  />
                )}
                {(isLoading || isDetecting) && (
                  <div className="absolute inset-0 flex items-center justify-center bg-slate-950/60 rounded-xl">
                    <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-900 border border-slate-700 text-xs text-slate-200">
                      <Loader2 className="w-4 h-4 animate-spin text-indigo-400" aria-hidden="true" />
                      {isDetecting ? 'Detecting faces…' : 'Loading thumbnail…'}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Controls column */}
            <aside className="w-full lg:w-80 xl:w-96 border-t lg:border-t-0 lg:border-l border-slate-800 bg-slate-900/50 p-4 lg:overflow-y-auto shrink-0 space-y-4">
              <BakedControlsTab
                recipe={recipe}
                activePhotoSpotCount={activeSpotCount}
                spotHealActive={spotHealActive}
                showSpotPins={showSpotPins}
                spotBrushRadius={spotBrushRadius}
                disabled={usingFallback2d || isLoading}
                faceSlidersDisabled={faceSlidersDisabled}
                onSelectLook={handleSelectLook}
                onMasterIntensityChange={val =>
                  setRecipe(prev => ({ ...prev, masterIntensity: val }))
                }
                onSkinChange={handleSkinChange}
                onEyesTeethChange={handleEyesTeethChange}
                onSculptChange={handleSculptChange}
                onToggleSpotHeal={() => setSpotHealActive(v => !v)}
                onToggleShowSpotPins={() => setShowSpotPins(v => !v)}
                onSpotBrushRadiusChange={setSpotBrushRadius}
                onUndoSpotHeal={() =>
                  setRecipe(prev => undoSpotHeal(prev, POST_GEN_SPOT_KEY))
                }
                onClearSpotHeals={() =>
                  setRecipe(prev =>
                    clearSpotHealsForPhoto(prev, POST_GEN_SPOT_KEY)
                  )
                }
                onResetAll={() => setRecipe(createDefaultBakedRecipe())}
              />

              {/* Avatar Default Sync (postGenRecipeJson) */}
              {avatars.length > 0 && (
                <div className="pt-3 border-t border-slate-800 space-y-2">
                  <label
                    htmlFor="face-polish-avatar-sync"
                    className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400"
                  >
                    Avatar Polish Default
                  </label>
                  <select
                    id="face-polish-avatar-sync"
                    value={syncAvatarId}
                    onChange={e => setSyncAvatarId(e.target.value)}
                    className="w-full px-2.5 py-1.5 rounded-lg text-xs bg-slate-900 border border-slate-700 text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  >
                    {avatars.map(av => (
                      <option key={av.id} value={av.id}>
                        {av.name}
                      </option>
                    ))}
                  </select>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={!selectedAvatar || noFaceDetected}
                      onClick={handleLoadAvatarDefault}
                      className="flex-1 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-medium bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-200 disabled:opacity-40"
                    >
                      <Download className="w-3.5 h-3.5" aria-hidden="true" />
                      Load Default
                    </button>
                    <button
                      type="button"
                      disabled={!selectedAvatar || isSavingDefault || noFaceDetected}
                      onClick={() => void handleSaveAvatarDefault()}
                      className="flex-1 inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-medium bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-400/40 text-indigo-200 disabled:opacity-40"
                    >
                      {isSavingDefault ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <BookmarkCheck className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                      Save as Avatar Default
                    </button>
                  </div>
                </div>
              )}

              {statusMessage && (
                <div
                  role={statusMessage.kind === 'error' ? 'alert' : 'status'}
                  className={`flex items-center gap-2 rounded-lg px-3 py-2 text-xs border ${
                    statusMessage.kind === 'error'
                      ? 'bg-red-500/10 border-red-500/40 text-red-200'
                      : 'bg-emerald-500/10 border-emerald-500/35 text-emerald-200'
                  }`}
                >
                  {statusMessage.kind === 'error' ? (
                    <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
                  ) : (
                    <Check className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
                  )}
                  <span>{statusMessage.text}</span>
                </div>
              )}
            </aside>
          </div>

          {/* Footer */}
          <div className="shrink-0 flex items-center justify-end gap-2 px-4 sm:px-5 py-3 border-t border-slate-800 bg-slate-900/80">
            <Dialog.Close asChild>
              <button
                type="button"
                disabled={isApplying}
                className="px-3.5 py-2 rounded-xl text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 transition-colors"
              >
                Cancel
              </button>
            </Dialog.Close>
            <button
              type="button"
              disabled={
                isApplying ||
                isLoading ||
                isDetecting ||
                usingFallback2d ||
                Boolean(loadError)
              }
              onClick={() => void handleApply()}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors disabled:opacity-50"
            >
              {isApplying ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <Check className="w-3.5 h-3.5" aria-hidden="true" />
              )}
              Apply Polish
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

export default FacePolishModal;
