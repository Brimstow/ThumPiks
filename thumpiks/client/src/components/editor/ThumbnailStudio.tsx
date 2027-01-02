import React, { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { useEditorState } from './hooks/useEditorState';
import ToolsPanel from './panels/ToolsPanel';
import LayersPanel from './panels/LayersPanel';
import AIToolsPanel from './panels/AIToolsPanel';
import AdjustmentsPanel from './panels/AdjustmentsPanel';
import VideoFrameExtractor from './panels/VideoFrameExtractor';
import CanvasEngine from './canvas/CanvasEngine';
import FloatingLayerToolbar from './FloatingLayerToolbar';
// Cutting-edge feature components
import AttentionHeatmap from './components/AttentionHeatmap';
import ContextualToolbar from './components/ContextualToolbar';
import PlatformPreviewOverlay from './components/PlatformPreviewOverlay';
import SmartGuides from './components/SmartGuides';
import SmartSelectTool from './components/SmartSelectTool';
import AICommandBar from './components/AICommandBar';
import Tooltip from '../ui/Tooltip';
import YouTubeFeedMockModal from './components/YouTubeFeedMockModal';
import {
  FacePolishModal,
  parseBakedRecipe,
} from '../../features/face-avatar';
import {
  canvasPointToLayerLocal,
  localBboxToCanvasTransform,
} from './canvas/layerCoordinateMap';
import {
  BUILTIN_LOGOS,
  extractClipboardImageFiles,
  ingestImageBlob,
} from './canvas/imageIngest';
import {
  findBackgroundPlateLayer,
  resolveSyncedForegroundLayer,
  serializePlateForMatte,
} from './canvas/cutoutCompositor';
import {
  sampleRegionPercentileRgb,
  solveScrimOpacityForContrast,
} from './canvas/scrimContrast';
import { getSrgbContext } from './canvas/scratchCanvasPool';
import { useCommandExecutor } from './hooks/useCommandExecutor';
import { useBackendAI } from '../../hooks/useBackendAI';
import { useAIToolsStore } from '../../stores/aiToolsStore';
import { setStudioSnapshotProvider } from '../../utils/editorTelemetry';
import {
  useLayouts,
  TemplatePicker,
  SlotEditor,
  compositionToLayers,
} from '../../features/composition-templates';
import type { LayoutPreset, CompositionState } from '../../features/composition-templates';
import {
  TemplateDragDropProvider,
  CanvasDropZone,
  TrashDropZone,
  TemplateResetDropZone,
  useTemplateDragDropContext,
} from '../../features/drag-drop';
import { EditorModeToggle, useEditorMode } from '../../features/editor-mode';
import {
  ChatPanel,
  FloatingChatOverlay,
  useChatConversation,
  useChatActions,
} from '../../features/ai-chat';
import type { PlatformPresetContext } from '../../features/ai-chat';
import { useRailLayout, type RailMode, type ChatDockMode } from './hooks/useRailLayout';
import RailModeToggle from './components/RailModeToggle';
import AdaptiveToolRail, {
  type AdaptivePanelId,
  type AdaptiveUtilityTab,
} from './panels/AdaptiveToolRail';
import type { 
  ThumbnailStudioProps, 
  ToolType, 
  LayerType, 
  Layer,
  ImageLayer,
  ShapeLayer,
  TextLayer,
  CalloutStyle,
  DrawingLayer,
  PlatformPreview,
  PlatformPreviewConfig,
  SmartGuidesState,
  AttentionData,
  QuickActionType,
} from './types/editor.types';
import type { ExtractedFrame } from '../../services/video';
import { config } from '../../config/environment';
import { authDelete, authGet, authPost } from '../../utils/api';
import PropertiesPanel, {
  type CustomTextTextureItem,
  type SavedTypographyStyleItem,
} from './panels/PropertiesPanel';
import {
  clearAllCustomTexturesFromCache,
  clearCustomTextureFromCache,
} from './canvas/textTextureCache';
import {
  clearAllCustomFontsFromCache,
  ensureCustomFontLoaded,
  setKnownCustomFonts,
  unregisterCustomFont,
  type CustomFontItem,
} from './canvas/customFontCache';
import { useTypographyFeatures } from '../../hooks/useFeatureFlags';
import { useSubscription } from '../../hooks/useSubscription';
import { safeCanvasToDataURL } from '../../utils/browserCompat';
import { useEditorKeyboardShortcuts } from './hooks/useEditorKeyboardShortcuts';
import { useEditorExport } from './hooks/useEditorExport';
import {
  DEFAULT_CANVAS_WIDTH,
  DEFAULT_CANVAS_HEIGHT,
  clampCanvasDimensions,
  probeImageDimensions,
  createBackgroundImageLayer,
} from './utils/probeImageDimensions';
import Icons from './EditorIcons';
import './ThumbnailStudio.css';

type PanelTab = 'layers' | 'video' | 'ai' | 'layouts' | 'adjust' | 'properties';

/**
 * Bridge component that reads the drag-drop context and passes
 * dragPreviewTemplate to CanvasEngine. Must be rendered inside
 * TemplateDragDropProvider.
 */
const CanvasWithDragPreview: React.FC<React.ComponentProps<typeof CanvasEngine>> = (props) => {
  const { draggingTemplate, isOverCanvas } = useTemplateDragDropContext();
  return (
    <CanvasEngine
      {...props}
      dragPreviewTemplate={isOverCanvas ? draggingTemplate : null}
    />
  );
};

const ThumbnailStudio: React.FC<ThumbnailStudioProps> = ({
  thumbnailId,
  initialImage,
  thumbnailData,
  platformPreset,
  onSave,
  onClose,
}) => {
  const {
    state,
    dispatch,
    addImageLayer,
    addTextLayer,
    addStyledTextLayer,
    addShapeLayer,
    addDrawingLayer,
    startBatch,
    endBatch,
    selectLayer,
    clearSelection,
    selectedLayers,
    orderedLayers,
    canUndo,
    canRedo,
    updateAdjustments,
    hydrateDocument,
    markSaved,
    // Smart Selection
    setSmartSelection,
    clearSmartSelection,
    smartSelection,
    // Clear canvas
    clearCanvas,
  } = useEditorState(
    platformPreset?.width ?? DEFAULT_CANVAS_WIDTH,
    platformPreset?.height ?? DEFAULT_CANVAS_HEIGHT,
    { documentId: thumbnailId ?? null }
  );

  // Editor mode (Simple/Pro toggle)
  const { isSimpleMode } = useEditorMode();

  // Dual Tool Rail (Adaptive / Classic) & AI Chat layout (Floating / Docked)
  const {
    railMode,
    setRailMode,
    chatMode,
    setChatMode,
    isLayersStripOpen,
    setIsLayersStripOpen,
    toggleLayersStrip,
  } = useRailLayout();
  const [adaptiveUtilityTab, setAdaptiveUtilityTab] = useState<AdaptiveUtilityTab | null>(null);
  const [suggestedPanels, setSuggestedPanels] = useState<AdaptivePanelId[]>([]);

  // Register lightweight structural snapshot provider for crash/tool telemetry (zero extra re-renders)
  const telemetrySnapshotRef = useRef<{
    thumbnailId?: string;
    state: typeof state;
    isSimpleMode: boolean;
    railMode: RailMode;
    chatMode: ChatDockMode;
  }>({ thumbnailId, state, isSimpleMode, railMode, chatMode });
  telemetrySnapshotRef.current = { thumbnailId, state, isSimpleMode, railMode, chatMode };

  useEffect(() => {
    setStudioSnapshotProvider(() => {
      const snap = telemetrySnapshotRef.current;
      const layerTypes: Record<string, number> = {};
      for (const layer of snap.state.layers) {
        layerTypes[layer.type] = (layerTypes[layer.type] ?? 0) + 1;
      }
      return {
        documentId: snap.thumbnailId ?? null,
        layerCount: snap.state.layers.length,
        layerTypes,
        selectedCount: snap.state.selection.layerIds.length,
        zoom: Number(snap.state.canvas.zoom.toFixed(3)),
        canvasWidth: snap.state.canvas.width,
        canvasHeight: snap.state.canvas.height,
        isModified: snap.state.isModified,
        activeTool: snap.state.activeTool,
        editorMode: snap.isSimpleMode ? 'simple' : 'pro',
        railMode: snap.railMode,
        chatMode: snap.chatMode,
        viewportW: typeof window !== 'undefined' ? window.innerWidth : undefined,
        viewportH: typeof window !== 'undefined' ? window.innerHeight : undefined,
      };
    });
    return () => setStudioSnapshotProvider(null);
  }, []);

  // Subscription state for watermark enforcement
  const { shouldWatermark, watermarkFreeRemaining, refreshSubscription } = useSubscription();
  const { canSaveStyles, canUseTextureFills, canUploadCustomFonts } = useTypographyFeatures();
  const [savedStylesEnabled, setSavedStylesEnabled] = useState(false);
  const [savedTypographyStyles, setSavedTypographyStyles] = useState<SavedTypographyStyleItem[]>([]);
  const [savedStylesLimit, setSavedStylesLimit] = useState(0);
  const [savedStylesTier, setSavedStylesTier] = useState<string>('free');
  const [textureFillsEnabled, setTextureFillsEnabled] = useState(false);
  const [textureMode, setTextureMode] = useState<'preview' | 'builtin' | 'custom'>('preview');
  const [customTextures, setCustomTextures] = useState<CustomTextTextureItem[]>([]);
  const [customTextureLimit, setCustomTextureLimit] = useState(0);
  const [customFontsEnabled, setCustomFontsEnabled] = useState(false);
  const [customFonts, setCustomFonts] = useState<CustomFontItem[]>([]);
  const customFontsRef = useRef<CustomFontItem[]>([]);
  const customFontsMutationGenRef = useRef(0);
  useEffect(() => {
    customFontsRef.current = customFonts;
    setKnownCustomFonts(customFonts);
  }, [customFonts]);
  const [customFontLimit, setCustomFontLimit] = useState(0);
  const [canUploadCustomFontTier, setCanUploadCustomFontTier] = useState(false);
  const [customFontRenderTick, setCustomFontRenderTick] = useState(0);
  const [textureExportGate, setTextureExportGate] = useState<{
    requiredTier: 'pro' | 'ultra_pro';
    message: string;
  } | null>(null);
  const savedStylesMountedRef = useRef(true);

  useEffect(() => {
    savedStylesMountedRef.current = true;
    return () => {
      savedStylesMountedRef.current = false;
      clearAllCustomTexturesFromCache();
      clearAllCustomFontsFromCache();
    };
  }, []);

  const refreshSavedTypographyStyles = useCallback(async (): Promise<{
    enabled: boolean;
    limit: number;
    count: number;
    tier: string;
  } | null> => {
    if (!canSaveStyles) return null;
    try {
      const res = await authGet('/api/brand-kit/typography-styles');
      if (!res.ok || !savedStylesMountedRef.current) return null;
      const data = await res.json();
      if (!savedStylesMountedRef.current) return null;
      const enabled = Boolean(data.enabled);
      const styles = Array.isArray(data.styles) ? data.styles : [];
      const limit = typeof data.limit === 'number' ? data.limit : 0;
      const tier = typeof data.tier === 'string' ? data.tier : 'free';
      setSavedStylesEnabled(enabled);
      setSavedTypographyStyles(styles);
      setSavedStylesLimit(limit);
      setSavedStylesTier(tier);
      return { enabled, limit, count: styles.length, tier };
    } catch {
      // Keep existing state cleanly on network failure
      return null;
    }
  }, [canSaveStyles]);

  useEffect(() => {
    if (!canSaveStyles) return;
    void refreshSavedTypographyStyles();
    const handleFocus = () => {
      void refreshSavedTypographyStyles();
    };
    window.addEventListener('focus', handleFocus);
    return () => {
      window.removeEventListener('focus', handleFocus);
    };
  }, [canSaveStyles, refreshSavedTypographyStyles]);

  const refreshTextTextures = useCallback(async () => {
    if (!canUseTextureFills) return;
    try {
      const res = await authGet('/api/brand-kit/text-textures');
      if (!res.ok || !savedStylesMountedRef.current) return;
      const data = await res.json();
      if (!savedStylesMountedRef.current) return;
      setTextureFillsEnabled(Boolean(data.enabled));
      if (data.textureMode === 'preview' || data.textureMode === 'builtin' || data.textureMode === 'custom') {
        setTextureMode(data.textureMode);
      }
      setCustomTextureLimit(typeof data.customLimit === 'number' ? data.customLimit : 0);
      setCustomTextures(Array.isArray(data.customTextures) ? data.customTextures : []);
    } catch {
      // Keep UI cleanly hidden on network failure
    }
  }, [canUseTextureFills]);

  useEffect(() => {
    if (!canUseTextureFills) return;
    void refreshTextTextures();
    const handleFocus = () => {
      void refreshTextTextures();
    };
    window.addEventListener('focus', handleFocus);
    return () => {
      window.removeEventListener('focus', handleFocus);
    };
  }, [canUseTextureFills, refreshTextTextures]);

  const handleUploadTextTexture = useCallback(async (name: string, file: File) => {
    if (file.size > 5 * 1024 * 1024) {
      return { ok: false, error: 'Texture file must be 5 MB or smaller.' };
    }
    try {
      const imageData = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Failed to read file'));
        reader.readAsDataURL(file);
      });
      const res = await authPost('/api/brand-kit/text-textures', { name, imageData });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.texture) {
        setCustomTextures((prev) => [data.texture as CustomTextTextureItem, ...prev]);
        return { ok: true };
      }
      return {
        ok: false,
        requiredTier: data.requiredTier,
        error: data.error || 'Could not upload texture',
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Network error' };
    }
  }, []);

  const handleDeleteTextTexture = useCallback(async (textureId: string) => {
    try {
      const res = await authDelete(`/api/brand-kit/text-textures/${encodeURIComponent(textureId)}`);
      if (res.ok) {
        clearCustomTextureFromCache(textureId);
        setCustomTextures((prev) => prev.filter((t) => t.id !== textureId));
        // Clear dangling assetId references using latest live layersRef (never stale pre-DELETE snapshot)
        for (const l of layersRef.current) {
          if (
            l.type === 'text' &&
            l.fillTexture?.kind === 'custom' &&
            l.fillTexture.assetId === textureId
          ) {
            dispatch({
              type: 'UPDATE_LAYER',
              layerId: l.id,
              updates: { fillTexture: null } as Partial<TextLayer>,
            });
          }
        }
        return { ok: true };
      }
      const data = await res.json().catch(() => ({}));
      return { ok: false, error: data.error || 'Could not delete texture' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Network error' };
    }
  }, [dispatch]);

  const refreshCustomFonts = useCallback(async () => {
    if (!canUploadCustomFonts) return;
    const reqGen = customFontsMutationGenRef.current;
    try {
      const res = await authGet('/api/brand-kit/custom-fonts');
      if (
        !res.ok ||
        !savedStylesMountedRef.current ||
        customFontsMutationGenRef.current !== reqGen
      ) {
        return;
      }
      const data = await res.json();
      if (
        !savedStylesMountedRef.current ||
        customFontsMutationGenRef.current !== reqGen
      ) {
        return;
      }
      setCustomFontsEnabled(Boolean(data.enabled));
      setCustomFontLimit(typeof data.limit === 'number' ? data.limit : 0);
      setCanUploadCustomFontTier(Boolean(data.canUpload));
      const fontsList = Array.isArray(data.fonts) ? (data.fonts as CustomFontItem[]) : [];
      const nextIds = new Set(fontsList.map((f) => f.id));
      const removedAliases = new Set<string>();
      let removedAny = false;
      for (const prevFont of customFontsRef.current) {
        if (!nextIds.has(prevFont.id)) {
          unregisterCustomFont(prevFont.id);
          removedAliases.add(prevFont.alias);
          removedAny = true;
        }
      }
      setKnownCustomFonts(fontsList);
      setCustomFonts(fontsList);
      if (removedAliases.size > 0) {
        for (const l of layersRef.current) {
          if (l.type === 'text' && removedAliases.has(l.fontFamily)) {
            dispatch({
              type: 'UPDATE_LAYER',
              layerId: l.id,
              updates: { fontFamily: 'Anton' } as Partial<TextLayer>,
            });
          }
        }
      }
      if (removedAny && savedStylesMountedRef.current) {
        setCustomFontRenderTick((t) => t + 1);
      }
      if (fontsList.length > 0) {
        void Promise.allSettled(fontsList.map((f) => ensureCustomFontLoaded(f))).then(() => {
          if (
            savedStylesMountedRef.current &&
            customFontsMutationGenRef.current === reqGen
          ) {
            setCustomFontRenderTick((t) => t + 1);
          }
        });
      }
    } catch {
      // Keep custom font UI cleanly hidden on network failure
    }
  }, [canUploadCustomFonts, dispatch]);

  useEffect(() => {
    if (!canUploadCustomFonts) return;
    void refreshCustomFonts();
    const handleFocus = () => {
      void refreshCustomFonts();
    };
    window.addEventListener('focus', handleFocus);
    return () => {
      window.removeEventListener('focus', handleFocus);
    };
  }, [canUploadCustomFonts, refreshCustomFonts]);

  const handleUploadCustomFont = useCallback(async (name: string, file: File) => {
    if (file.size > 2 * 1024 * 1024) {
      return { ok: false, error: 'Font file must be 2 MB or smaller.' };
    }
    try {
      const fontData = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(new Error('Failed to read font file'));
        reader.readAsDataURL(file);
      });
      const res = await authPost('/api/brand-kit/custom-fonts', { name, fontData });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.font) {
        customFontsMutationGenRef.current += 1;
        const created = data.font as CustomFontItem;
        setCustomFonts((prev) => {
          const next = [created, ...prev];
          setKnownCustomFonts(next);
          return next;
        });
        const loaded = await ensureCustomFontLoaded(created);
        if (loaded && savedStylesMountedRef.current) {
          setCustomFontRenderTick((t) => t + 1);
        }
        return { ok: true };
      }
      return {
        ok: false,
        requiredTier: data.requiredTier,
        error: data.error || 'Could not upload custom font',
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Network error' };
    }
  }, []);

  const handleDeleteCustomFont = useCallback(async (fontId: string) => {
    const targetAlias = customFonts.find((f) => f.id === fontId)?.alias;
    try {
      const res = await authDelete(`/api/brand-kit/custom-fonts/${encodeURIComponent(fontId)}`);
      if (res.ok) {
        customFontsMutationGenRef.current += 1;
        unregisterCustomFont(fontId);
        setCustomFonts((prev) => {
          const next = prev.filter((f) => f.id !== fontId);
          setKnownCustomFonts(next);
          return next;
        });
        if (targetAlias) {
          for (const l of layersRef.current) {
            if (l.type === 'text' && l.fontFamily === targetAlias) {
              dispatch({
                type: 'UPDATE_LAYER',
                layerId: l.id,
                updates: { fontFamily: 'Anton' } as Partial<TextLayer>,
              });
            }
          }
        }
        return { ok: true };
      }
      const data = await res.json().catch(() => ({}));
      return { ok: false, error: data.error || 'Could not delete custom font' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Network error' };
    }
  }, [customFonts, dispatch]);

  const handleBeforeExportTextureGate = useCallback(
    async (layers: Layer[]): Promise<{ allowed: boolean; message?: string }> => {
      if (!canUseTextureFills) {
        setTextureExportGate(null);
        return { allowed: true };
      }
      // Deduplicate across ALL visible text layers (never truncate before server auth check)
      const uniqueMap = new Map<string, NonNullable<TextLayer['fillTexture']>>();
      for (const l of layers) {
        if (l.type !== 'text' || l.visible === false || !l.fillTexture) continue;
        const key =
          l.fillTexture.kind === 'custom'
            ? `custom:${l.fillTexture.assetId ?? ''}`
            : `builtin:${l.fillTexture.presetId ?? ''}`;
        if (!uniqueMap.has(key)) {
          uniqueMap.set(key, l.fillTexture);
        }
      }
      const textures = Array.from(uniqueMap.values());
      if (textures.length === 0) {
        setTextureExportGate(null);
        return { allowed: true };
      }
      if (textures.length > 100) {
        return { allowed: false, message: 'Too many distinct textures in document to authorize export.' };
      }
      try {
        const res = await authPost('/api/brand-kit/text-textures/authorize-export', { textures });
        if (res.ok) {
          setTextureExportGate(null);
          return { allowed: true };
        }
        const data = await res.json().catch(() => ({}));
        if (res.status === 403 && data.code === 'FEATURE_DISABLED') {
          setTextureExportGate(null);
          return { allowed: true };
        }
        if (
          res.status === 403 &&
          (data.code === 'UPGRADE_REQUIRED' || data.code === 'INVALID_TEXTURE_ASSET')
        ) {
          const requiredTier = data.requiredTier === 'ultra_pro' ? 'ultra_pro' : 'pro';
          const message =
            data.error ||
            (data.code === 'INVALID_TEXTURE_ASSET'
              ? 'One or more custom textures are missing or deleted.'
              : requiredTier === 'ultra_pro'
                ? 'Exporting custom uploaded text textures requires Ultra Pro.'
                : 'Exporting texture-masked headlines requires Creator Pro.');
          setTextureExportGate({ requiredTier, message });
          return { allowed: false, message };
        }
        return { allowed: false, message: data.error || 'Export authorization failed' };
      } catch {
        return { allowed: false, message: 'Could not verify export entitlement. Please retry.' };
      }
    },
    [canUseTextureFills]
  );

  const handleSaveTypographyStyle = useCallback(
    async (name: string, textLayer: TextLayer) => {
      try {
        const res = await authPost('/api/brand-kit/typography-styles', {
          name,
          typographyDna: {
            fontFamily: textLayer.fontFamily,
            fontWeight: textLayer.fontWeight ?? 900,
            fontStyle: textLayer.fontStyle === 'italic' ? 'italic' : 'normal',
            fill: /^#[0-9A-Fa-f]{6}$/.test(textLayer.fill || '') ? textLayer.fill : '#FFFFFF',
            ...(textLayer.fillGradient ? { fillGradient: textLayer.fillGradient } : {}),
            stroke: textLayer.stroke || '#000000',
            strokeWidth: Math.max(0, Math.min(30, Number(textLayer.strokeWidth ?? 0))),
            outerStroke: textLayer.outerStroke !== false,
            ...(typeof textLayer.textShadow === 'string' ? { textShadow: textLayer.textShadow.slice(0, 160) } : {}),
            liftShadow: Boolean(textLayer.liftShadow),
            ...(textLayer.hardShadow ? { hardShadow: textLayer.hardShadow } : {}),
            ...(textLayer.extrude3d ? { extrude3d: textLayer.extrude3d } : {}),
            ...(typeof textLayer.backgroundColor === 'string' ? { backgroundColor: textLayer.backgroundColor } : {}),
            ...(typeof textLayer.backgroundPadding === 'number' ? { backgroundPadding: textLayer.backgroundPadding } : {}),
            letterSpacing: Math.max(-10, Math.min(40, Number(textLayer.letterSpacing ?? 0))),
            lineHeight: Math.max(0.6, Math.min(2.0, Number(textLayer.lineHeight ?? 0.95))),
            textTransform: textLayer.textTransform ?? 'uppercase',
            accentDecoration: textLayer.accentDecoration === 'brush-underline' ? 'brush-underline' : 'none',
            ...(textLayer.accentDecorationColor && /^#[0-9A-Fa-f]{6}$/.test(textLayer.accentDecorationColor)
              ? { accentDecorationColor: textLayer.accentDecorationColor }
              : {}),
            ...(textLayer.backingCard ? { backingCard: textLayer.backingCard } : {}),
            curve: Math.max(-100, Math.min(100, Number(textLayer.curve ?? 0))),
            warpType: textLayer.warpType ?? 'none',
            warpIntensity: Math.max(0, Math.min(100, Number(textLayer.warpIntensity ?? 50))),
            ...(textLayer.fillTexture ? { fillTexture: textLayer.fillTexture } : {}),
            theme: textLayer.theme === 'light' ? 'light' : 'dark',
          },
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.style) {
          setSavedTypographyStyles((prev) => [data.style as SavedTypographyStyleItem, ...prev]);
          return { ok: true };
        }
        return {
          ok: false,
          code: data.code,
          requiredTier: data.requiredTier,
          error: data.error || 'Could not save style',
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : 'Network error',
        };
      }
    },
    []
  );

  const handleDeleteTypographyStyle = useCallback(async (styleId: string) => {
    try {
      const res = await authDelete(`/api/brand-kit/typography-styles/${encodeURIComponent(styleId)}`);
      if (res.ok) {
        setSavedTypographyStyles((prev) => prev.filter((s) => s.id !== styleId));
        return { ok: true };
      }
      const data = await res.json().catch(() => ({}));
      return { ok: false, error: data.error || 'Could not delete style' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Network error' };
    }
  }, []);

  // UI State
  const [activeTab, setActiveTab] = useState<PanelTab>('layers');
  const [isPanelCollapsed, setIsPanelCollapsed] = useState(false);
  const [isFullCanvas, setIsFullCanvas] = useState(false);
  const [isHydratingImage, setIsHydratingImage] = useState(false);
  const [showClearConfirm, setShowClearConfirm] = useState(false);
  const [showFeedMock, setShowFeedMock] = useState(false);
  const [feedMockPreview, setFeedMockPreview] = useState<string | null>(null);
  const [showFacePolish, setShowFacePolish] = useState(false);
  const clearCancelBtnRef = useRef<HTMLButtonElement>(null);
  const clearDialogPrevFocusRef = useRef<HTMLElement | null>(null);

  const openPanelTab = useCallback(
    (tab: PanelTab) => {
      setIsPanelCollapsed(false);
      setActiveTab(tab);
      if (railMode === 'adaptive') {
        if (tab === 'layers') {
          setIsLayersStripOpen(true);
        } else if (tab === 'properties') {
          setAdaptiveUtilityTab(null);
        } else {
          setAdaptiveUtilityTab(tab);
        }
      }
    },
    [railMode, setIsLayersStripOpen]
  );

  // Focus Cancel button when Clear Canvas dialog opens, restore previous focus on close
  useEffect(() => {
    if (showClearConfirm) {
      clearDialogPrevFocusRef.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      clearCancelBtnRef.current?.focus();
      return;
    }
    if (clearDialogPrevFocusRef.current) {
      const prev = clearDialogPrevFocusRef.current;
      clearDialogPrevFocusRef.current = null;
      prev.focus();
    }
  }, [showClearConfirm]);

  // Drag-off-canvas removal overlay state
  const [templateDragOutsideInfo, setTemplateDragOutsideInfo] = useState<{ groupId: string; layerCount: number } | null>(null);

  // Cutting-edge feature states
  const [showAttentionHeatmap, setShowAttentionHeatmap] = useState(false);
  const [showContextualToolbar, setShowContextualToolbar] = useState(true);
  const [platformPreview, setPlatformPreview] = useState<PlatformPreviewConfig>({
    platform: 'none',
    device: 'desktop',
    showDuration: true,
    showPlayButton: false,
    showTitle: true,
    durationText: '10:30',
    titleText: thumbnailData?.title || 'Video Title Preview',
  });
  const [smartGuides, setSmartGuides] = useState<SmartGuidesState>({
    enabled: false,
    showFaceZones: true,
    showTextSafe: true,
    showPlatformDanger: true,
    showThirds: true,
    showGolden: false,
    snapToGuides: true,
    guides: [],
  });
  const [attentionData, setAttentionData] = useState<AttentionData | null>(null);
  const [contextualActionLoading, setContextualActionLoading] = useState<Set<QuickActionType>>(new Set());

  // AI Command Bar state
  const [isCommandBarOpen, setIsCommandBarOpen] = useState(false);
  // AI Chat panel state
  const [isChatCollapsed, setIsChatCollapsed] = useState(() => {
    return localStorage.getItem('editor-chat-collapsed') === 'true';
  });
  const { callBackendAI, isLoading: isAILoading } = useBackendAI();

  // Ref for canvas container (used by FloatingLayerToolbar for positioning)
  const canvasContainerRef = useRef<HTMLDivElement>(null);

  // Unsaved changes warning: browser tab close / refresh
  useEffect(() => {
    if (!state.isModified) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [state.isModified]);

  // Handler to update layer properties (commits undo history entry)
  const handleUpdateLayer = useCallback((layerId: string, updates: Partial<Layer>) => {
    dispatch({ type: 'UPDATE_LAYER', layerId, updates });
  }, [dispatch]);

  // Silent handler used during continuous drag/resize/rotate pointer moves
  const handleUpdateLayerSilent = useCallback((layerId: string, updates: Partial<Layer>) => {
    dispatch({ type: 'UPDATE_LAYER_SILENT', layerId, updates });
  }, [dispatch]);

  // Monotonic edit revision counter so in-flight saves never clear newer edits
  const editVersionRef = useRef(0);
  useEffect(() => {
    editVersionRef.current += 1;
  }, [state.layers, state.layerOrder, state.adjustments, state.canvas]);

  // Load initial image or thumbnail data atomically (matching image natural dimensions when no saved document exists)
  const hydratedThumbnailIdRef = useRef<string | null>(null);
  const hydratedInitialImageRef = useRef<string | null>(null);
  const isModifiedRef = useRef(state.isModified);
  isModifiedRef.current = state.isModified;

  useEffect(() => {
    if (!thumbnailData?.title) return;
    setPlatformPreview(prev =>
      prev.titleText === 'Video Title Preview'
        ? { ...prev, titleText: thumbnailData.title! }
        : prev
    );
  }, [thumbnailData?.title]);

  useEffect(() => {
    let cancelled = false;

    if (thumbnailData) {
      if (hydratedThumbnailIdRef.current === thumbnailData.id) return;

      const doc = thumbnailData.parameters?.canvasDocument;
      if (doc && Array.isArray(doc.layers)) {
        hydratedThumbnailIdRef.current = thumbnailData.id;
        const hydratedBg = findBackgroundPlateLayer(doc.layers);
        const hydratedBgSig = hydratedBg?.src
          ? `${hydratedBg.src.length}:${hydratedBg.src.slice(0, 64)}:${hydratedBg.src.slice(-32)}`
          : null;
        persistedBgPlateRef.current = hydratedBgSig;
        const hydratedFg = doc.layers.find((l) => l.id === 'foreground-subject') as ImageLayer | undefined;
        const manifestMatteHash = (
          thumbnailData.parameters as { generationManifest?: { foregroundMattePlateHash?: string } } | undefined
        )?.generationManifest?.foregroundMattePlateHash;
        const hashesMatch =
          !hydratedFg?.plateHash ||
          !manifestMatteHash ||
          hydratedFg.plateHash === manifestMatteHash;
        lastMattedPlateSigRef.current =
          hydratedFg?.src && hydratedFg.visible !== false && hashesMatch
            ? hydratedBgSig
            : null;
        setIsHydratingImage(false);
        const clamped = doc.canvas
          ? clampCanvasDimensions(doc.canvas.width, doc.canvas.height)
          : { width: DEFAULT_CANVAS_WIDTH, height: DEFAULT_CANVAS_HEIGHT };
        hydrateDocument({
          layers: doc.layers,
          layerOrder: doc.layerOrder,
          canvas: doc.canvas
            ? {
                width: clamped.width,
                height: clamped.height,
                backgroundColor: doc.canvas.backgroundColor,
              }
            : { width: DEFAULT_CANVAS_WIDTH, height: DEFAULT_CANVAS_HEIGHT },
          adjustments: thumbnailData.parameters?.edits,
        });
        return;
      }

      if (thumbnailData.imageUrl) {
        setIsHydratingImage(true);
        void (async () => {
          try {
            const probed = await probeImageDimensions(thumbnailData.imageUrl);
            if (cancelled || isModifiedRef.current) return;
            const { width: targetW, height: targetH } = clampCanvasDimensions(
              probed?.width ?? platformPreset?.width ?? DEFAULT_CANVAS_WIDTH,
              probed?.height ?? platformPreset?.height ?? DEFAULT_CANVAS_HEIGHT
            );
            const bgLayer = createBackgroundImageLayer(
              thumbnailData.imageUrl,
              targetW,
              targetH,
              true
            );
            hydratedThumbnailIdRef.current = thumbnailData.id;
            hydrateDocument({
              layers: [bgLayer],
              layerOrder: [bgLayer.id],
              canvas: { width: targetW, height: targetH },
              adjustments: thumbnailData.parameters?.edits,
            });
          } finally {
            if (!cancelled) {
              setIsHydratingImage(false);
            }
          }
        })();
      }
    } else if (initialImage) {
      if (hydratedInitialImageRef.current === initialImage) return;

      setIsHydratingImage(true);
      void (async () => {
        try {
          const probed = platformPreset
            ? null
            : await probeImageDimensions(initialImage);
          if (cancelled || isModifiedRef.current) return;
          const { width: targetW, height: targetH } = clampCanvasDimensions(
            platformPreset?.width ?? probed?.width ?? DEFAULT_CANVAS_WIDTH,
            platformPreset?.height ?? probed?.height ?? DEFAULT_CANVAS_HEIGHT
          );
          const bgLayer = createBackgroundImageLayer(
            initialImage,
            targetW,
            targetH,
            false
          );
          hydratedInitialImageRef.current = initialImage;
          hydrateDocument({
            layers: [bgLayer],
            layerOrder: [bgLayer.id],
            canvas: { width: targetW, height: targetH },
          });
        } finally {
          if (!cancelled) {
            setIsHydratingImage(false);
          }
        }
      })();
    }

    return () => {
      cancelled = true;
    };
  }, [thumbnailData, initialImage, platformPreset, hydrateDocument]);

  // Keyboard shortcuts are registered via useEditorKeyboardShortcuts below (after handleSave/handleExport are defined)

  // Refs to access latest state without creating new callback references
  const layersRef = useRef(state.layers);
  layersRef.current = state.layers;
  const layerOrderRef = useRef(state.layerOrder);
  layerOrderRef.current = state.layerOrder;
  const selectionRef = useRef(state.selection);
  selectionRef.current = state.selection;

  // Handlers - use refs to avoid recreating on every state change
  const handleToolSelect = useCallback((tool: ToolType) => {
    dispatch({ type: 'SET_TOOL', tool });
  }, [dispatch]);

  const handleLayerSelect = useCallback((layerId: string | null) => {
    if (layerId) {
      selectLayer(layerId);
    } else {
      clearSelection();
    }
  }, [selectLayer, clearSelection]);

  const handleLayerVisibilityToggle = useCallback((layerId: string) => {
    const layer = layersRef.current.find(l => l.id === layerId);
    if (layer) {
      dispatch({ type: 'UPDATE_LAYER', layerId, updates: { visible: !layer.visible } });
    }
  }, [dispatch]);

  const handleLayerLockToggle = useCallback((layerId: string) => {
    const layer = layersRef.current.find(l => l.id === layerId);
    if (layer) {
      dispatch({ type: 'UPDATE_LAYER', layerId, updates: { locked: !layer.locked } });
    }
  }, [dispatch]);

  const handleLayerReorder = useCallback((fromIndex: number, toIndex: number) => {
    const newOrder = [...layerOrderRef.current];
    const [removed] = newOrder.splice(fromIndex, 1);
    newOrder.splice(toIndex, 0, removed);
    dispatch({ type: 'REORDER_LAYERS', layerIds: newOrder });
  }, [dispatch]);

  const handleLayerDelete = useCallback((layerId: string) => {
    dispatch({ type: 'REMOVE_LAYER', layerId });
  }, [dispatch]);

  const handleLayerDuplicate = useCallback((layerId: string) => {
    dispatch({ type: 'DUPLICATE_LAYER', layerId });
  }, [dispatch]);

  const handleLayerUpdate = useCallback((layerId: string, updates: Partial<Layer>) => {
    dispatch({ type: 'UPDATE_LAYER', layerId, updates });
  }, [dispatch]);

  const handleAddLayer = useCallback((type: LayerType) => {
    const centerX = Math.round(state.canvas.width / 2);
    const centerY = Math.round(state.canvas.height / 2);
    switch (type) {
      case 'text':
        addTextLayer('New Text', 0, 0, { centerAt: { x: centerX, y: centerY } });
        break;
      case 'shape': {
        const size = Math.min(200, Math.round(Math.min(state.canvas.width, state.canvas.height) * 0.3));
        addShapeLayer('rectangle', Math.max(0, Math.round(centerX - size / 2)), Math.max(0, Math.round(centerY - size / 2)), size, size);
        break;
      }
      case 'drawing':
        addDrawingLayer();
        break;
      case 'image':
        // Open file picker
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = 'image/*';
        input.onchange = (e) => {
          const file = (e.target as HTMLInputElement).files?.[0];
          if (file) {
            const reader = new FileReader();
            reader.onload = () => {
              addImageLayer(reader.result as string, file.name);
            };
            reader.readAsDataURL(file);
          }
        };
        input.click();
        break;
    }
  }, [addTextLayer, addShapeLayer, addDrawingLayer, addImageLayer, state.canvas.width, state.canvas.height]);

  const handleGroupLayers = useCallback(() => {
    const ids = selectionRef.current.layerIds;
    if (ids.length > 1) {
      dispatch({ type: 'GROUP_LAYERS', layerIds: ids });
    }
  }, [dispatch]);

  const handleMergeLayers = useCallback(() => {
    const ids = selectionRef.current.layerIds;
    if (ids.length > 1) {
      dispatch({ type: 'MERGE_LAYERS', layerIds: ids });
    }
  }, [dispatch]);

  const handleZoomChange = useCallback((zoom: number) => {
    dispatch({ type: 'SET_CANVAS', canvas: { zoom } });
  }, [dispatch]);

  const handlePanChange = useCallback((panX: number, panY: number) => {
    dispatch({ type: 'SET_CANVAS', canvas: { panX, panY } });
  }, [dispatch]);

  const handleDrawingUpdate = useCallback((newPaths: any[]) => {
    // Find or create a drawing layer
    let drawingLayer = layersRef.current.find(l => l.type === 'drawing') as DrawingLayer | undefined;
    
    if (!drawingLayer) {
      const newId = addDrawingLayer();
      drawingLayer = layersRef.current.find(l => l.id === newId) as DrawingLayer;
    }

    if (drawingLayer) {
      dispatch({
        type: 'UPDATE_LAYER',
        layerId: drawingLayer.id,
        updates: {
          paths: [...(drawingLayer.paths || []), ...newPaths],
        },
      });
    }
  }, [addDrawingLayer, dispatch]);

  // Shape creation handler
  const handleShapeCreate = useCallback((
    shapeType: 'rectangle' | 'ellipse' | 'line' | 'polygon',
    x: number,
    y: number,
    width: number,
    height: number,
    points?: { x: number; y: number }[]
  ) => {
    addShapeLayer(shapeType, x, y, width, height);
  }, [addShapeLayer]);

  // Text creation handler
  // --- Inline text editing state (shared concept with Quick Editor via useInlineTextEdit) ---
  const [editingTextLayerId, setEditingTextLayerId] = useState<string | null>(null);

  const handleTextCreate = useCallback((x: number, y: number) => {
    const newId = addTextLayer('', x, y);
    // Immediately enter inline editing so user can type
    setEditingTextLayerId(newId);
  }, [addTextLayer]);

  const handleTextEditStart = useCallback((layerId: string) => {
    selectLayer(layerId);
    setEditingTextLayerId(layerId);
  }, [selectLayer]);

  const handleTextEditEnd = useCallback(() => {
    setEditingTextLayerId(null);
  }, []);

  const handleTextContentChange = useCallback((layerId: string, content: string) => {
    dispatch({ type: 'UPDATE_LAYER_SILENT', layerId, updates: { content } });
  }, [dispatch]);

  // Color picker handler (from eyedropper)
  const handleColorPick = useCallback((color: string) => {
    dispatch({
      type: 'UPDATE_TOOL_SETTINGS',
      settings: {
        brush: { ...state.toolSettings.brush, color },
        shape: { ...state.toolSettings.shape, fill: color },
      },
    });
  }, [dispatch, state.toolSettings.brush, state.toolSettings.shape]);

  // Tool change handler (e.g., text tool switches to select after placing)
  const handleToolChange = useCallback((tool: string) => {
    dispatch({ type: 'SET_TOOL', tool: tool as ToolType });
  }, [dispatch]);

  // Layer move handler (commits single undo entry on drag end)
  const handleLayerMove = useCallback((layerId: string, x: number, y: number) => {
    const layer = state.layers.find(l => l.id === layerId);
    if (!layer) return;
    dispatch({
      type: 'UPDATE_LAYER',
      layerId,
      updates: { transform: { ...layer.transform, x, y } },
    });
  }, [state.layers, dispatch]);

  // Silent layer move handler (used during active drag without pushing history per frame)
  const handleLayerMoveSilent = useCallback((layerId: string, x: number, y: number) => {
    const layer = layersRef.current.find(l => l.id === layerId);
    if (!layer) return;
    dispatch({
      type: 'UPDATE_LAYER_SILENT',
      layerId,
      updates: { transform: { ...layer.transform, x, y } },
    });
  }, [dispatch]);

  // Group move handler — moves all template-group layers as one unit (no history push during drag)
  const handleGroupMove = useCallback((moves: Array<{ layerId: string; x: number; y: number }>) => {
    dispatch({ type: 'MOVE_GROUP_SILENT', moves });
  }, [dispatch]);

  // Gradient apply handler
  const handleGradientApply = useCallback((startX: number, startY: number, endX: number, endY: number) => {
    // Apply gradient as a drawing layer with gradient metadata
    const gradientSettings = state.toolSettings.gradient;
    addDrawingLayer();
    // The gradient is applied via the drawing system with start/end coordinates
    // Store gradient data for the rendering engine
  }, [state.toolSettings.gradient, addDrawingLayer]);

  // Clear canvas handler with confirmation
  const handleClearCanvas = useCallback(() => {
    if (state.layers.length === 0) return; // Nothing to clear
    setShowClearConfirm(true);
  }, [state.layers.length]);

  const confirmClearCanvas = useCallback(() => {
    clearCanvas();
    setShowClearConfirm(false);
  }, [clearCanvas]);

  // Fill area handler (flood fill)
  const handleFillArea = useCallback((x: number, y: number, color: string) => {
    // Get the canvas and perform flood fill
    const canvasEl = document.querySelector('.canvas-wrapper canvas') as HTMLCanvasElement;
    if (!canvasEl) return;

    const ctx = canvasEl.getContext('2d');
    if (!ctx) return;

    // Get image data
    const imageData = ctx.getImageData(0, 0, canvasEl.width, canvasEl.height);
    const data = imageData.data;

    // Get target color at click position
    const targetIdx = (Math.floor(y) * canvasEl.width + Math.floor(x)) * 4;
    const targetR = data[targetIdx];
    const targetG = data[targetIdx + 1];
    const targetB = data[targetIdx + 2];
    const targetA = data[targetIdx + 3];

    // Parse fill color
    const fillR = parseInt(color.slice(1, 3), 16);
    const fillG = parseInt(color.slice(3, 5), 16);
    const fillB = parseInt(color.slice(5, 7), 16);

    // Don't fill if same color
    if (targetR === fillR && targetG === fillG && targetB === fillB) return;

    // BFS flood fill
    const width = canvasEl.width;
    const height = canvasEl.height;
    const queue: [number, number][] = [[Math.floor(x), Math.floor(y)]];
    const visited = new Set<string>();
    const tolerance = 32; // Color tolerance for similar colors

    const colorMatch = (idx: number) => {
      return Math.abs(data[idx] - targetR) <= tolerance &&
             Math.abs(data[idx + 1] - targetG) <= tolerance &&
             Math.abs(data[idx + 2] - targetB) <= tolerance &&
             Math.abs(data[idx + 3] - targetA) <= tolerance;
    };

    while (queue.length > 0) {
      const [px, py] = queue.shift()!;
      const key = `${px},${py}`;

      if (visited.has(key)) continue;
      if (px < 0 || px >= width || py < 0 || py >= height) continue;

      const idx = (py * width + px) * 4;
      if (!colorMatch(idx)) continue;

      visited.add(key);

      // Fill pixel
      data[idx] = fillR;
      data[idx + 1] = fillG;
      data[idx + 2] = fillB;
      data[idx + 3] = 255;

      // Add neighbors
      queue.push([px + 1, py], [px - 1, py], [px, py + 1], [px, py - 1]);
    }

    // Apply filled image data
    ctx.putImageData(imageData, 0, 0);
  }, []);

  // Crop handler - crop selected layer only (not canvas-wide)
  const handleCrop = useCallback((x: number, y: number, width: number, height: number) => {
    const selectedLayerId = selectionRef.current.layerIds[0];
    
    if (!selectedLayerId) {
      console.warn('No layer selected for crop');
      return;
    }
    
    const selectedLayer = layersRef.current.find(l => l.id === selectedLayerId);
    
    if (!selectedLayer) {
      console.warn('Selected layer not found');
      return;
    }
    
    // Only support cropping image layers
    if (selectedLayer.type !== 'image') {
      console.warn('Crop only supported for image layers');
      return;
    }
    
    const imageLayer = selectedLayer as ImageLayer;
    const img = new Image();
    
    img.onload = () => {
      // Create a canvas to extract the cropped region
      const cropCanvas = document.createElement('canvas');
      cropCanvas.width = Math.round(width);
      cropCanvas.height = Math.round(height);
      const ctx = cropCanvas.getContext('2d');
      
      if (!ctx) {
        console.error('Failed to get canvas context');
        return;
      }
      
      // Calculate source coordinates relative to the layer's current transform
      const scaleX = imageLayer.transform.width / imageLayer.originalWidth;
      const scaleY = imageLayer.transform.height / imageLayer.originalHeight;
      
      // Source coordinates in the original image
      const srcX = x / scaleX;
      const srcY = y / scaleY;
      const srcW = width / scaleX;
      const srcH = height / scaleY;
      
      // Draw cropped region
      ctx.drawImage(
        img,
        srcX, srcY, srcW, srcH,  // source
        0, 0, width, height       // destination
      );
      
      // Get cropped image as data URL
      const croppedSrc = safeCanvasToDataURL(cropCanvas, 'image/png');
      
      // Update only the selected layer
      dispatch({
        type: 'UPDATE_LAYER',
        layerId: selectedLayerId,
        updates: {
          transform: {
            ...imageLayer.transform,
            x: 0,
            y: 0,
            width: Math.round(width),
            height: Math.round(height),
          },
          originalWidth: Math.round(width),
          originalHeight: Math.round(height),
          src: croppedSrc,
        },
      });
    };
    
    img.onerror = () => {
      console.error('Failed to load image for cropping');
    };
    
    img.src = imageLayer.src;
  }, [dispatch]);

  // Ingest pasted or dropped image/SVG into a bounded sRGB ImageLayer
  const handleIngestBlobAsLayer = useCallback(async (blob: Blob, label = 'Pasted Image') => {
    try {
      const ingested = await ingestImageBlob(blob, 2560);
      const maxW = Math.round(state.canvas.width * 0.6);
      const maxH = Math.round(state.canvas.height * 0.6);
      const scale = Math.min(1, maxW / Math.max(1, ingested.width), maxH / Math.max(1, ingested.height));
      const w = Math.max(48, Math.round(ingested.width * scale));
      const h = Math.max(48, Math.round(ingested.height * scale));
      const layer: ImageLayer = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        name: label,
        type: 'image',
        visible: true,
        locked: false,
        opacity: 100,
        blendMode: 'normal',
        transform: {
          x: Math.round((state.canvas.width - w) / 2),
          y: Math.round((state.canvas.height - h) / 2),
          width: w,
          height: h,
          rotation: 0,
          scaleX: 1,
          scaleY: 1,
          skewX: 0,
          skewY: 0,
        },
        effects: [],
        src: ingested.dataUrl,
        originalWidth: ingested.width,
        originalHeight: ingested.height,
        filters: {
          brightness: 100,
          contrast: 100,
          saturation: 100,
          hue: 0,
          blur: 0,
          sharpen: 0,
          noise: 0,
          sepia: 0,
          grayscale: 0,
          invert: 0,
        },
      };
      dispatch({ type: 'ADD_LAYER', layer });
      openPanelTab('properties');
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Failed to load image');
    }
  }, [state.canvas.width, state.canvas.height, dispatch, openPanelTab]);

  // Global Ctrl+V clipboard paste (Safari-safe synchronous File extraction)
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const target = document.activeElement as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      const files = extractClipboardImageFiles(e);
      if (files.length === 0) return;
      e.preventDefault();
      files.forEach((f) => void handleIngestBlobAsLayer(f, f.name || 'Pasted Image'));
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [handleIngestBlobAsLayer]);

  const handleAddCallout = useCallback((style: CalloutStyle) => {
    const isPointerArrow = style === 'arrow-curved' || style === 'arrow-hand-drawn';
    const w = style === 'strikethrough' ? 260 : style === 'marker-box' ? 320 : isPointerArrow ? 240 : 220;
    const h = style === 'circle-highlight' ? 180 : style === 'marker-box' ? 96 : isPointerArrow ? 130 : 120;
    const layer: ShapeLayer = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      name:
        style === 'arrow-bold'
          ? 'Arrow Callout'
          : style === 'arrow-curved'
            ? 'Curved Arrow'
            : style === 'arrow-hand-drawn'
              ? 'Marker Arrow'
              : style === 'circle-highlight'
                ? 'Circle Highlight'
                : style === 'strikethrough'
                  ? 'Strike-Through'
                  : 'Marker Box',
      type: 'shape',
      visible: true,
      locked: false,
      opacity: 100,
      blendMode: 'normal',
      transform: {
        x: Math.round((state.canvas.width - w) / 2),
        y: Math.round((state.canvas.height - h) / 2),
        width: w,
        height: h,
        rotation: style === 'marker-box' ? -3 : 0,
        scaleX: 1,
        scaleY: 1,
        skewX: 0,
        skewY: 0,
      },
      effects: [],
      shapeType: style === 'circle-highlight' ? 'ellipse' : style === 'arrow-bold' || isPointerArrow ? 'arrow' : 'rectangle',
      fill: style === 'marker-box' || style === 'arrow-hand-drawn' ? '#FFD600' : '#FF2E2E',
      stroke: isPointerArrow ? '#0A0A0A' : '#FFFFFF',
      strokeWidth: style === 'marker-box' ? 0 : isPointerArrow ? 4 : 6,
      calloutStyle: style,
      ...(isPointerArrow ? { calloutDirection: 'left-to-right' as const, curveBend: 0.36 } : {}),
    };
    dispatch({ type: 'ADD_LAYER', layer });
    openPanelTab('properties');
  }, [state.canvas.width, state.canvas.height, dispatch, openPanelTab]);

  const handleAddBuiltinLogo = useCallback((logoId: string) => {
    const logo = BUILTIN_LOGOS.find((l) => l.id === logoId);
    if (!logo) return;
    const svgBlob = new Blob([logo.svg], { type: 'image/svg+xml;charset=utf-8' });
    void handleIngestBlobAsLayer(svgBlob, `${logo.label} Logo`);
  }, [handleIngestBlobAsLayer]);

  const handleAddScrim = useCallback((targetText?: TextLayer) => {
    const canvasEl = document.querySelector('.canvas-wrapper canvas') as HTMLCanvasElement | null;
    const ctx = canvasEl ? getSrgbContext(canvasEl) : null;
    const direction =
      targetText && targetText.transform.x + targetText.transform.width / 2 > state.canvas.width / 2
        ? 'right'
        : 'left';
    const textHex = targetText?.fill || '#FFFFFF';
    let solvedOpacity = 0.72;
    if (ctx) {
      const rx = targetText ? targetText.transform.x : direction === 'left' ? 0 : state.canvas.width * 0.45;
      const ry = targetText ? targetText.transform.y : 0;
      const rw = targetText ? targetText.transform.width : state.canvas.width * 0.55;
      const rh = targetText ? targetText.transform.height : state.canvas.height;
      const bgSample = sampleRegionPercentileRgb(ctx, rx, ry, rw, rh, true);
      solvedOpacity = Math.max(0.25, solveScrimOpacityForContrast(bgSample, textHex, '#000000', 7.0));
    }
    const scrimLayer: ShapeLayer = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
      name: '7:1 Contrast Scrim',
      type: 'shape',
      visible: true,
      locked: false,
      opacity: 100,
      blendMode: 'normal',
      transform: {
        x: 0,
        y: 0,
        width: state.canvas.width,
        height: state.canvas.height,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        skewX: 0,
        skewY: 0,
      },
      effects: [],
      shapeType: 'rectangle',
      fill: '#000000',
      stroke: '',
      strokeWidth: 0,
      scrimConfig: {
        direction,
        color: '#000000',
        opacity: solvedOpacity,
        coverage: 0.6,
        targetContrast: 7.0,
      },
    };
    dispatch({ type: 'ADD_LAYER', layer: scrimLayer });
    if (targetText) {
      const orderWithout = state.layerOrder.filter((id) => id !== scrimLayer.id);
      const targetIdx = orderWithout.indexOf(targetText.id);
      if (targetIdx >= 0) {
        orderWithout.splice(targetIdx, 0, scrimLayer.id);
        dispatch({ type: 'REORDER_LAYERS', layerIds: orderWithout });
      }
    }
    openPanelTab('properties');
  }, [state.canvas.width, state.canvas.height, state.layerOrder, dispatch, openPanelTab]);

  const handleAddFrameBorder = useCallback(() => {
    const existing = state.layers.find((l) => l.id === 'frame-border');
    if (existing) {
      dispatch({ type: 'UPDATE_LAYER', layerId: existing.id, updates: { visible: !existing.visible } });
      return;
    }
    const borderLayer: ShapeLayer = {
      id: 'frame-border',
      name: 'Frame Border',
      type: 'shape',
      visible: true,
      locked: true,
      opacity: 100,
      blendMode: 'normal',
      transform: {
        x: 0,
        y: 0,
        width: state.canvas.width,
        height: state.canvas.height,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        skewX: 0,
        skewY: 0,
      },
      effects: [],
      shapeType: 'rectangle',
      fill: '#F97316',
      stroke: 'transparent',
      strokeWidth: 0,
      frameBorderConfig: { color: '#F97316', thickness: 18, radius: 20 },
    };
    dispatch({ type: 'ADD_LAYER', layer: borderLayer });
  }, [state.layers, state.canvas.width, state.canvas.height, dispatch]);

  const handleAddHeaderBar = useCallback(() => {
    const existing = state.layers.find((l) => l.id === 'header-bar');
    if (existing) {
      dispatch({ type: 'UPDATE_LAYER', layerId: existing.id, updates: { visible: !existing.visible } });
      return;
    }
    const barH = 224;
    const headerLayer: ShapeLayer = {
      id: 'header-bar',
      name: 'Header Bar',
      type: 'shape',
      visible: true,
      locked: false,
      opacity: 100,
      blendMode: 'normal',
      transform: {
        x: 0,
        y: 0,
        width: state.canvas.width,
        height: barH,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        skewX: 0,
        skewY: 0,
      },
      effects: [],
      shapeType: 'rectangle',
      fill: '#090D16',
      stroke: 'transparent',
      strokeWidth: 0,
      headerBarConfig: { color: '#090D16', height: barH, accentLineColor: '#F97316' },
    };
    dispatch({ type: 'ADD_LAYER', layer: headerLayer });
    const orderWithout = state.layerOrder.filter((id) => id !== headerLayer.id);
    orderWithout.splice(Math.min(2, orderWithout.length), 0, headerLayer.id);
    dispatch({ type: 'REORDER_LAYERS', layerIds: orderWithout });
  }, [state.layers, state.layerOrder, state.canvas.width, dispatch]);

  const handleAddSocialCard = useCallback(() => {
    const existing = state.layers.find((l) => l.id === 'social-card');
    if (existing) {
      dispatch({ type: 'UPDATE_LAYER', layerId: existing.id, updates: { visible: true } });
      dispatch({ type: 'SET_SELECTION', selection: { layerIds: [existing.id] } });
      openPanelTab('properties');
      return;
    }
    const cw = state.canvas.width;
    const ch = state.canvas.height;
    const cardW = Math.max(1, Math.min(520, cw > 32 ? cw - 32 : cw));
    const cardH = Math.max(1, Math.min(230, ch > 32 ? ch - 32 : ch));
    const marginX = Math.min(16, Math.max(0, Math.floor((cw - cardW) / 2)));
    const marginY = Math.min(16, Math.max(0, Math.floor((ch - cardH) / 2)));
    const obstacles: Array<{ x: number; y: number; width: number; height: number; weight: number }> = [];
    let headlineRect: { x: number; y: number; width: number; height: number } | null = null;
    for (const l of state.layers) {
      if (!l.visible) continue;
      const t = l.transform;
      const r = { x: t.x, y: t.y, width: t.width * (t.scaleX || 1), height: t.height * (t.scaleY || 1) };
      if (r.width <= 0 || r.height <= 0) continue;
      const isHeadline = l.id === 'headline-text';
      const isSubBadge = l.id === 'sub-badge';
      const isCallout =
        l.id.startsWith('callout') ||
        (l.type === 'shape' && Boolean((l as ShapeLayer).calloutStyle));
      if (isHeadline) {
        headlineRect = r;
        obstacles.push({ ...r, weight: 2.0 });
      } else if (isSubBadge || isCallout) {
        obstacles.push({ ...r, weight: 1.5 });
      } else if (!headlineRect && l.type === 'text' && !isSubBadge) {
        headlineRect = r;
        obstacles.push({ ...r, weight: 2.0 });
      }
    }
    const candidates: Array<{ x: number; y: number }> = headlineRect
      ? headlineRect.width > cw * 0.55
        ? headlineRect.y + headlineRect.height / 2 < ch / 2
          ? [
              { x: 48, y: ch - cardH - 64 },
              { x: Math.round((cw - cardW) / 2), y: ch - cardH - 64 },
              { x: cw - cardW - 48, y: Math.round((ch - cardH) / 2) },
            ]
          : [
              { x: 48, y: 56 },
              { x: Math.round((cw - cardW) / 2), y: 56 },
              { x: cw - cardW - 48, y: 56 },
            ]
        : headlineRect.x + headlineRect.width / 2 < cw / 2
          ? [
              { x: cw - cardW - 48, y: 64 },
              { x: cw - cardW - 48, y: Math.round((ch - cardH) / 2) },
              { x: Math.round((cw - cardW) / 2), y: 56 },
              { x: 48, y: ch - cardH - 56 },
            ]
          : [
              { x: 48, y: ch - cardH - 64 },
              { x: 48, y: 64 },
              { x: 48, y: Math.round((ch - cardH) / 2) },
            ]
      : [{ x: Math.round((cw - cardW) / 2), y: Math.round((ch - cardH) / 2) }];

    const overlapArea = (
      a: { x: number; y: number; width: number; height: number },
      b: { x: number; y: number; width: number; height: number }
    ) => {
      const ox = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
      const oy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
      return ox * oy;
    };

    let bestX = Math.round((cw - cardW) / 2);
    let bestY = Math.round((ch - cardH) / 2);
    let bestScore = Infinity;
    candidates.forEach((cand, idx) => {
      const cx = Math.max(marginX, Math.min(cw - cardW - marginX, cand.x));
      let cy = Math.max(marginY, Math.min(ch - cardH - marginY, cand.y));
      if (cx + cardW > cw - 220 && cy + cardH > ch - 120) {
        cy = Math.max(marginY, ch - 120 - cardH - marginY);
      }
      const rect = { x: cx, y: cy, width: cardW, height: cardH };
      let score = idx * 0.01;
      for (const obs of obstacles) {
        score += overlapArea(rect, obs) * obs.weight;
      }
      if (score < bestScore) {
        bestScore = score;
        bestX = cx;
        bestY = cy;
      }
    });

    const cardLayer: ShapeLayer = {
      id: 'social-card',
      name: 'Social Quote Card',
      type: 'shape',
      visible: true,
      locked: false,
      opacity: 100,
      blendMode: 'normal',
      transform: {
        x: bestX,
        y: bestY,
        width: cardW,
        height: cardH,
        rotation: -2,
        scaleX: 1,
        scaleY: 1,
        skewX: 0,
        skewY: 0,
      },
      effects: [],
      shapeType: 'rectangle',
      fill: '#FFFFFF',
      stroke: '#E2E8F0',
      strokeWidth: 2,
      cornerRadius: 20,
      socialCardConfig: {
        author: 'Creator',
        handle: '@creator',
        quote: 'This changes everything.',
        theme: 'light',
        badgeLabel: 'QUOTE',
        verified: true,
        accentColor: '#0EA5E9',
      },
    };
    dispatch({ type: 'ADD_LAYER', layer: cardLayer });
    dispatch({ type: 'SET_SELECTION', selection: { layerIds: [cardLayer.id] } });
    openPanelTab('properties');
  }, [state.layers, state.canvas.width, state.canvas.height, dispatch, openPanelTab]);

  const handleToggleTheme = useCallback((textLayer: TextLayer) => {
    const nextTheme = textLayer.theme === 'light' ? 'dark' : 'light';
    dispatch({
      type: 'UPDATE_LAYER',
      layerId: textLayer.id,
      updates: {
        theme: nextTheme,
        fill: nextTheme === 'light' ? '#0A0A0A' : '#FFFFFF',
        strokeWidth: nextTheme === 'light' ? 0 : 8,
        liftShadow: nextTheme !== 'light',
      },
    });
    const scrimLayer = state.layers.find((l) => l.id === 'adaptive-scrim') as ShapeLayer | undefined;
    if (scrimLayer?.scrimConfig) {
      const nextScrimCol = nextTheme === 'light' ? '#FFFFFF' : '#05070B';
      dispatch({
        type: 'UPDATE_LAYER',
        layerId: scrimLayer.id,
        updates: {
          fill: nextScrimCol,
          scrimConfig: {
            ...scrimLayer.scrimConfig,
            color: nextScrimCol,
            opacity: nextTheme === 'light' ? 0.92 : 0.85,
          },
        },
      });
    }
  }, [state.layers, dispatch]);

  const [isMattingSubject, setIsMattingSubject] = useState(false);
  const persistedBgPlateRef = useRef<string | null>(null);
  const lastMattedPlateSigRef = useRef<string | null>(null);

  const handleToggleBehindSubject = useCallback(async (textLayer: TextLayer) => {
    const turningOn = textLayer.textDepth !== 'behind-subject';
    const existingFg = state.layers.find((l) => l.id === 'foreground-subject') as ImageLayer | undefined;

    if (!turningOn) {
      dispatch({ type: 'UPDATE_LAYER', layerId: textLayer.id, updates: { textDepth: 'front' } });
      const otherBehindActive = state.layers.some(
        (l) => l.type === 'text' && l.id !== textLayer.id && (l as TextLayer).textDepth === 'behind-subject'
      );
      if (existingFg && !otherBehindActive) {
        dispatch({ type: 'UPDATE_LAYER', layerId: existingFg.id, updates: { visible: false } });
      }
      return;
    }

    const reorderAfterHeadline = (fgId: string) => {
      const orderWithout = state.layerOrder.filter((id) => id !== fgId);
      const targetIdx = orderWithout.indexOf(textLayer.id);
      if (targetIdx >= 0) {
        orderWithout.splice(targetIdx + 1, 0, fgId);
      } else {
        orderWithout.push(fgId);
      }
      dispatch({ type: 'REORDER_LAYERS', layerIds: orderWithout });
    };

    const computePlateSourceSig = (layers: Layer[]): string | null => {
      const plate = findBackgroundPlateLayer(layers);
      return plate?.src
        ? `${plate.src.length}:${plate.src.slice(0, 64)}:${plate.src.slice(-32)}`
        : null;
    };

    const bgPlate = findBackgroundPlateLayer(state.layers);
    const currentPlateSig = computePlateSourceSig(state.layers);

    if (
      existingFg?.src &&
      currentPlateSig !== null &&
      lastMattedPlateSigRef.current === currentPlateSig
    ) {
      const syncedUpdates = bgPlate
        ? {
            visible: true,
            transform: { ...bgPlate.transform },
            filters: { ...bgPlate.filters, blur: 0 },
          }
        : { visible: true };
      dispatch({ type: 'UPDATE_LAYER', layerId: existingFg.id, updates: syncedUpdates });
      dispatch({ type: 'UPDATE_LAYER', layerId: textLayer.id, updates: { textDepth: 'behind-subject' } });
      reorderAfterHeadline(existingFg.id);
      return;
    }

    if (!bgPlate?.src && !thumbnailId) {
      setExportError('No background image found to isolate a subject.');
      return;
    }

    const canUseSavedEndpoint =
      Boolean(thumbnailId) &&
      currentPlateSig !== null &&
      persistedBgPlateRef.current === currentPlateSig;

    setIsMattingSubject(true);
    try {
      const res = canUseSavedEndpoint
        ? await authPost(`/api/thumbnails/${encodeURIComponent(thumbnailId!)}/depth-matte`, {})
        : await authPost('/api/thumbnails/depth-matte', {
            imageUrl: await serializePlateForMatte(bgPlate!.src),
          });
      if (!res.ok) {
        const errBody = await res.json().catch(() => ({} as { error?: string }));
        throw new Error(errBody.error || `Subject matting failed (${res.status})`);
      }
      const data = await res.json() as { foregroundSubjectUrl?: string; plateHash?: string };
      if (!data.foregroundSubjectUrl) {
        throw new Error('Matting response did not include a cutout image.');
      }
      // Drop stale in-flight cutout if user swapped the background plate during matting.
      const latestBg = findBackgroundPlateLayer(layersRef.current);
      const latestBgSig = computePlateSourceSig(layersRef.current);
      if (latestBgSig !== currentPlateSig) {
        return;
      }
      const baseTransform = latestBg?.transform ?? {
        x: 0,
        y: 0,
        width: state.canvas.width,
        height: state.canvas.height,
        rotation: 0,
        scaleX: 1,
        scaleY: 1,
        skewX: 0,
        skewY: 0,
      };
      const baseFilters = latestBg?.filters
        ? { ...latestBg.filters, blur: 0 }
        : {
            brightness: 100,
            contrast: 100,
            saturation: 100,
            hue: 0,
            blur: 0,
            sharpen: 0,
            noise: 0,
            sepia: 0,
            grayscale: 0,
            invert: 0,
          };
      if (existingFg) {
        dispatch({
          type: 'UPDATE_LAYER',
          layerId: existingFg.id,
          updates: {
            src: data.foregroundSubjectUrl,
            visible: true,
            transform: { ...baseTransform },
            filters: baseFilters,
            ...(data.plateHash ? { plateHash: data.plateHash } : {}),
          },
        });
      } else {
        const fgLayer: ImageLayer = resolveSyncedForegroundLayer(
          {
            id: 'foreground-subject',
            name: 'Subject Foreground',
            type: 'image',
            visible: true,
            locked: false,
            opacity: 100,
            blendMode: 'normal',
            transform: { ...baseTransform },
            effects: [],
            src: data.foregroundSubjectUrl,
            ...(data.plateHash ? { plateHash: data.plateHash } : {}),
            originalWidth: state.canvas.width,
            originalHeight: state.canvas.height,
            filters: baseFilters,
          },
          layersRef.current
        );
        dispatch({ type: 'ADD_LAYER', layer: fgLayer });
      }
      lastMattedPlateSigRef.current = currentPlateSig;
      dispatch({ type: 'UPDATE_LAYER', layerId: textLayer.id, updates: { textDepth: 'behind-subject' } });
      reorderAfterHeadline('foreground-subject');
      dispatch({ type: 'SET_SELECTION', selection: { layerIds: [textLayer.id] } });
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Failed to isolate subject');
    } finally {
      setIsMattingSubject(false);
    }
  }, [state.layers, state.layerOrder, state.canvas.width, state.canvas.height, thumbnailId, dispatch]);

  const handleOpenFeedMock = useCallback(() => {
    const domCanvas = document.querySelector('.canvas-wrapper canvas') as HTMLCanvasElement | null;
    if (domCanvas) {
      setFeedMockPreview(safeCanvasToDataURL(domCanvas, 'image/png'));
    }
    setShowFeedMock(true);
  }, []);

  const polishTargetLayer = useMemo<ImageLayer | null>(() => {
    if (selectedLayers.length === 1 && selectedLayers[0].type === 'image') {
      return selectedLayers[0];
    }
    return findBackgroundPlateLayer(state.layers) ?? null;
  }, [selectedLayers, state.layers]);

  const polishTargetIsBackground = useMemo(() => {
    if (!polishTargetLayer) return false;
    const bgPlate = findBackgroundPlateLayer(state.layers);
    return bgPlate?.id === polishTargetLayer.id;
  }, [polishTargetLayer, state.layers]);

  const activePolishMeta = useMemo(() => {
    const meta = polishTargetLayer?.polishMeta;
    if (!polishTargetLayer || !meta) return null;
    // Self-healing invalidation: any external edit mutating layer.src drops stale polish metadata
    if (polishTargetLayer.src !== meta.lastPolishedSrc) return null;
    return meta;
  }, [polishTargetLayer]);

  const activePolishRecipe = useMemo(
    () => (activePolishMeta ? parseBakedRecipe(activePolishMeta.recipe) : null),
    [activePolishMeta]
  );

  const polishSourceUrl = polishTargetLayer
    ? (activePolishMeta?.baseSrc ?? polishTargetLayer.src)
    : null;

  const polishPreserveAlpha = useMemo(() => {
    if (!polishTargetLayer) return true;
    if (polishTargetLayer.id === 'bg-plate') return false;
    const srcLower = (polishSourceUrl ?? '').toLowerCase();
    if (
      polishTargetIsBackground &&
      (srcLower.startsWith('data:image/jpeg') ||
        /\.(jpe?g)(\?|$)/i.test(srcLower))
    ) {
      return false;
    }
    return true;
  }, [polishTargetLayer, polishTargetIsBackground, polishSourceUrl]);
  useEffect(() => {
    if (!showFeedMock) return;
    let rafId = 0;
    rafId = window.requestAnimationFrame(() => {
      const domCanvas = document.querySelector('.canvas-wrapper canvas') as HTMLCanvasElement | null;
      if (domCanvas) {
        setFeedMockPreview(safeCanvasToDataURL(domCanvas, 'image/png'));
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [showFeedMock, state.layers, state.layerOrder, state.canvas, state.adjustments]);

  // Export & single-flight Save state (extracted to hook)
  const isYouTubeMode = platformPreview.platform === 'youtube' || platformPreview.platform === 'youtube-shorts';
  const getScene = useCallback(() => ({
    layers: state.layers,
    layerOrder: state.layerOrder,
    canvas: state.canvas,
    adjustments: state.adjustments,
  }), [state.layers, state.layerOrder, state.canvas, state.adjustments]);

  const {
    exportFormat,
    setExportFormat,
    exportQuality,
    setExportQuality,
    isExporting,
    exportError,
    setExportError,
    lastExportSizeBytes,
    handleExport,
    handleSave: hookHandleSave,
  } = useEditorExport({
    isYouTubeMode,
    shouldWatermark,
    watermarkFreeRemaining,
    refreshSubscription,
    onBeforeExport: handleBeforeExportTextureGate,
    getScene,
  });

  const handleRemoveTexturesAndExport = useCallback(() => {
    const stripped = state.layers.map((l) =>
      l.type === 'text' && l.fillTexture
        ? ({ ...l, fillTexture: null } as TextLayer)
        : l
    );
    for (const l of state.layers) {
      if (l.type === 'text' && l.fillTexture) {
        dispatch({
          type: 'UPDATE_LAYER',
          layerId: l.id,
          updates: { fillTexture: null } as Partial<TextLayer>,
        });
      }
    }
    setTextureExportGate(null);
    setExportError(null);
    void handleExport({ layersOverride: stripped, skipBeforeExport: true });
  }, [state.layers, dispatch, handleExport, setExportError]);

  const handleSave = useCallback(async () => {
    await hookHandleSave({
      thumbnailId,
      adjustments: state.adjustments,
      layers: state.layers,
      layerOrder: state.layerOrder,
      canvas: {
        width: state.canvas.width,
        height: state.canvas.height,
        backgroundColor: state.canvas.backgroundColor,
      },
      getEditVersion: () => editVersionRef.current,
      markSaved,
      onSave: (data) => {
        if (data.savedOnServer) {
          const savedBg = findBackgroundPlateLayer(data.layers);
          persistedBgPlateRef.current = savedBg?.src
            ? `${savedBg.src.length}:${savedBg.src.slice(0, 64)}:${savedBg.src.slice(-32)}`
            : null;
        }
        onSave?.(data);
      },
    });
  }, [hookHandleSave, thumbnailId, state.adjustments, state.layers, state.layerOrder, state.canvas, markSaved, onSave]);

  // Keyboard shortcuts (extracted to hook)
  useEditorKeyboardShortcuts({
    dispatch,
    canUndo,
    canRedo,
    clearSelection,
    selectionLayerIds: state.selection.layerIds,
    layers: state.layers,
    layerOrder: state.layerOrder,
    handleSave,
    handleExport,
    handleClearCanvas,
    setIsFullCanvas,
    onToggleLayersStrip: railMode === 'adaptive' ? toggleLayersStrip : undefined,
  });

  // Video frame handler
  const handleVideoFrameSelect = useCallback((frame: ExtractedFrame) => {
    // Add the extracted frame as an image layer
    addImageLayer(frame.dataUrl, `Video Frame ${formatTimestamp(frame.timestamp)}`);
  }, [addImageLayer]);

  // Chat upload handler — read file as data URL and add as image layer
  const handleChatUpload = useCallback((file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      addImageLayer(reader.result as string, file.name);
    };
    reader.readAsDataURL(file);
  }, [addImageLayer]);

  // Helper to format timestamp
  const formatTimestamp = (seconds: number): string => {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  // Contextual toolbar action handler
  const handleContextualAction = useCallback(async (action: QuickActionType) => {
    if (selectedLayers.length === 0) return;
    
    // Set loading state
    setContextualActionLoading(prev => new Set(prev).add(action));
    
    try {
      // Switch to AI tab and set the appropriate AI tool tab
      openPanelTab('ai');
      
      // Map contextual actions to AI tool tabs
      const actionToTabMap: Record<QuickActionType, string> = {
        'remove-bg': 'remove-bg',
        'upscale': 'upscale',
        'enhance': 'enhance',
        'replace': 'inpaint',
        'expand': 'expand',
        'inpaint': 'inpaint',
        'face-swap': 'face-swap',
        'ai-rewrite': 'ai-text',
        'restyle': 'ai-text',
        'animate': 'enhance',
        'effects': 'enhance',
        'decompose': 'decompose',
        'magic-grab': 'decompose',
        'grab-text': 'decompose',
      };

      if (action === 'decompose') {
        useAIToolsStore.getState().setDecomposeSubMode('quick');
      } else if (action === 'magic-grab') {
        useAIToolsStore.getState().setDecomposeSubMode('magic-grab');
        dispatch({ type: 'SET_TOOL', tool: 'smart-select' });
      } else if (action === 'grab-text') {
        useAIToolsStore.getState().setDecomposeSubMode('grab-text');
      }
      
      const aiTab = actionToTabMap[action];
      if (aiTab) {
        // Type assertion simplified to avoid Babel parsing issues
        useAIToolsStore.getState().setActiveTab(aiTab as 'generate' | 'ai-text' | 'inpaint' | 'remove-bg' | 'face-swap' | 'upscale' | 'enhance' | 'expand' | 'decompose' | 'analyze' | 'vision' | 'vision-search');
      }
      
      // Brief delay for visual feedback
      await new Promise(resolve => setTimeout(resolve, 300));
      
      console.log(`Contextual action triggered: ${action} → AI tab: ${aiTab}`);
    } finally {
      setContextualActionLoading(prev => {
        const next = new Set(prev);
        next.delete(action);
        return next;
      });
    }
  }, [selectedLayers, openPanelTab, dispatch]);

  // Calculate selected layer bounds for contextual toolbar positioning
  const selectedLayerBounds = useMemo(() => {
    if (selectedLayers.length === 0) return null;
    
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    
    selectedLayers.forEach(layer => {
      const { x, y, width, height } = layer.transform;
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + width);
      maxY = Math.max(maxY, y + height);
    });
    
    return {
      x: minX,
      y: minY,
      width: maxX - minX,
      height: maxY - minY,
    };
  }, [selectedLayers]);

  // Platform preview cycle handler
  const cyclePlatformPreview = useCallback(() => {
    const platforms: PlatformPreview[] = ['none', 'youtube', 'youtube-shorts', 'twitch', 'tiktok'];
    const currentIndex = platforms.indexOf(platformPreview.platform);
    const nextPlatform = platforms[(currentIndex + 1) % platforms.length];
    setPlatformPreview(prev => ({ ...prev, platform: nextPlatform }));
  }, [platformPreview.platform]);

  // AI Command Bar: set up the command executor with editor callbacks
  const toggleCommandBar = useCallback(() => {
    setIsCommandBarOpen(prev => !prev);
  }, []);

  const commandExecutor = useCommandExecutor({
    addTextLayer,
    addShapeLayer,
    addImageLayer,
    updateLayer: (layerId: string, updates: Partial<Layer>) => {
      dispatch({ type: 'UPDATE_LAYER', layerId, updates });
    },
    deleteLayer: (layerId: string) => {
      dispatch({ type: 'REMOVE_LAYER', layerId });
    },
    duplicateLayer: (layerId: string) => {
      dispatch({ type: 'DUPLICATE_LAYER', layerId });
    },
    selectLayer,
    reorderLayers: (layerIds: string[]) => {
      dispatch({ type: 'REORDER_LAYERS', layerIds });
    },
    groupLayers: (layerIds: string[]) => {
      dispatch({ type: 'GROUP_LAYERS', layerIds });
    },
    ungroupLayers: (groupId: string) => {
      dispatch({ type: 'UNGROUP_LAYER', groupId });
    },
    callBackendAI,
    getLayers: () => layersRef.current,
    getLayerOrder: () => layerOrderRef.current,
    getSelectedLayerIds: () => selectionRef.current.layerIds,
    getCanvasSize: () => ({ width: state.canvas.width, height: state.canvas.height }),
    startBatch: (label: string) => {
      dispatch({ type: 'BATCH_START', label });
    },
    endBatch: () => {
      dispatch({ type: 'BATCH_END' });
    },
    getCanvasScreenshot: () => {
      const canvas = canvasContainerRef.current?.querySelector('canvas');
      if (!canvas) return null;
      return canvas.toDataURL('image/jpeg', 0.7);
    },
  });

  // AI Chat conversation & actions
  const getCanvasScreenshot = useCallback((): string | null => {
    const canvas = canvasContainerRef.current?.querySelector('canvas');
    if (!canvas) return null;
    const maxDim = 1024;
    const scale = Math.min(maxDim / canvas.width, maxDim / canvas.height, 1);
    if (scale < 1) {
      const offscreen = document.createElement('canvas');
      offscreen.width = Math.round(canvas.width * scale);
      offscreen.height = Math.round(canvas.height * scale);
      const ctx = offscreen.getContext('2d');
      if (!ctx) return safeCanvasToDataURL(canvas, 'image/jpeg', 0.7);
      ctx.drawImage(canvas, 0, 0, offscreen.width, offscreen.height);
      return safeCanvasToDataURL(offscreen, 'image/jpeg', 0.7);
    }
    return safeCanvasToDataURL(canvas, 'image/jpeg', 0.7);
  }, []);
  
  // Fix: Use ref to break circular dependency between chatConversation and chatActionsHook
  // This prevents stale closure where chatActionsHook would be undefined in onActions callback
  const updateActionResultRef = useRef<((
    messageId: string,
    actionIndex: number,
    status: 'pending' | 'executing' | 'success' | 'error',
    error?: string,
    resultText?: string,
  ) => void) | null>(null);
  
  const chatActionsHook = useChatActions({
    commandExecutor: {
      executeAction: commandExecutor.executeAction,
      startBatch: (label: string) => dispatch({ type: 'BATCH_START', label }),
      endBatch: () => dispatch({ type: 'BATCH_END' }),
    },
    updateActionResult: (...args) => updateActionResultRef.current?.(...args),
  });
  
  const suggestionSeqRef = useRef(0);
  const selectionKey = state.selection.layerIds.join(',');
  const selectionKeyRef = useRef(selectionKey);
  selectionKeyRef.current = selectionKey;

  useEffect(() => {
    setSuggestedPanels([]);
  }, [selectionKey]);

  const applySuggestedPanels = useCallback(
    (panels?: AdaptivePanelId[], capturedSelection?: string) => {
      if (
        capturedSelection !== undefined &&
        capturedSelection !== selectionKeyRef.current
      ) {
        return;
      }
      if (!panels || panels.length === 0) {
        setSuggestedPanels([]);
        return;
      }
      setSuggestedPanels(panels);
      const first = panels[0];
      if (first === 'image-ai') {
        openPanelTab('ai');
      } else if (first === 'layers') {
        openPanelTab('layers');
      } else {
        openPanelTab('properties');
      }
    },
    [openPanelTab]
  );

  const handleParseCommandWithHints = useCallback(async (prompt: string) => {
    const reqSeq = ++suggestionSeqRef.current;
    const capturedSelection = selectionKeyRef.current;
    const result = await commandExecutor.parseCommand(prompt);
    if (
      reqSeq === suggestionSeqRef.current &&
      selectionKeyRef.current === capturedSelection
    ) {
      applySuggestedPanels(result.suggestedPanels);
    }
    return result;
  }, [commandExecutor, applySuggestedPanels]);

  const handleDockChat = useCallback(() => {
    setIsPanelCollapsed(false);
    setIsChatCollapsed(false);
    setChatMode('docked');
  }, [setChatMode]);

  const chatConversation = useChatConversation({
    getCanvasContext: commandExecutor.buildContext,
    getCanvasScreenshot,
    platformPreset: platformPreset as PlatformPresetContext | undefined,
    onActions: (actions, messageId) => {
      chatActionsHook.executeActions(actions, messageId);
    },
    onSuggestedPanels: applySuggestedPanels,
  });
  
  // Keep ref in sync with chatConversation's updateActionResult
  updateActionResultRef.current = chatConversation.updateActionResult;

  const toggleChatCollapsed = useCallback(() => {
    setIsChatCollapsed(prev => {
      const next = !prev;
      localStorage.setItem('editor-chat-collapsed', String(next));
      return next;
    });
  }, []);

  // Layouts — Advanced Editor integration
  const layouts = useLayouts();

  const handleApplyLayoutToEditor = useCallback(() => {
    if (!layouts.selectedTemplate || !layouts.compositionState) return;
    const missing = layouts.getMissingSlots();
    if (missing.length > 0) return;

    const { layers: newLayers } = compositionToLayers(
      layouts.selectedTemplate,
      layouts.compositionState,
      { groupId: crypto.randomUUID() }
    );

    // Add each layer to the editor via dispatch
    for (const layer of newLayers) {
      dispatch({ type: 'ADD_LAYER', layer });
    }

    layouts.clearTemplate();
  }, [layouts, dispatch]);

  /**
   * Handle template dropped on canvas from drag-and-drop.
   * Creates layers from the template and adds them to the editor.
   */
  const handleTemplateDropOnCanvas = useCallback((
    template: LayoutPreset,
    compositionState: CompositionState,
    _dropPosition: { x: number; y: number }
  ) => {
    // Generate a shared groupId for all layers from this drop
    const groupId = crypto.randomUUID();

    const { layers: newLayers } = compositionToLayers(
      template,
      compositionState,
      { groupId }
    );

    // Add each layer to the editor
    // Note: drop position is not used for offset since templates have
    // their own coordinate system. Future enhancement could adjust
    // layer positions based on drop point.
    for (const layer of newLayers) {
      dispatch({ type: 'ADD_LAYER', layer });
    }
  }, [dispatch]);

  /**
   * Handle layer dropped on trash zone.
   * Removes the layer (or all layers in its group if groupId is provided).
   */
  const handleLayerDropToTrash = useCallback((layerId: string, groupId?: string) => {
    if (groupId) {
      // Remove all layers in the group
      dispatch({ type: 'REMOVE_LAYERS_BY_GROUP', groupId });
    } else {
      // Remove single layer
      dispatch({ type: 'REMOVE_LAYER', layerId });
    }
  }, [dispatch]);

  /** Remove a template group from the canvas (click, drag handle, or drag-off-canvas) */
  const handleRemoveTemplateGroup = useCallback((groupId: string) => {
    dispatch({ type: 'REMOVE_LAYERS_BY_GROUP', groupId });
    setTemplateDragOutsideInfo(null);
  }, [dispatch]);

  /** Called when a template-group layer is dragged outside the canvas viewport */
  const handleTemplateDragOutside = useCallback((info: { groupId: string; layerCount: number }) => {
    if (!isPanelCollapsed) {
      setTemplateDragOutsideInfo(info);
    }
  }, [isPanelCollapsed]);

  /** Called when cursor re-enters canvas during an outside drag */
  const handleTemplateDragReturn = useCallback(() => {
    setTemplateDragOutsideInfo(null);
  }, []);

  /**
   * Handle filling an upload zone placeholder with an image.
   */
  const handleFillUploadZone = useCallback((
    layerId: string,
    imageSrc: string,
    imageWidth: number,
    imageHeight: number
  ) => {
    dispatch({ type: 'FILL_UPLOAD_ZONE', layerId, imageSrc, imageWidth, imageHeight });
  }, [dispatch]);

  /**
   * Handle clearing a filled upload zone back to placeholder.
   */
  const handleClearUploadZone = useCallback((layerId: string) => {
    dispatch({ type: 'CLEAR_UPLOAD_ZONE', layerId });
  }, [dispatch]);

  /**
   * Get count of layers sharing a groupId (for trash zone confirmation).
   */
  const getGroupLayerCount = useCallback((groupId: string): number => {
    return state.layers.filter(l => l.groupId === groupId).length;
  }, [state.layers]);

  return (
    <TemplateDragDropProvider
      onDropTemplate={handleTemplateDropOnCanvas}
      onDropLayerToTrash={handleLayerDropToTrash}
      canvasWidth={state.canvas.width}
      canvasHeight={state.canvas.height}
    >
    <div className={`thumbnail-studio ${isFullCanvas ? 'thumbnail-studio--fullscreen' : ''}`}>
      {/* Top Toolbar */}
      <header className="editor-toolbar">
        <div className="editor-toolbar__left">
          {onClose && (
            <button className="editor-btn editor-btn--icon" onClick={onClose} title="Close" aria-label="Close">
              <Icons.X />
            </button>
          )}
          <h1 className="editor-toolbar__title">Thumbnail Studio</h1>
          <div className="editor-toolbar__divider" />
          <button 
            className="editor-btn editor-btn--icon" 
            onClick={() => dispatch({ type: 'UNDO' })}
            disabled={!canUndo}
            title="Undo (Ctrl+Z)"
            aria-label="Undo (Ctrl+Z)"
          >
            <Icons.Undo />
          </button>
          <button 
            className="editor-btn editor-btn--icon"
            onClick={() => dispatch({ type: 'REDO' })}
            disabled={!canRedo}
            title="Redo (Ctrl+Y)"
            aria-label="Redo (Ctrl+Y)"
          >
            <Icons.Redo />
          </button>
          <div className="editor-toolbar__divider" />
          <button 
            className="editor-btn editor-btn--icon"
            onClick={handleClearCanvas}
            disabled={state.layers.length === 0}
            title="New Canvas (Ctrl+Shift+N)"
            aria-label="New Canvas (Ctrl+Shift+N)"
          >
            <Icons.FilePlus />
          </button>
          <div className="editor-toolbar__divider" />
          <EditorModeToggle />
          <RailModeToggle railMode={railMode} onChange={setRailMode} />
        </div>

        <div className="editor-toolbar__center">
          {/* Feed Preview — visible in BOTH Simple and Pro modes */}
          <button
            className={`editor-btn ${showFeedMock ? 'editor-btn--accent' : ''}`}
            onClick={handleOpenFeedMock}
            title="Live YouTube Feed Preview (168x94 & 320x180, Dark/Light, collision audit)"
          >
            <Icons.YouTube />
            Feed Preview
          </button>

          {/* Post-Gen Face Polish (0 credits, live WebGL2 on image layer) */}
          <button
            className={`editor-btn ${showFacePolish ? 'editor-btn--accent' : ''}`}
            onClick={() => setShowFacePolish(true)}
            disabled={!polishTargetLayer}
            title="Non-destructive Face Polish on the selected image or background layer (0 credits)"
          >
            <Icons.Sparkles />
            Face Polish
          </button>

          {/* View Controls — hidden in Simple mode */}
          {!isSimpleMode && (
            <>
              <button
                className={`editor-btn ${showAttentionHeatmap ? 'editor-btn--accent' : ''}`}
                onClick={() => setShowAttentionHeatmap(prev => !prev)}
                title="Toggle Attention Heatmap"
              >
                <Icons.Heatmap />
                Heatmap
              </button>
              <button
                className={`editor-btn ${platformPreview.platform !== 'none' ? 'editor-btn--accent' : ''}`}
                onClick={() => cyclePlatformPreview()}
                title={`Platform Preview: ${platformPreview.platform === 'none' ? 'Off' : platformPreview.platform}`}
              >
                {platformPreview.platform === 'youtube' || platformPreview.platform === 'youtube-shorts' ? (
                  <Icons.YouTube />
                ) : platformPreview.platform === 'twitch' ? (
                  <Icons.Twitch />
                ) : platformPreview.platform === 'tiktok' ? (
                  <Icons.TikTok />
                ) : (
                  <Icons.Platform />
                )}
                {platformPreview.platform === 'none' ? 'Platform' : platformPreview.platform}
              </button>
              <button
                className={`editor-btn ${smartGuides.enabled ? 'editor-btn--accent' : ''}`}
                onClick={() => setSmartGuides(prev => ({ ...prev, enabled: !prev.enabled }))}
                title="Toggle Smart Guides"
              >
                <Icons.Guides />
                Guides
              </button>
            </>
          )}
        </div>

        <div className="editor-toolbar__right">
          <button
            className="editor-btn editor-btn--icon"
            onClick={() => setIsFullCanvas(prev => !prev)}
            title={isFullCanvas ? 'Exit fullscreen (F11)' : 'Fullscreen (F11)'}
            aria-label={isFullCanvas ? 'Exit fullscreen (F11)' : 'Fullscreen (F11)'}
          >
            {isFullCanvas ? <Icons.Minimize /> : <Icons.Maximize />}
          </button>
          <div className="editor-toolbar__divider" />
          
          {/* YouTube mode indicator */}
          {isYouTubeMode && (
            <span 
              className="editor-toolbar__youtube-badge"
              title="YouTube mode: JPG export with 2MB max file size"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '4px',
                padding: '2px 8px',
                backgroundColor: '#ff0000',
                color: 'white',
                borderRadius: '4px',
                fontSize: '11px',
                fontWeight: 600,
              }}
            >
              <Icons.YouTube />
              2MB Max
            </span>
          )}
          
          <select
            value={exportFormat}
            onChange={(e) => setExportFormat(e.target.value as 'png' | 'jpg' | 'webp')}
            className="editor-toolbar__select"
            aria-label="Export format"
            title={isYouTubeMode ? 'YouTube requires JPG for best compatibility (auto-selected)' : 'Export format'}
          >
            <option value="png">PNG</option>
            <option value="jpg">{isYouTubeMode ? 'JPG (YouTube)' : 'JPG'}</option>
            {!isYouTubeMode && <option value="webp">WebP</option>}
          </select>
          {lastExportSizeBytes !== null && (
            <span
              title="Last export size"
              style={{
                fontSize: '11px',
                color: lastExportSizeBytes > 2 * 1024 * 1024 && isYouTubeMode ? '#f87171' : '#94a3b8',
              }}
            >
              {(lastExportSizeBytes / 1024).toFixed(0)} KB
            </span>
          )}
          {(exportFormat === 'jpg' || exportFormat === 'webp') && (
            <div className="editor-toolbar__quality">
              <span className="editor-toolbar__quality-label">{exportQuality}%</span>
              <input
                type="range"
                min="10"
                max="100"
                value={exportQuality}
                onChange={(e) => setExportQuality(parseInt(e.target.value))}
                className="editor-toolbar__quality-slider"
                aria-label="Export quality"
                title={isYouTubeMode ? 'Quality (auto-adjusts to stay under 2MB)' : 'Quality'}
              />
            </div>
          )}
          <button 
            className={`editor-btn ${isYouTubeMode ? 'editor-btn--youtube' : ''}`}
            onClick={() => void handleExport()}
            disabled={isExporting}
            title={isYouTubeMode ? 'Export YouTube-ready thumbnail (JPG, max 2MB)' : 'Export thumbnail'}
            style={isYouTubeMode ? { borderColor: '#ff0000' } : undefined}
          >
            <Icons.Download />
            {isExporting ? 'Exporting...' : isYouTubeMode ? 'Export for YouTube' : 'Export'}
          </button>
          <button className="editor-btn editor-btn--primary" onClick={handleSave}>
            <Icons.Save />
            Save
          </button>
          
          {/* Export error toast */}
          {textureExportGate && (
            <div
              role="alert"
              style={{
                position: 'absolute',
                top: '100%',
                right: '8px',
                marginTop: '8px',
                padding: '10px 12px',
                backgroundColor: '#1E1B2E',
                border: '1px solid rgba(245,158,11,0.55)',
                color: '#FDE68A',
                borderRadius: '8px',
                fontSize: '12px',
                maxWidth: '340px',
                boxShadow: '0 8px 24px rgba(0,0,0,0.45)',
                zIndex: 110,
                lineHeight: 1.4,
              }}
            >
              <div style={{ fontWeight: 700, marginBottom: 6 }}>
                {textureExportGate.message}
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <a
                  href="/dashboard/pricing"
                  style={{
                    color: '#0F172A',
                    background: '#FBBF24',
                    padding: '4px 10px',
                    borderRadius: 6,
                    fontWeight: 700,
                    fontSize: 11,
                    textDecoration: 'none',
                  }}
                >
                  Upgrade to {textureExportGate.requiredTier === 'ultra_pro' ? 'Ultra Pro' : 'Creator Pro'}
                </a>
                <button
                  type="button"
                  onClick={handleRemoveTexturesAndExport}
                  style={{
                    color: '#E5E7EB',
                    background: 'rgba(255,255,255,0.08)',
                    border: '1px solid rgba(255,255,255,0.2)',
                    padding: '4px 10px',
                    borderRadius: 6,
                    fontSize: 11,
                    cursor: 'pointer',
                  }}
                >
                  Remove textures &amp; export free
                </button>
                <button
                  type="button"
                  onClick={() => setTextureExportGate(null)}
                  style={{
                    marginLeft: 'auto',
                    background: 'none',
                    border: 'none',
                    cursor: 'pointer',
                    color: '#9CA3AF',
                  }}
                >
                  ✕
                </button>
              </div>
            </div>
          )}
          {exportError && !textureExportGate && (
            <div 
              className="editor-toolbar__export-error"
              style={{
                position: 'absolute',
                top: '100%',
                right: '8px',
                marginTop: '8px',
                padding: '8px 12px',
                backgroundColor: '#fee2e2',
                color: '#dc2626',
                borderRadius: '6px',
                fontSize: '12px',
                maxWidth: '300px',
                boxShadow: '0 4px 12px rgba(0,0,0,0.15)',
                zIndex: 100,
              }}
            >
              ⚠️ {exportError}
              <button
                onClick={() => setExportError(null)}
                style={{
                  marginLeft: '8px',
                  background: 'none',
                  border: 'none',
                  cursor: 'pointer',
                  color: '#dc2626',
                }}
              >
                ✕
              </button>
            </div>
          )}
        </div>
      </header>

      {/* Main content */}
      <div className="editor-main">
        {/* Left Tools Panel */}
        <ToolsPanel
          activeTool={state.activeTool}
          toolSettings={state.toolSettings}
          onToolSelect={handleToolSelect}
          onSettingsChange={(settings) => dispatch({ type: 'UPDATE_TOOL_SETTINGS', settings })}
        />

        {/* Canvas Area with Floating Toolbar - Wrapped in CanvasDropZone for template drag-drop */}
        <CanvasDropZone>
        <div ref={canvasContainerRef} className="canvas-area-wrapper">
          {isHydratingImage && (
            <div
              role="status"
              aria-busy="true"
              aria-live="polite"
              style={{
                position: 'absolute',
                inset: 0,
                zIndex: 40,
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                background: 'rgba(10, 10, 20, 0.55)',
                color: '#e5e7eb',
                fontSize: 13,
                pointerEvents: 'all',
              }}
            >
              Loading image...
            </div>
          )}
          <CanvasWithDragPreview
            state={state}
            documentKey={thumbnailData?.id || initialImage || 'blank'}
            fontRevision={customFontRenderTick}
            onZoomChange={handleZoomChange}
            onPanChange={handlePanChange}
            onLayerSelect={handleLayerSelect}
            onDrawingUpdate={handleDrawingUpdate}
            onShapeCreate={handleShapeCreate}
            onTextCreate={handleTextCreate}
            onColorPick={handleColorPick}
            onFillArea={handleFillArea}
            onCrop={handleCrop}
            onToolChange={handleToolChange}
            onLayerMove={handleLayerMove}
            onLayerMoveSilent={handleLayerMoveSilent}
            onGroupMove={handleGroupMove}
            onLayerTransformChange={handleUpdateLayer}
            onLayerTransformSilent={handleUpdateLayerSilent}
            onImageDrop={(file) => void handleIngestBlobAsLayer(file, file.name || 'Dropped Image')}
            onGradientApply={handleGradientApply}
            editingTextLayerId={editingTextLayerId}
            onTextEditStart={handleTextEditStart}
            onTextEditEnd={handleTextEditEnd}
            onTextContentChange={handleTextContentChange}
            onFillUploadZone={handleFillUploadZone}
            onClearUploadZone={handleClearUploadZone}
            onRemoveTemplateGroup={handleRemoveTemplateGroup}
            onTemplateDragOutside={handleTemplateDragOutside}
            onTemplateDragReturn={handleTemplateDragReturn}
          />
          
          {/* Cutting-edge Canvas Overlays */}
          {/* Smart Guides - shows optimal positioning */}
          {smartGuides.enabled && (
            <SmartGuides
              config={smartGuides}
              canvasWidth={state.canvas.width}
              canvasHeight={state.canvas.height}
              platform={platformPreview.platform}
              draggedLayer={selectedLayers.length === 1 ? selectedLayers[0] : null}
              snapThreshold={10}
            />
          )}
          
          {/* Attention Heatmap - shows viewer focus areas */}
          {showAttentionHeatmap && (
            <AttentionHeatmap
              enabled={showAttentionHeatmap}
              layers={state.layers}
              canvasWidth={state.canvas.width}
              canvasHeight={state.canvas.height}
              canvasZoom={state.canvas.zoom}
              canvasPan={{ x: state.canvas.panX, y: state.canvas.panY }}
              onAttentionCalculated={setAttentionData}
            />
          )}
          
          {/* Platform Preview - shows how thumbnail appears on platforms */}
          {platformPreview.platform !== 'none' && (
            <PlatformPreviewOverlay
              config={platformPreview}
              canvasWidth={state.canvas.width}
              canvasHeight={state.canvas.height}
              onConfigChange={(updates) => setPlatformPreview(prev => ({ ...prev, ...updates }))}
            />
          )}
          
          {/* Contextual Quick Actions Toolbar */}
          {showContextualToolbar && selectedLayers.length > 0 && selectedLayerBounds && (
            <ContextualToolbar
              selectedLayers={selectedLayers}
              layerBounds={selectedLayerBounds}
              canvasZoom={state.canvas.zoom}
              canvasPan={{ x: state.canvas.panX, y: state.canvas.panY }}
              onAction={handleContextualAction}
              loadingActions={contextualActionLoading}
              containerRef={canvasContainerRef}
            />
          )}
          
          {/* Floating toolbar for selected layers (existing) */}
          {selectedLayers.length > 0 && (
            <FloatingLayerToolbar
              selectedLayers={selectedLayers}
              onUpdateLayer={handleUpdateLayer}
              canvasContainerRef={canvasContainerRef}
              canvasZoom={state.canvas.zoom}
              canvasPan={{ x: state.canvas.panX, y: state.canvas.panY }}
            />
          )}
          
          {/* Trash Zone - appears when dragging a layer for removal */}
          <TrashDropZone
            getGroupLayerCount={getGroupLayerCount}
          />
          
          {/* AI Command Bar Trigger Button */}
          <Tooltip
            content="Quick one-shot AI commands — describe what you want and it executes immediately. No conversation history."
            side="top"
            sideOffset={8}
          >
            <button
              className="ai-command-trigger"
              onClick={toggleCommandBar}
            >
              <Icons.Sparkles />
              <span>Ask AI</span>
              <span className="ai-command-trigger-shortcut">Ctrl+K</span>
            </button>
          </Tooltip>

          {/* Frosted 88%-opaque draggable floating AI Chat pill (collapsed by default) */}
          {chatMode === 'floating' && (
            <FloatingChatOverlay
              canvasContainerRef={canvasContainerRef}
              messages={chatConversation.messages}
              isStreaming={chatConversation.isStreaming}
              onSend={chatConversation.sendMessage}
              onStop={chatConversation.stopStreaming}
              onClear={chatConversation.clearMessages}
              selectedLayers={selectedLayers}
              platformPreset={platformPreset as PlatformPresetContext | undefined}
              onUpload={handleChatUpload}
              onConfirmActions={chatConversation.confirmActions}
              onDismissActions={chatConversation.dismissActions}
              onToggleDockMode={handleDockChat}
            />
          )}

          {/* Smart Select Tool - AI-powered object selection */}
          <SmartSelectTool
            enabled={state.activeTool === 'smart-select'}
            canvasWidth={state.canvas.width}
            canvasHeight={state.canvas.height}
            canvasZoom={state.canvas.zoom}
            canvasPan={{ x: state.canvas.panX, y: state.canvas.panY }}
            smartSelection={smartSelection}
            onSelectionChange={setSmartSelection}
            onClearSelection={clearSmartSelection}
            getCanvasImage={async () => {
              // Get canvas image from CanvasEngine
              const canvas = canvasContainerRef.current?.querySelector('canvas');
              if (!canvas) return null;
              return safeCanvasToDataURL(canvas, 'image/png').split(',')[1];
            }}
            onSegment={async (request) => {
              // Route segmentation through the backend API (keeps API keys server-side)
              // Supports two modes:
              // - 'interactive': When points/clicks provided, uses SAM 2 Video for click-to-select
              // - 'auto': When no points, uses SAM 2 for grid-based auto-detection
              try {
                const hasClicks = request.points && request.points.length > 0;
                const mode = hasClicks ? 'interactive' : 'auto';
                
                const requestBody: Record<string, unknown> = {
                  image: request.image,
                  mode,
                };

                if (hasClicks) {
                  // Interactive mode: preserve foreground (1) vs background/Alt+click (0)
                  requestBody.clicks = request.points.map((p) => ({
                    x: p.x,
                    y: p.y,
                    label: p.label === 'background' ? 0 : 1,
                  }));
                }

                const response = await authPost(
                  '/api/thumbnails/ai/segment',
                  requestBody
                );

                if (!response.ok) {
                  const data = await response.json().catch(() => ({}));
                  throw new Error(data.error || `Segment failed (${response.status})`);
                }

                const data = await response.json();

                if (data.success && data.masks && data.masks.length > 0) {
                  const mask = data.masks[0];
                  let maskBase64 = '';

                  if (mask.url) {
                    // Fetch mask image from Replicate URL and convert to base64
                    const maskResponse = await fetch(mask.url);
                    const blob = await maskResponse.blob();
                    maskBase64 = await new Promise<string>((resolve) => {
                      const reader = new FileReader();
                      reader.onloadend = () => {
                        const base64 = (reader.result as string).split(',')[1];
                        resolve(base64);
                      };
                      reader.readAsDataURL(blob);
                    });
                  }

                  return {
                    mask: maskBase64,
                    bounds: { x: 0, y: 0, width: 0, height: 0 },
                  };
                }

                // Also check combinedMask from backend response (auto mode)
                if (data.success && data.combinedMask) {
                  const maskResponse = await fetch(data.combinedMask);
                  const blob = await maskResponse.blob();
                  const maskBase64 = await new Promise<string>((resolve) => {
                    const reader = new FileReader();
                    reader.onloadend = () => {
                      const base64 = (reader.result as string).split(',')[1];
                      resolve(base64);
                    };
                    reader.readAsDataURL(blob);
                  });

                  return {
                    mask: maskBase64,
                    bounds: { x: 0, y: 0, width: 0, height: 0 },
                  };
                }

                return null;
              } catch (error) {
                console.error('SAM segmentation error:', error);
                return null;
              }
            }}
            onMagicGrab={async ({ points, eraseFromSource }) => {
              const targetLayer = selectedLayers.find(
                (l): l is ImageLayer => l.type === 'image'
              );
              const sourceSize = targetLayer
                ? {
                    width: targetLayer.originalWidth || targetLayer.transform.width,
                    height: targetLayer.originalHeight || targetLayer.transform.height,
                  }
                : { width: state.canvas.width, height: state.canvas.height };

              const sourceTransform = targetLayer
                ? { ...targetLayer.transform }
                : {
                    x: 0,
                    y: 0,
                    width: state.canvas.width,
                    height: state.canvas.height,
                    rotation: 0,
                    scaleX: 1,
                    scaleY: 1,
                    skewX: 0,
                    skewY: 0,
                  };

              const image = targetLayer
                ? targetLayer.src
                : (() => {
                    const c = canvasContainerRef.current?.querySelector('canvas');
                    return c ? safeCanvasToDataURL(c, 'image/png') : '';
                  })();

              if (!image) throw new Error('No image source available for Magic Grab');

              const mappedClicks = points.map(p => {
                const local = canvasPointToLayerLocal(
                  { x: p.x, y: p.y },
                  sourceTransform,
                  sourceSize
                );
                return {
                  x: Math.round(local.x),
                  y: Math.round(local.y),
                  label: p.label === 'background' ? 0 : 1,
                };
              });

              const response = await authPost('/api/thumbnails/ai/magic-grab', {
                image,
                clicks: mappedClicks,
                eraseFromSource,
              });
              if (!response.ok) {
                const errData = await response.json().catch(() => ({}));
                throw new Error(errData.error || `Magic Grab failed (${response.status})`);
              }
              const data = await response.json();
              if (!data.success || !data.grabbedLayer) {
                throw new Error('Could not extract selected object');
              }

              const actualSourceSize = data.sourceSize || sourceSize;
              const childTransform = localBboxToCanvasTransform(
                data.grabbedLayer.bounds,
                sourceTransform,
                actualSourceSize
              );
              const childSrc =
                data.grabbedLayer.imageUrl || data.grabbedLayer.imageBase64;
              if (!childSrc) throw new Error('Magic Grab returned empty image');

              startBatch('Magic Grab');
              try {
                if (targetLayer && data.updatedSourceImageUrl) {
                  handleLayerUpdate(targetLayer.id, {
                    src: data.updatedSourceImageUrl,
                  } as Partial<ImageLayer>);
                }
                addImageLayer(childSrc, data.grabbedLayer.name || 'Grabbed Object', false, {
                  transform: childTransform,
                  originalWidth: data.grabbedLayer.bounds.width,
                  originalHeight: data.grabbedLayer.bounds.height,
                });
                dispatch({ type: 'SET_TOOL', tool: 'select' });
              } finally {
                endBatch();
              }
            }}
          />
        </div>
        </CanvasDropZone>

        {/* Toggle panel button (visible when collapsed or in fullscreen) */}
        {(isPanelCollapsed || isFullCanvas) && !isFullCanvas && (
          <button
            type="button"
            className="toggle-panels-btn"
            aria-label="Expand right panel"
            title="Expand panel"
            onClick={() => setIsPanelCollapsed(false)}
            style={{ right: 0 }}
          >
            <Icons.ChevronLeft />
          </button>
        )}

        {/* Right Panels */}
        {!isFullCanvas && (
          <aside className={`panels-container ${isPanelCollapsed ? 'panels-container--collapsed' : ''}`}>
            {!isPanelCollapsed && (
              <>
                {railMode === 'adaptive' ? (
                  <AdaptiveToolRail
                    layers={state.layers}
                    layerOrder={state.layerOrder}
                    selection={state.selection}
                    selectedLayers={selectedLayers}
                    adjustments={state.adjustments}
                    layouts={layouts}
                    isLayersStripOpen={isLayersStripOpen}
                    onToggleLayersStrip={toggleLayersStrip}
                    onCollapseRail={() => setIsPanelCollapsed(true)}
                    suggestedPanels={suggestedPanels}
                    onDismissSuggestedPanels={() => setSuggestedPanels([])}
                    activeUtilityTab={adaptiveUtilityTab}
                    onSelectUtilityTab={setAdaptiveUtilityTab}
                    onLayerSelect={selectLayer}
                    onLayerVisibilityToggle={handleLayerVisibilityToggle}
                    onLayerLockToggle={handleLayerLockToggle}
                    onLayerReorder={handleLayerReorder}
                    onLayerDelete={handleLayerDelete}
                    onLayerDuplicate={handleLayerDuplicate}
                    onLayerUpdate={handleLayerUpdate}
                    onAddLayer={handleAddLayer}
                    onGroupLayers={handleGroupLayers}
                    onMergeLayers={handleMergeLayers}
                    onAddImageLayer={addImageLayer}
                    onAddTextLayer={addTextLayer}
                    onAddStyledTextLayer={addStyledTextLayer}
                    onStartBatch={startBatch}
                    onEndBatch={endBatch}
                    onActivateSmartSelect={() => dispatch({ type: 'SET_TOOL', tool: 'smart-select' })}
                    onFrameSelect={handleVideoFrameSelect}
                    onApplyLayoutToEditor={handleApplyLayoutToEditor}
                    onUpdateAdjustments={updateAdjustments}
                    onAddScrim={handleAddScrim}
                    onAddFrameBorder={handleAddFrameBorder}
                    onAddHeaderBar={handleAddHeaderBar}
                    onAddSocialCard={handleAddSocialCard}
                    onToggleTheme={handleToggleTheme}
                    onToggleBehindSubject={(layer) => void handleToggleBehindSubject(layer)}
                    isMattingSubject={isMattingSubject}
                    onAddCallout={handleAddCallout}
                    onAddBuiltinLogo={handleAddBuiltinLogo}
                    onUploadLogoFile={(file) => void handleIngestBlobAsLayer(file, file.name || 'Logo')}
                    savedStylesEnabled={canSaveStyles && savedStylesEnabled}
                    savedTypographyStyles={savedTypographyStyles}
                    savedStylesLimit={savedStylesLimit}
                    savedStylesTier={savedStylesTier}
                    onSaveTypographyStyle={handleSaveTypographyStyle}
                    onDeleteTypographyStyle={handleDeleteTypographyStyle}
                    onRefreshTypographyStyles={refreshSavedTypographyStyles}
                    textureFillsEnabled={canUseTextureFills && textureFillsEnabled}
                    textureMode={textureMode}
                    customTextures={customTextures}
                    customTextureLimit={customTextureLimit}
                    onUploadTextTexture={handleUploadTextTexture}
                    onDeleteTextTexture={handleDeleteTextTexture}
                    customFontsEnabled={canUploadCustomFonts && customFontsEnabled}
                    customFonts={customFonts}
                    customFontLimit={customFontLimit}
                    canUploadCustomFontTier={canUploadCustomFontTier}
                    onUploadCustomFont={handleUploadCustomFont}
                    onDeleteCustomFont={handleDeleteCustomFont}
                  />
                ) : (
                  <>
                {/* Panel tabs */}
                <div className="panels-tabs">
                  <button
                    className={`panels-tab ${activeTab === 'layers' ? 'panels-tab--active' : ''}`}
                    onClick={() => setActiveTab('layers')}
                  >
                    <Icons.Layers />
                    Layers
                  </button>
                  <button
                    className={`panels-tab ${activeTab === 'video' ? 'panels-tab--active' : ''}`}
                    onClick={() => setActiveTab('video')}
                  >
                    <Icons.Video />
                    Video
                  </button>
                  <button
                    className={`panels-tab ${activeTab === 'ai' ? 'panels-tab--active' : ''}`}
                    onClick={() => setActiveTab('ai')}
                  >
                    <Icons.Sparkles />
                    AI
                  </button>
                  <button
                    className={`panels-tab ${activeTab === 'layouts' ? 'panels-tab--active' : ''}`}
                    onClick={() => setActiveTab('layouts')}
                  >
                    <Icons.Layout />
                    Layouts
                  </button>
                  <button
                    className={`panels-tab ${activeTab === 'adjust' ? 'panels-tab--active' : ''}`}
                    onClick={() => setActiveTab('adjust')}
                  >
                    <Icons.Sliders />
                    Adjust
                  </button>
                  <button
                    className={`panels-tab ${activeTab === 'properties' ? 'panels-tab--active' : ''}`}
                    onClick={() => setActiveTab('properties')}
                  >
                    <Icons.Settings />
                    Props
                  </button>
                  <button
                    type="button"
                    aria-label="Collapse panel"
                    title="Collapse panel"
                    onClick={() => setIsPanelCollapsed(true)}
                    style={{
                      width: 32,
                      background: 'transparent',
                      border: 'none',
                      color: 'var(--editor-text-secondary)',
                      cursor: 'pointer',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    <Icons.ChevronRight />
                  </button>
                </div>

                {/* Panel content */}
                <div className="panel-content">
                  {activeTab === 'layers' && (
                    <LayersPanel
                      layers={state.layers}
                      layerOrder={state.layerOrder}
                      selection={state.selection}
                      onLayerSelect={selectLayer}
                      onLayerVisibilityToggle={handleLayerVisibilityToggle}
                      onLayerLockToggle={handleLayerLockToggle}
                      onLayerReorder={handleLayerReorder}
                      onLayerDelete={handleLayerDelete}
                      onLayerDuplicate={handleLayerDuplicate}
                      onLayerUpdate={handleLayerUpdate}
                      onAddLayer={handleAddLayer}
                      onGroupLayers={handleGroupLayers}
                      onMergeLayers={handleMergeLayers}
                    />
                  )}
                  {activeTab === 'video' && (
                    <VideoFrameExtractor
                      onFrameSelect={handleVideoFrameSelect}
                      onAddToCanvas={addImageLayer}
                    />
                  )}
                  {activeTab === 'ai' && (
                    <div className="ai-tab-content">
                      <AIToolsPanel
                        selectedLayers={selectedLayers}
                        onAddImageLayer={addImageLayer}
                        onAddTextLayer={addTextLayer}
                        onAddStyledTextLayer={addStyledTextLayer}
                        onUpdateLayer={handleLayerUpdate}
                        onStartBatch={startBatch}
                        onEndBatch={endBatch}
                        onActivateSmartSelect={() => dispatch({ type: 'SET_TOOL', tool: 'smart-select' })}
                      />
                    </div>
                  )}
                  {activeTab === 'layouts' && (
                    <TemplateResetDropZone>
                    <div className="layouts-tab-content">
                      <div className="composition-section">
                        {layouts.selectedTemplate && layouts.compositionState ? (
                          <div className="composition-active">
                            <SlotEditor
                              template={layouts.selectedTemplate}
                              compositionState={layouts.compositionState}
                              onFillSlot={layouts.fillSlot}
                              onClearSlot={layouts.clearSlot}
                              onFillTextSlot={layouts.fillTextSlot}
                              onClearTextSlot={layouts.clearTextSlot}
                            />
                            <div className="composition-actions">
                              <button
                                className="editor-btn editor-btn--secondary"
                                onClick={() => layouts.clearTemplate()}
                              >
                                Cancel
                              </button>
                              <button
                                className="editor-btn editor-btn--primary"
                                onClick={handleApplyLayoutToEditor}
                                disabled={!layouts.isComplete()}
                                title={layouts.getMissingSlots().length > 0
                                  ? `Missing: ${layouts.getMissingSlots().join(', ')}`
                                  : 'Add layout layers to editor'
                                }
                              >
                                Add to Canvas
                              </button>
                            </div>
                          </div>
                        ) : (
                          <TemplatePicker
                            templates={layouts.filteredTemplates}
                            selectedTemplateId={null}
                            categoryFilter={layouts.categoryFilter}
                            searchQuery={layouts.searchQuery}
                            onCategoryChange={layouts.setCategoryFilter}
                            onSearchChange={layouts.setSearchQuery}
                            onSelectTemplate={layouts.selectTemplate}
                            onClearTemplate={layouts.clearTemplate}
                          />
                        )}
                      </div>
                    </div>
                    </TemplateResetDropZone>
                  )}
                  {activeTab === 'adjust' && (
                    <div className="properties-panel">
                      <AdjustmentsPanel
                        adjustments={state.adjustments}
                        onChange={updateAdjustments}
                      />
                    </div>
                  )}
                  {activeTab === 'properties' && (
                    <div className="properties-panel">
                      <PropertiesPanel
                        selectedLayers={selectedLayers}
                        onUpdateLayer={handleUpdateLayer}
                        onAddScrim={handleAddScrim}
                        onAddFrameBorder={handleAddFrameBorder}
                        onAddHeaderBar={handleAddHeaderBar}
                        onAddSocialCard={handleAddSocialCard}
                        onToggleTheme={handleToggleTheme}
                        onToggleBehindSubject={(layer) => void handleToggleBehindSubject(layer)}
                        isMattingSubject={isMattingSubject}
                        onAddCallout={handleAddCallout}
                        onAddBuiltinLogo={handleAddBuiltinLogo}
                        onUploadLogoFile={(file) => void handleIngestBlobAsLayer(file, file.name || 'Logo')}
                        savedStylesEnabled={canSaveStyles && savedStylesEnabled}
                        savedTypographyStyles={savedTypographyStyles}
                        savedStylesLimit={savedStylesLimit}
                        savedStylesTier={savedStylesTier}
                        onSaveTypographyStyle={handleSaveTypographyStyle}
                        onDeleteTypographyStyle={handleDeleteTypographyStyle}
                        onRefreshTypographyStyles={refreshSavedTypographyStyles}
                        textureFillsEnabled={canUseTextureFills && textureFillsEnabled}
                        textureMode={textureMode}
                        customTextures={customTextures}
                        customTextureLimit={customTextureLimit}
                        onUploadTextTexture={handleUploadTextTexture}
                        onDeleteTextTexture={handleDeleteTextTexture}
                        customFontsEnabled={canUploadCustomFonts && customFontsEnabled}
                        customFonts={customFonts}
                        customFontLimit={customFontLimit}
                        canUploadCustomFontTier={canUploadCustomFontTier}
                        onUploadCustomFont={handleUploadCustomFont}
                        onDeleteCustomFont={handleDeleteCustomFont}
                      />
                    </div>
                  )}
                </div>
                  </>
                )}

                {chatMode === 'docked' && (
                  <>
                    {/* Draggable divider between tab content and chat */}
                    <div
                      className="chat-divider"
                      onDoubleClick={toggleChatCollapsed}
                      title="Double-click to toggle chat"
                    />

                    {/* AI Chat Section (docked mode) */}
                    <ChatPanel
                      messages={chatConversation.messages}
                      isStreaming={chatConversation.isStreaming}
                      onSend={chatConversation.sendMessage}
                      onStop={chatConversation.stopStreaming}
                      onClear={chatConversation.clearMessages}
                      selectedLayers={selectedLayers}
                      isCollapsed={isChatCollapsed}
                      onToggleCollapse={toggleChatCollapsed}
                      onUpload={handleChatUpload}
                      onConfirmActions={chatConversation.confirmActions}
                      onDismissActions={chatConversation.dismissActions}
                      dockMode="docked"
                      onToggleDockMode={() => setChatMode('floating')}
                    />
                  </>
                )}
              </>
            )}

            {/* Drag-off-canvas removal overlay */}
            {templateDragOutsideInfo && (
              <div className="sidebar-removal-overlay">
                <svg
                  width="32"
                  height="32"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="rgba(99, 102, 241, 0.95)"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <polyline points="9 14 4 9 9 4" />
                  <path d="M20 20v-7a4 4 0 0 0-4-4H4" />
                </svg>
                <span className="sidebar-removal-overlay__text">
                  Release to remove template
                </span>
                <span className="sidebar-removal-overlay__count">
                  {templateDragOutsideInfo.layerCount} layer{templateDragOutsideInfo.layerCount !== 1 ? 's' : ''}
                </span>
              </div>
            )}
          </aside>
        )}
      </div>

      {/* Live YouTube Feed Preview Modal */}
      <YouTubeFeedMockModal
        isOpen={showFeedMock}
        onClose={() => setShowFeedMock(false)}
        previewDataUrl={feedMockPreview}
        layers={state.layers}
        canvasWidth={state.canvas.width}
        canvasHeight={state.canvas.height}
        initialTitle={thumbnailData?.title || platformPreview.titleText || 'Your Video Title'}
        durationText={platformPreview.durationText || '12:34'}
      />

      {/* In-Context Post-Gen Face Polish Modal (0 credits, live WebGL2) */}
      <FacePolishModal
        open={showFacePolish}
        sourceImageUrl={polishSourceUrl}
        initialRecipe={activePolishRecipe}
        initialTargetFace={activePolishMeta?.targetFace ?? 'all'}
        preserveAlpha={polishPreserveAlpha}
        title={
          polishTargetLayer
            ? `Face Polish · ${polishTargetLayer.name}`
            : 'Face Polish'
        }
        onOpenChange={setShowFacePolish}
        onApply={({ dataUrl, recipe, targetFace, appliedAiPassUrl }) => {
          if (!polishTargetLayer) return;
          const nextBaseSrc =
            appliedAiPassUrl ??
            activePolishMeta?.baseSrc ??
            polishTargetLayer.src;
          handleUpdateLayer(polishTargetLayer.id, {
            src: dataUrl,
            polishMeta: {
              baseSrc: nextBaseSrc,
              lastPolishedSrc: dataUrl,
              recipe: recipe as unknown as Record<string, unknown>,
              targetFace,
            },
          });
        }}
      />

      {/* AI Command Bar Modal */}
      <AICommandBar
        isOpen={isCommandBarOpen}
        onToggle={toggleCommandBar}
        onParseCommand={handleParseCommandWithHints}
        onExecuteAll={commandExecutor.executeAll}
        isLoading={isAILoading}
      />

      {/* Clear Canvas Confirmation Dialog */}
      {showClearConfirm && (
        <div
          className="editor-dialog-overlay"
          role="presentation"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowClearConfirm(false);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setShowClearConfirm(false);
          }}
        >
          <div
            className="editor-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="clear-canvas-dialog-title"
          >
            <h3 id="clear-canvas-dialog-title" className="editor-dialog__title">Clear Canvas</h3>
            <p className="editor-dialog__message">This will remove all layers and reset the history. Canvas dimensions and settings will be preserved. This action cannot be undone.</p>
            <div className="editor-dialog__actions">
              <button
                ref={clearCancelBtnRef}
                type="button"
                className="editor-btn"
                onClick={() => setShowClearConfirm(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="editor-btn editor-btn--danger"
                onClick={confirmClearCanvas}
              >
                Clear Canvas
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
    </TemplateDragDropProvider>
  );
};

export default ThumbnailStudio;
