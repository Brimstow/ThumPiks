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
  getPostGenPolishJob,
  listFaceAvatars,
  startPostGenPolish,
  updateFaceAvatar,
} from '../services/faceAvatarApi';
import type {
  BakedBeautyEyesTeethControls,
  BakedBeautyRecipe,
  BakedBeautySculptControls,
  BakedBeautySkinControls,
  ExpressionPackTier,
  FaceAvatarRecord,
  PostGenPassType,
  PostGenPolishJobRecord,
  StudioLookId,
} from '../types';
import {
  extractMultiFaceLandmarks,
  type DetectedFace,
} from '../workers/face-landmarker-client';
import { AiStudioPassesPanel } from './AiStudioPassesPanel';
import { BakedControlsTab } from './BakedControlsTab';

const POST_GEN_SPOT_KEY = 'postgen';
const POLL_INTERVAL_MS = 1500;
const MAX_POLL_DURATION_MS = 5 * 60_000;
const MAX_CONSECUTIVE_POLL_ERRORS = 3;

type PolishModalTab = 'live' | 'ai';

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
    appliedAiPassUrl?: string | null;
  }) => void;
}

function resolveTargetFace(
  desired: 'all' | number,
  faceCount: number
): 'all' | number {
  return typeof desired === 'number' && desired >= 0 && desired < faceCount
    ? desired
    : 'all';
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
  const [activeTab, setActiveTab] = useState<PolishModalTab>('live');
  const [aiTier, setAiTier] = useState<ExpressionPackTier>('pro');
  const [aiPassResultUrl, setAiPassResultUrl] = useState<string | null>(null);
  const [selectedExprPhotoId, setSelectedExprPhotoId] = useState<string | null>(
    null
  );
  const [activeAiJob, setActiveAiJob] =
    useState<PostGenPolishJobRecord | null>(null);
  const [aiElapsedSeconds, setAiElapsedSeconds] = useState(0);
  const [isStartingAi, setIsStartingAi] = useState(false);
  const [isPollingAi, setIsPollingAi] = useState(false);
  const [resumableAiJobId, setResumableAiJobId] = useState<string | null>(null);
  const [pendingAiConflict, setPendingAiConflict] = useState<{
    resultUrl: string;
    recipeSnapshot: BakedBeautyRecipe | null;
    targetFaceSnapshot: 'all' | number;
  } | null>(null);
  const isStartingAiRef = useRef(false);
  const prevOpenRef = useRef(false);
  const preAiSnapshotRef = useRef<{
    recipe: BakedBeautyRecipe;
    targetFace: 'all' | number;
  } | null>(null);
  const recipeVersionRef = useRef(0);
  const startAbortRef = useRef<AbortController | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const elapsedTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const effectiveSourceUrl = aiPassResultUrl ?? sourceImageUrl;

  const [spotHealActive, setSpotHealActive] = useState(false);
  const [showSpotPins, setShowSpotPins] = useState(false);
  const [spotBrushRadius, setSpotBrushRadius] = useState(DEFAULT_SPOT_RADIUS);

  const [detectedFaces, setDetectedFaces] = useState<DetectedFace[]>([]);
  const [desiredTargetFace, setDesiredTargetFace] = useState<'all' | number>(
    initialTargetFace
  );
  const targetFace = resolveTargetFace(desiredTargetFace, detectedFaces.length);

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
  const desiredTargetFaceRef = useRef<'all' | number>(desiredTargetFace);
  desiredTargetFaceRef.current = desiredTargetFace;
  const resumableMetaRef = useRef<{
    jobId: string;
    recipeSnapshot: BakedBeautyRecipe | null;
    targetFaceSnapshot: 'all' | number;
    hadLiveRetouchEdits: boolean;
    submittedRecipeVersion: number;
  } | null>(null);
  const recipeRef = useRef<BakedBeautyRecipe>(recipe);
  recipeRef.current = recipe;

  const updateUserRecipe = useCallback(
    (
      updater:
        | BakedBeautyRecipe
        | ((prev: BakedBeautyRecipe) => BakedBeautyRecipe)
    ) => {
      recipeVersionRef.current += 1;
      setRecipe(updater);
    },
    []
  );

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

  const stopAiPolling = useCallback(() => {
    setIsPollingAi(false);
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (elapsedTimerRef.current !== null) {
      clearInterval(elapsedTimerRef.current);
      elapsedTimerRef.current = null;
    }
    if (pollAbortRef.current) {
      pollAbortRef.current.abort();
      pollAbortRef.current = null;
    }
  }, []);

  const handleSelectAvatarId = useCallback((id: string) => {
    setSyncAvatarId(id);
    setSelectedExprPhotoId(null);
  }, []);

  const initialRecipeRef = useRef(initialRecipe);
  initialRecipeRef.current = initialRecipe;
  const initialTargetFaceRef = useRef(initialTargetFace);
  initialTargetFaceRef.current = initialTargetFace;
  const avatarIdRef = useRef(avatarId);
  avatarIdRef.current = avatarId;

  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open) {
      openSessionRef.current += 1;
      isStartingAiRef.current = false;
      setIsStartingAi(false);
      preAiSnapshotRef.current = null;
      resumableMetaRef.current = null;
      stopAiPolling();
      setAiPassResultUrl(null);
      setActiveAiJob(null);
      setResumableAiJobId(null);
      setPendingAiConflict(null);
      setAiElapsedSeconds(0);
      if (!avatarIdRef.current) {
        setSyncAvatarId('');
      }
      return;
    }
    // Only reset session state on real false -> true open transitions so parent re-renders
    // (e.g. window focus listeners) never cancel active AI pass polling or wipe unsaved edits.
    if (wasOpen) {
      return;
    }
    openSessionRef.current += 1;
    isStartingAiRef.current = false;
    setIsStartingAi(false);
    preAiSnapshotRef.current = null;
    resumableMetaRef.current = null;
    recipeVersionRef.current = 0;
    setRecipe(initialRecipeRef.current ?? createDefaultBakedRecipe());
    setActiveTab('live');
    setAiPassResultUrl(null);
    setActiveAiJob(null);
    setResumableAiJobId(null);
    setPendingAiConflict(null);
    setAiElapsedSeconds(0);
    setSelectedExprPhotoId(null);
    setSpotHealActive(false);
    setShowSpotPins(false);
    setStatusMessage(null);
    setLoadError(null);
    setDetectionError(null);
    setUsingFallback2d(false);
    setIsApplying(false);
    setDesiredTargetFace(initialTargetFaceRef.current);
    const propAvatarId = avatarIdRef.current;
    setSyncAvatarId(propAvatarId ?? '');

    const controller = new AbortController();
    void Promise.resolve(listFaceAvatars({ signal: controller.signal }))
      .then(list => {
        if (controller.signal.aborted || !Array.isArray(list)) return;
        setAvatars(list);
        if (list.length === 0) {
          setSyncAvatarId('');
          return;
        }
        const def = list.find(a => a.isDefault) ?? list[0];
        if (propAvatarId && list.some(a => a.id === propAvatarId)) {
          setSyncAvatarId(propAvatarId);
        } else {
          setSyncAvatarId(prev =>
            prev && list.some(a => a.id === prev) ? prev : def.id
          );
        }
      })
      .catch(() => undefined);
    return () => {
      controller.abort();
    };
  }, [open, stopAiPolling]);

  useEffect(() => {
    return () => {
      openSessionRef.current += 1;
      if (startAbortRef.current) {
        startAbortRef.current.abort();
        startAbortRef.current = null;
      }
      stopAiPolling();
    };
  }, [stopAiPolling]);

  useEffect(() => {
    openSessionRef.current += 1;
    preAiSnapshotRef.current = null;
    resumableMetaRef.current = null;
    setPendingAiConflict(null);
    setAiPassResultUrl(null);
    setActiveAiJob(null);
    setResumableAiJobId(null);
    isStartingAiRef.current = false;
    setIsStartingAi(false);
    stopAiPolling();
  }, [sourceImageUrl, stopAiPolling]);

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
      const validSelection = resolveTargetFace(
        desiredTargetFaceRef.current,
        pending.faces.length
      );
      applyFacesToEngine(engine, pending.faces, validSelection);
      engine.renderImmediate(recipeRef.current, POST_GEN_SPOT_KEY);
    }

    return () => {
      engine.dispose();
      engineRef.current = null;
    };
  }, [open, canvasEl, preserveAlpha, applyFacesToEngine]);

  useEffect(() => {
    if (!open || !effectiveSourceUrl) return;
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
        loaded = await loadCorsSafeImage(effectiveSourceUrl, {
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

        const resolvedTarget = resolveTargetFace(
          desiredTargetFaceRef.current,
          faces.length
        );
        setDetectionError(workerErr);
        setDetectedFaces(faces);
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
  }, [open, effectiveSourceUrl, retryNonce, applyFacesToEngine]);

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
    updateUserRecipe(prev => applyLookPreset(prev, lookId));
  };

  const handleSkinChange = <K extends keyof BakedBeautySkinControls>(
    key: K,
    value: BakedBeautySkinControls[K]
  ) => {
    updateUserRecipe(prev => ({ ...prev, skin: { ...prev.skin, [key]: value } }));
  };

  const handleEyesTeethChange = <K extends keyof BakedBeautyEyesTeethControls>(
    key: K,
    value: BakedBeautyEyesTeethControls[K]
  ) => {
    updateUserRecipe(prev => ({
      ...prev,
      eyesAndTeeth: { ...prev.eyesAndTeeth, [key]: value },
    }));
  };

  const handleSculptChange = <K extends keyof BakedBeautySculptControls>(
    key: K,
    value: BakedBeautySculptControls[K]
  ) => {
    updateUserRecipe(prev => ({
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
    updateUserRecipe(prev => ({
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

  const startPollingJob = useCallback(
    (
      jobId: string,
      sessionId: number,
      recipeSnapshot: BakedBeautyRecipe | null,
      hadLiveRetouchEdits: boolean,
      targetFaceSnapshot: 'all' | number,
      submittedRecipeVersion: number
    ) => {
      stopAiPolling();
      const controller = new AbortController();
      pollAbortRef.current = controller;
      resumableMetaRef.current = {
        jobId,
        recipeSnapshot,
        targetFaceSnapshot,
        hadLiveRetouchEdits,
        submittedRecipeVersion,
      };
      setResumableAiJobId(null);
      setIsPollingAi(true);
      setAiElapsedSeconds(0);

      const startedAt = Date.now();
      let consecutiveErrors = 0;
      elapsedTimerRef.current = setInterval(() => {
        setAiElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
      }, 1000);

      const pollOnce = async () => {
        if (controller.signal.aborted || openSessionRef.current !== sessionId) {
          return;
        }
        if (Date.now() - startedAt > MAX_POLL_DURATION_MS) {
          stopAiPolling();
          setResumableAiJobId(jobId);
          setStatusMessage({
            kind: 'error',
            text: 'This pass is still running on the server. Click Check Status to resume — credits only refund if it fails.',
          });
          return;
        }
        try {
          const latest = await getPostGenPolishJob(jobId, {
            signal: controller.signal,
          });
          if (
            controller.signal.aborted ||
            openSessionRef.current !== sessionId
          ) {
            return;
          }
          consecutiveErrors = 0;
          setActiveAiJob(latest);
          if (latest.status === 'completed' && latest.resultUrl) {
            stopAiPolling();
            resumableMetaRef.current = null;
            setResumableAiJobId(null);
            const editedSinceSubmit =
              hadLiveRetouchEdits &&
              recipeVersionRef.current !== submittedRecipeVersion;
            if (editedSinceSubmit) {
              setPendingAiConflict({
                resultUrl: latest.resultUrl,
                recipeSnapshot,
                targetFaceSnapshot,
              });
              setStatusMessage({
                kind: 'success',
                text: 'AI Studio Pass is ready — apply it or keep your newer Live Retouch edits.',
              });
              return;
            }
            if (!preAiSnapshotRef.current && recipeSnapshot) {
              preAiSnapshotRef.current = {
                recipe: recipeSnapshot,
                targetFace: targetFaceSnapshot,
              };
            }
            if (hadLiveRetouchEdits) {
              recipeVersionRef.current += 1;
              setRecipe(createDefaultBakedRecipe());
            }
            setAiPassResultUrl(latest.resultUrl);
            setStatusMessage({
              kind: 'success',
              text: 'AI Studio Pass complete — inspect Before/After and click Apply Polish to keep it.',
            });
            return;
          }
          if (latest.status === 'failed') {
            stopAiPolling();
            resumableMetaRef.current = null;
            setResumableAiJobId(null);
            setStatusMessage({
              kind: 'error',
              text:
                latest.errorMessage ||
                'AI Studio Pass failed. Reserved credits have been refunded.',
            });
            return;
          }
          pollTimerRef.current = setTimeout(() => {
            void pollOnce();
          }, POLL_INTERVAL_MS);
        } catch (pollErr) {
          if (
            controller.signal.aborted ||
            openSessionRef.current !== sessionId
          ) {
            return;
          }
          consecutiveErrors += 1;
          if (consecutiveErrors < MAX_CONSECUTIVE_POLL_ERRORS) {
            pollTimerRef.current = setTimeout(() => {
              void pollOnce();
            }, POLL_INTERVAL_MS * 2);
            return;
          }
          stopAiPolling();
          setResumableAiJobId(jobId);
          setStatusMessage({
            kind: 'error',
            text: getErrorMessage(
              pollErr,
              'Connection interrupted while checking pass status. Click Check Status to resume.'
            ),
          });
        }
      };

      pollTimerRef.current = setTimeout(() => {
        void pollOnce();
      }, POLL_INTERVAL_MS);
    },
    [stopAiPolling]
  );

  const handleRunAiPass = async (passType: PostGenPassType) => {
    if (
      !effectiveSourceUrl ||
      isApplying ||
      isStartingAiRef.current ||
      usingFallback2d ||
      resumableAiJobId ||
      pendingAiConflict
    ) {
      return;
    }
    const sessionId = openSessionRef.current;
    isStartingAiRef.current = true;
    setIsStartingAi(true);
    setActiveAiJob(null);
    setPendingAiConflict(null);
    stopAiPolling();
    setStatusMessage(null);

    let faceBox:
      | { x: number; y: number; width: number; height: number }
      | undefined;
    if (passType !== 'relight') {
      if (detectedFaces.length > 1 && targetFace === 'all') {
        isStartingAiRef.current = false;
        setIsStartingAi(false);
        setStatusMessage({
          kind: 'error',
          text: 'Select a single face (Face 1, Face 2…) above for face-crop AI passes.',
        });
        return;
      }
      const targetIdx = typeof targetFace === 'number' ? targetFace : 0;
      const chosenFace = detectedFaces[targetIdx] ?? detectedFaces[0];
      if (!chosenFace) {
        isStartingAiRef.current = false;
        setIsStartingAi(false);
        setStatusMessage({
          kind: 'error',
          text: 'No face detected for this pass. Try Match Scene Lighting instead.',
        });
        return;
      }
      faceBox = {
        x: chosenFace.bbox.x,
        y: chosenFace.bbox.y,
        width: chosenFace.bbox.width,
        height: chosenFace.bbox.height,
      };
    }

    if (passType === 'expression_swap') {
      if (!syncAvatarId || !selectedExprPhotoId) {
        isStartingAiRef.current = false;
        setIsStartingAi(false);
        setStatusMessage({
          kind: 'error',
          text: 'Select an avatar and expression reference photo first.',
        });
        return;
      }
    }

    const startController = new AbortController();
    startAbortRef.current = startController;
    const recipeSnapshot = recipeRef.current;
    const targetFaceSnapshot = desiredTargetFaceRef.current;
    const submittedRecipeVersion = recipeVersionRef.current;

    try {
      const hasLiveRetouchEdits =
        activeSpotCount > 0 ||
        (recipeSnapshot.masterIntensity > 0 &&
          (Object.values(recipeSnapshot.skin).some(v => v !== 0) ||
            Object.values(recipeSnapshot.eyesAndTeeth).some(v => v !== 0) ||
            Object.values(recipeSnapshot.sculpt).some(v => v !== 0)));
      const isCleanHttps =
        effectiveSourceUrl.startsWith('https://') && !hasLiveRetouchEdits;
      let sourcePayload = effectiveSourceUrl;
      if (!isCleanHttps) {
        const engine = engineRef.current;
        if (!engine || usingFallback2d) {
          throw new Error('Canvas is unavailable to encode this image.');
        }
        const blob = await engine.exportBakeBlob(
          recipeSnapshot,
          POST_GEN_SPOT_KEY,
          {
            mimeType: preserveAlpha ? 'image/png' : 'image/jpeg',
            quality: 0.92,
          }
        );
        sourcePayload = await blobToDataUrl(blob);
      }

      if (startController.signal.aborted || openSessionRef.current !== sessionId) {
        return;
      }

      const idempotencyKey =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID()
          : `polish-${Date.now()}-${Math.random().toString(36).slice(2)}`;

      const job = await startPostGenPolish(
        {
          sourceImage: sourcePayload,
          passType,
          tier: aiTier,
          preserveAlpha,
          ...(faceBox ? { faceBox } : {}),
          ...(passType === 'expression_swap'
            ? {
                avatarId: syncAvatarId,
                expressionPhotoId: selectedExprPhotoId ?? undefined,
              }
            : {}),
        },
        idempotencyKey,
        { signal: startController.signal }
      );

      if (startController.signal.aborted || openSessionRef.current !== sessionId) {
        return;
      }

      setActiveAiJob(job);
      startPollingJob(
        job.id,
        sessionId,
        recipeSnapshot,
        hasLiveRetouchEdits,
        targetFaceSnapshot,
        submittedRecipeVersion
      );
    } catch (err) {
      if (startController.signal.aborted || openSessionRef.current !== sessionId) {
        return;
      }
      stopAiPolling();
      setActiveAiJob(null);
      setStatusMessage({
        kind: 'error',
        text: getErrorMessage(err, 'Could not start AI Studio Pass.'),
      });
    } finally {
      if (startAbortRef.current === startController) {
        startAbortRef.current = null;
      }
      if (openSessionRef.current === sessionId) {
        isStartingAiRef.current = false;
        setIsStartingAi(false);
      }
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
      onApply({
        dataUrl,
        recipe,
        targetFace,
        appliedAiPassUrl: aiPassResultUrl,
      });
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
    updateUserRecipe(prev =>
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
                    onClick={() => setDesiredTargetFace('all')}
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
                      onClick={() => setDesiredTargetFace(idx)}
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
              {/* 2-tab switcher */}
              <div
                role="tablist"
                aria-label="Face polish mode"
                className="grid grid-cols-2 gap-1 p-1 rounded-xl bg-slate-950 border border-slate-800"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'live'}
                  onClick={() => setActiveTab('live')}
                  className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold transition-colors ${
                    activeTab === 'live'
                      ? 'bg-slate-800 text-white shadow-sm'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Live Retouch · 0 cr
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'ai'}
                  onClick={() => setActiveTab('ai')}
                  className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold transition-colors ${
                    activeTab === 'ai'
                      ? 'bg-indigo-600 text-white shadow-sm'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  AI Studio Passes
                </button>
              </div>

              {pendingAiConflict && (
                <div
                  role="alert"
                  className="rounded-xl border border-amber-500/40 bg-amber-500/10 p-3 space-y-2 text-xs text-amber-100"
                >
                  <div className="flex items-start gap-2">
                    <AlertTriangle
                      className="w-4 h-4 flex-shrink-0 mt-0.5 text-amber-300"
                      aria-hidden="true"
                    />
                    <p className="leading-snug">
                      Your AI Studio Pass finished while you edited Live Retouch. Applying it resets live sliders to avoid doubling baked edits.
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        if (!preAiSnapshotRef.current) {
                          preAiSnapshotRef.current = {
                            recipe:
                              pendingAiConflict.recipeSnapshot ??
                              recipeRef.current,
                            targetFace: pendingAiConflict.targetFaceSnapshot,
                          };
                        }
                        recipeVersionRef.current += 1;
                        setRecipe(createDefaultBakedRecipe());
                        setAiPassResultUrl(pendingAiConflict.resultUrl);
                        setPendingAiConflict(null);
                        setStatusMessage({
                          kind: 'success',
                          text: 'AI Studio Pass complete — inspect Before/After and click Apply Polish to keep it.',
                        });
                      }}
                      className="flex-1 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors"
                    >
                      Apply AI Result
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setPendingAiConflict(null);
                        setActiveAiJob(null);
                        setStatusMessage({
                          kind: 'success',
                          text: 'Kept your newer Live Retouch edits.',
                        });
                      }}
                      className="flex-1 px-2.5 py-1.5 rounded-lg text-[11px] font-medium bg-slate-800 hover:bg-slate-700 border border-slate-600 text-slate-100 transition-colors"
                    >
                      Keep Current Edits
                    </button>
                  </div>
                </div>
              )}

              {activeTab === 'live' ? (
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
                    updateUserRecipe(prev => ({ ...prev, masterIntensity: val }))
                  }
                  onSkinChange={handleSkinChange}
                  onEyesTeethChange={handleEyesTeethChange}
                  onSculptChange={handleSculptChange}
                  onToggleSpotHeal={() => setSpotHealActive(v => !v)}
                  onToggleShowSpotPins={() => setShowSpotPins(v => !v)}
                  onSpotBrushRadiusChange={setSpotBrushRadius}
                  onUndoSpotHeal={() =>
                    updateUserRecipe(prev => undoSpotHeal(prev, POST_GEN_SPOT_KEY))
                  }
                  onClearSpotHeals={() =>
                    updateUserRecipe(prev =>
                      clearSpotHealsForPhoto(prev, POST_GEN_SPOT_KEY)
                    )
                  }
                  onResetAll={() =>
                    updateUserRecipe(createDefaultBakedRecipe())
                  }
                />
              ) : (
                <AiStudioPassesPanel
                  tier={aiTier}
                  onTierChange={setAiTier}
                  hasFaceDetected={detectedFaces.length > 0 && !detectionError}
                  needsSingleFaceSelection={
                    detectedFaces.length > 1 && targetFace === 'all'
                  }
                  disabled={
                    isLoading ||
                    Boolean(loadError) ||
                    usingFallback2d ||
                    isApplying ||
                    Boolean(resumableAiJobId) ||
                    Boolean(pendingAiConflict)
                  }
                  activeJob={activeAiJob}
                  isPolling={isPollingAi}
                  resumableJobId={resumableAiJobId}
                  isStarting={isStartingAi}
                  preserveAlpha={preserveAlpha}
                  elapsedSeconds={aiElapsedSeconds}
                  hasAiResult={Boolean(aiPassResultUrl)}
                  avatars={avatars}
                  selectedAvatarId={syncAvatarId}
                  onSelectAvatarId={handleSelectAvatarId}
                  selectedExpressionPhotoId={selectedExprPhotoId}
                  onSelectExpressionPhotoId={setSelectedExprPhotoId}
                  onRunPass={passType => void handleRunAiPass(passType)}
                  onResumePolling={jobId => {
                    const meta =
                      resumableMetaRef.current?.jobId === jobId
                        ? resumableMetaRef.current
                        : null;
                    startPollingJob(
                      jobId,
                      openSessionRef.current,
                      meta?.recipeSnapshot ??
                        preAiSnapshotRef.current?.recipe ??
                        recipeRef.current,
                      meta?.hadLiveRetouchEdits ?? false,
                      meta?.targetFaceSnapshot ?? desiredTargetFaceRef.current,
                      meta?.submittedRecipeVersion ?? recipeVersionRef.current
                    );
                  }}
                  onCancelPolling={() => {
                    const pendingId = activeAiJob?.id ?? null;
                    stopAiPolling();
                    if (pendingId) {
                      setResumableAiJobId(pendingId);
                    }
                    setStatusMessage({
                      kind: 'success',
                      text: 'Paused status updates. Click Check Status anytime to retrieve the result — credits only refund if it fails.',
                    });
                  }}
                  onRevertAiResult={() => {
                    if (preAiSnapshotRef.current) {
                      recipeVersionRef.current += 1;
                      setRecipe(preAiSnapshotRef.current.recipe);
                      setDesiredTargetFace(preAiSnapshotRef.current.targetFace);
                      preAiSnapshotRef.current = null;
                    }
                    resumableMetaRef.current = null;
                    setPendingAiConflict(null);
                    setAiPassResultUrl(null);
                    setActiveAiJob(null);
                    setResumableAiJobId(null);
                    setStatusMessage({
                      kind: 'success',
                      text: 'Reverted to original thumbnail before AI Studio Pass.',
                    });
                  }}
                />
              )}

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
                    onChange={e => handleSelectAvatarId(e.target.value)}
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
                isStartingAi ||
                isPollingAi ||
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
