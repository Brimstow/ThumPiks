import React, { useRef, useEffect, useLayoutEffect, useCallback, useState, useMemo } from 'react';
import type { EditorState, Layer, LayerTransform, LayerEffect, GroupLayer, TextLayer, ImageLayer, ShapeLayer, DrawingLayer, DrawingPath } from '../types/editor.types';
import { parseTextShadow } from '../../../constants/text-styles';
import { INLINE_EDIT_STYLES } from '../../../hooks/useInlineTextEdit';
import { UploadZoneOverlay } from './UploadZoneOverlay';
import { TemplateGroupDragHandle } from '../../../features/drag-drop/components/TemplateGroupDragHandle';
import type { LayoutPreset } from '../../../features/composition-templates/types';
import { getSrgbContext } from './scratchCanvasPool';
import { preloadLayerTextures } from './textTextureCache';
import {
  ensureFontsLoaded,
  renderEnhancedTextLayer,
  computeCenteredCurvedLayout,
  hitTestCurvedText,
  isRtlText,
  TEXT_BOX_PAD_X,
  TEXT_BOX_PAD_Y,
} from './textRenderEngine';
import {
  applyPostDrawEffects,
  applyPreDrawEffects,
  resetEffectState,
} from './layerEffects';
import {
  renderEnhancedImageLayer,
  renderCalloutShape,
  renderFrameBorderLayer,
  renderHeaderBarLayer,
  renderSocialCardLayer,
  resolveSyncedForegroundLayer,
} from './cutoutCompositor';
import { renderScrimLayer } from './scrimContrast';
import {
  isAnyModalOpen,
  isEditableElement,
  isImeComposing,
  isInteractiveControl,
  isReservedEditorShortcut,
} from '../../../utils/keyboardGuards';
import {
  getHandlePositions,
  getHandleCursor,
  hitTestHandles,
  hitTestRotatedBox,
  computeRotatedAngle,
  computeResizedLayerUpdates,
  canvasToLocal,
  localToCanvas,
  shouldHideSideHandles,
  ROTATE_HANDLE_OFFSET,
  type HandleId,
} from './transformHandles';

const MIN_ZOOM = 0.02;

const isCurvedOrWarpedText = (layer: TextLayer): boolean =>
  (layer.curve ?? 0) !== 0 || (layer.warpType ?? 'none') !== 'none';

interface CanvasEngineProps {
  state: EditorState;
  onZoomChange: (zoom: number) => void;
  onPanChange: (panX: number, panY: number) => void;
  onLayerSelect: (layerId: string | null) => void;
  onDrawingUpdate?: (paths: DrawingPath[]) => void;
  onShapeCreate?: (shapeType: 'rectangle' | 'ellipse' | 'line' | 'polygon', x: number, y: number, width: number, height: number, points?: { x: number; y: number }[]) => void;
  onTextCreate?: (x: number, y: number) => void;
  onColorPick?: (color: string) => void;
  onFillArea?: (x: number, y: number, color: string) => void;
  onCrop?: (x: number, y: number, width: number, height: number) => void;
  onToolChange?: (tool: string) => void;
  onLayerMove?: (layerId: string, x: number, y: number) => void;
  /** Silent layer move during drag (no undo history push until mouseup) */
  onLayerMoveSilent?: (layerId: string, x: number, y: number) => void;
  onGradientApply?: (startX: number, startY: number, endX: number, endY: number) => void;
  editingTextLayerId?: string | null;
  onTextEditStart?: (layerId: string) => void;
  onTextEditEnd?: () => void;
  onTextContentChange?: (layerId: string, content: string) => void;
  /** Callback when user fills an upload zone with an image */
  onFillUploadZone?: (layerId: string, imageSrc: string, imageWidth: number, imageHeight: number) => void;
  /** Callback when user clears a filled upload zone back to placeholder */
  onClearUploadZone?: (layerId: string) => void;
  /** Template being dragged over canvas — shows slot preview outlines */
  dragPreviewTemplate?: LayoutPreset | null;
  /** Callback when user removes a template group from canvas via drag handle */
  onRemoveTemplateGroup?: (groupId: string) => void;
  /** Called when a template-group layer drag leaves the canvas viewport */
  onTemplateDragOutside?: (info: { groupId: string; layerCount: number }) => void;
  /** Called when cursor re-enters canvas during an outside drag (cancel removal) */
  onTemplateDragReturn?: () => void;
  /** Move all layers in a template group at once (batch move, no history push) */
  onGroupMove?: (moves: Array<{ layerId: string; x: number; y: number }>) => void;
  /** Commit final layer transform / fontSize after direct-manipulation resize or rotate */
  onLayerTransformChange?: (layerId: string, updates: Partial<Layer>) => void;
  /** Silent layer transform update during pointer move (no undo history push until mouseup) */
  onLayerTransformSilent?: (layerId: string, updates: Partial<Layer>) => void;
  /** Called when a user drops a local image or SVG file directly onto the canvas */
  onImageDrop?: (file: File) => void;
  /** Stable identifier for the loaded document — resets auto-fit zoom when changed */
  documentKey?: string;
  /** Bumped when dynamic custom FontFace entries load or are removed */
  fontRevision?: number;
}

const CanvasEngine: React.FC<CanvasEngineProps> = ({
  state,
  onZoomChange,
  onPanChange,
  onLayerSelect,
  onDrawingUpdate,
  onShapeCreate,
  onTextCreate,
  onColorPick,
  onFillArea,
  onCrop,
  onToolChange,
  onLayerMove,
  onLayerMoveSilent,
  onGradientApply,
  editingTextLayerId,
  onTextEditStart,
  onTextEditEnd,
  onTextContentChange,
  onFillUploadZone,
  onClearUploadZone,
  dragPreviewTemplate,
  onRemoveTemplateGroup,
  onTemplateDragOutside,
  onTemplateDragReturn,
  onGroupMove,
  onLayerTransformChange,
  onLayerTransformSilent,
  onImageDrop,
  documentKey,
  fontRevision = 0,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const hasUserZoomedRef = useRef(false);
  const latestZoomRef = useRef(state.canvas.zoom);
  const latestPanRef = useRef({ x: state.canvas.panX, y: state.canvas.panY });
  const onZoomChangeRef = useRef(onZoomChange);
  const onPanChangeRef = useRef(onPanChange);
  latestZoomRef.current = state.canvas.zoom;
  latestPanRef.current = { x: state.canvas.panX, y: state.canvas.panY };
  onZoomChangeRef.current = onZoomChange;
  onPanChangeRef.current = onPanChange;
  const [isPanning, setIsPanning] = useState(false);
  const [isDrawing, setIsDrawing] = useState(false);
  const [lastPosition, setLastPosition] = useState({ x: 0, y: 0 });
  const [currentPath, setCurrentPath] = useState<{ x: number; y: number }[]>([]);
  const [shapeStart, setShapeStart] = useState<{ x: number; y: number } | null>(null);
  const [shapeCurrent, setShapeCurrent] = useState<{ x: number; y: number } | null>(null);
  const [polygonPoints, setPolygonPoints] = useState<{ x: number; y: number }[]>([]);
  const [cropRect, setCropRect] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  const [isCropping, setIsCropping] = useState(false);
  
  // Move tool drag state
  const [isDraggingLayer, setIsDraggingLayer] = useState(false);
  const [draggedLayerId, setDraggedLayerId] = useState<string | null>(null);
  const [dragStartPos, setDragStartPos] = useState({ x: 0, y: 0 });
  const [dragLayerStartTransform, setDragLayerStartTransform] = useState({ x: 0, y: 0 });

  // Drag-off-canvas state: when a template-group layer is dragged outside the viewport
  const [isDragOutside, setIsDragOutside] = useState(false);
  const dragOutsideGroupIdRef = useRef<string | null>(null);
  // Store start transforms of all layers in a template group for group dragging
  const groupDragStartTransformsRef = useRef<Map<string, { x: number; y: number }>>(new Map());
  
  // Clone stamp state
  const [cloneSource, setCloneSource] = useState<{ x: number; y: number } | null>(null);
  
  // Gradient tool state
  const [gradientStart, setGradientStart] = useState<{ x: number; y: number } | null>(null);
  const curvedInputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (editingTextLayerId) {
      curvedInputRef.current?.focus();
    }
  }, [editingTextLayerId]);
  const [gradientEnd, setGradientEnd] = useState<{ x: number; y: number } | null>(null);

  // Image cache to store loaded HTMLImageElement objects & track failures
  const imageCache = useRef<Map<string, HTMLImageElement>>(new Map());
  const failedImages = useRef<Set<string>>(new Set());
  const [imagesLoaded, setImagesLoaded] = useState(0); // Trigger re-render when images load
  const [fontsLoadedTick, setFontsLoadedTick] = useState(0);

  // Interactive handle drag state (8 resize + 1 rotate) — batched into 1 history entry on release
  const [activeHandle, setActiveHandle] = useState<HandleId | null>(null);
  const handleDragRef = useRef<{
    layerId: string;
    handle: HandleId;
    startTransform: LayerTransform;
    startFontSize?: number;
    latestUpdates?: Partial<Layer>;
  } | null>(null);
  const dragLatestPosRef = useRef<{ layerId: string; x: number; y: number } | null>(null);
  const [hoverCursor, setHoverCursor] = useState<string | null>(null);

  const { canvas, layers, layerOrder, selection, activeTool, toolSettings, adjustments } = state;

  // Build CSS filter string from global adjustments (GPU-accelerated for live preview)
  const globalFilterString = useMemo(() => {
    if (!adjustments) return 'none';
    
    let filter = '';
    
    // Basic adjustments
    filter += `brightness(${adjustments.brightness}%) `;
    filter += `contrast(${adjustments.contrast}%) `;
    filter += `saturate(${adjustments.saturation}%) `;
    filter += `hue-rotate(${adjustments.hue}deg) `;
    filter += `blur(${adjustments.blur}px) `;
    
    // Sharpen (uses SVG filter reference)
    if (adjustments.sharpenEnabled) {
      filter += `url(#sharpen-${adjustments.sharpenStrength}) `;
    }
    
    // Preset filters
    if (adjustments.filter && adjustments.filter !== 'none') {
      switch (adjustments.filter) {
        case 'vintage':
          filter += 'sepia(50%) saturate(150%) contrast(90%) ';
          break;
        case 'blackwhite':
          filter += 'grayscale(100%) ';
          break;
        case 'sepia':
          filter += 'sepia(100%) ';
          break;
        case 'vibrant':
          filter += 'saturate(150%) contrast(110%) ';
          break;
        case 'cool':
          filter += 'hue-rotate(180deg) saturate(120%) ';
          break;
        case 'warm':
          filter += 'sepia(30%) saturate(130%) ';
          break;
      }
    }
    
    return filter.trim() || 'none';
  }, [adjustments]);

  // Build transform string from global adjustments
  const globalTransformString = useMemo(() => {
    if (!adjustments) return '';
    
    let transform = '';
    
    if (adjustments.rotation) {
      transform += `rotate(${adjustments.rotation}deg) `;
    }
    if (adjustments.flipHorizontal) {
      transform += 'scaleX(-1) ';
    }
    if (adjustments.flipVertical) {
      transform += 'scaleY(-1) ';
    }
    
    return transform.trim();
  }, [adjustments]);

  // Preload images when layers change (crossOrigin='anonymous' BEFORE src for Safari WebKit #291793)
  useEffect(() => {
    const imageLayers = layers.filter(l => l.type === 'image') as ImageLayer[];
    
    imageLayers.forEach(layer => {
      const src = layer.src;
      if (!src || imageCache.current.has(src) || failedImages.current.has(src)) return;
      
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        failedImages.current.delete(src);
        imageCache.current.set(src, img);
        setImagesLoaded(prev => prev + 1); // Trigger re-render
      };
      img.onerror = () => {
        failedImages.current.add(src);
        setImagesLoaded(prev => prev + 1);
      };
      img.src = src;
    });
  }, [layers]);

  // Preload actual caption text fonts and custom textures before painting
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      ensureFontsLoaded(layers),
      preloadLayerTextures(layers),
    ]).then(() => {
      if (!cancelled) setFontsLoadedTick(prev => prev + 1);
    });
    const onFontDone = () => {
      if (!cancelled) setFontsLoadedTick(prev => prev + 1);
    };
    const fontSet = typeof document !== 'undefined' ? document.fonts : undefined;
    fontSet?.addEventListener('loadingdone', onFontDone);
    return () => {
      cancelled = true;
      fontSet?.removeEventListener('loadingdone', onFontDone);
    };
  }, [layers, fontRevision]);

  // Effect rendering helpers imported from ./layerEffects (shared with canvasExport.ts)

  // Render all layers to canvas
  const renderLayers = useCallback(() => {
    const ctx = canvasRef.current ? getSrgbContext(canvasRef.current) : null;
    if (!ctx || !canvasRef.current) return;

    // Clear canvas
    ctx.fillStyle = canvas.backgroundColor;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Render layers in order (bottom to top)
    layerOrder.forEach(layerId => {
      const layer = layers.find(l => l.id === layerId);
      if (!layer || !layer.visible) return;

      // Skip rendering group layer itself - children are rendered separately
      if (layer.type === 'group') {
        renderGroupLayer(ctx, layer as GroupLayer, layers, layerOrder);
        return;
      }

      // Get parent transform if this layer is part of a group
      const parentTransform = layer.parentId 
        ? getParentTransform(layer.parentId, layers)
        : null;

      ctx.save();
      ctx.globalAlpha = layer.opacity / 100;
      ctx.globalCompositeOperation = layer.blendMode as GlobalCompositeOperation;

      // Apply parent transform first (if part of a group)
      if (parentTransform) {
        ctx.translate(parentTransform.x + parentTransform.width / 2, parentTransform.y + parentTransform.height / 2);
        ctx.rotate((parentTransform.rotation * Math.PI) / 180);
        ctx.scale(parentTransform.scaleX * layer.transform.scaleX, parentTransform.scaleY * layer.transform.scaleY);
        ctx.translate(-parentTransform.width / 2, -parentTransform.height / 2);
      }

      // Sync foreground subject cutout transform & tonal filters from bg-plate
      const effectiveLayer: Layer =
        layer.type === 'image'
          ? resolveSyncedForegroundLayer(layer as ImageLayer, layers)
          : layer;

      // Apply layer's own transform
      const { x, y, width, height, rotation, scaleX, scaleY } = effectiveLayer.transform;
      ctx.translate(x + width / 2, y + height / 2);
      ctx.rotate((rotation * Math.PI) / 180);
      ctx.scale(scaleX, scaleY);
      ctx.translate(-width / 2, -height / 2);

      // Apply layer effects (pre-draw: shadow, glow, blur, bevel)
      const layerEffects: LayerEffect[] = effectiveLayer.effects || [];
      const enabledPreEffects = layerEffects.filter(
        e => e.enabled && e.type !== 'stroke'
      );
      if (enabledPreEffects.length > 0) {
        applyPreDrawEffects(ctx, enabledPreEffects);
      }

      // Render based on layer type
      switch (effectiveLayer.type) {
        case 'image':
          renderImageLayer(ctx, effectiveLayer as ImageLayer);
          break;
        case 'text':
          // Keep live curved/warped text visible while editing via floating pill;
          // hide flat canvas text when in-place textarea is active (prevents ghosting)
          if (editingTextLayerId !== effectiveLayer.id || isCurvedOrWarpedText(effectiveLayer as TextLayer)) {
            renderTextLayer(ctx, effectiveLayer as TextLayer);
          }
          break;
        case 'shape':
          renderShapeLayer(ctx, effectiveLayer as ShapeLayer);
          break;
        case 'drawing':
          renderDrawingLayer(ctx, effectiveLayer as DrawingLayer);
          break;
      }

      // Apply post-draw effects (stroke outline)
      const enabledPostEffects = layerEffects.filter(
        e => e.enabled && e.type === 'stroke'
      );
      if (enabledPostEffects.length > 0) {
        resetEffectState(ctx);
        applyPostDrawEffects(ctx, effectiveLayer, enabledPostEffects);
      }

      // Reset effect state before restore
      if (enabledPreEffects.length > 0) {
        resetEffectState(ctx);
      }

      ctx.restore();
    });

    // Render selection overlay
    renderSelectionOverlay();
  }, [layers, layerOrder, canvas, selection, imagesLoaded, fontsLoadedTick, editingTextLayerId]);

  // Helper to get parent group's transform
  const getParentTransform = (parentId: string, layers: Layer[]): LayerTransform | null => {
    const parent = layers.find(l => l.id === parentId);
    if (!parent || parent.type !== 'group') return null;
    return parent.transform;
  };

  // Render a group layer by rendering its children
  const renderGroupLayer = (
    ctx: CanvasRenderingContext2D,
    groupLayer: GroupLayer,
    layers: Layer[],
    _layerOrder: string[]
  ) => {
    const { x, y, width, height, rotation, scaleX, scaleY } = groupLayer.transform;
    
    ctx.save();
    ctx.globalAlpha = groupLayer.opacity / 100;
    ctx.globalCompositeOperation = groupLayer.blendMode as GlobalCompositeOperation;
    
    // Apply group transform
    ctx.translate(x + width / 2, y + height / 2);
    ctx.rotate((rotation * Math.PI) / 180);
    ctx.scale(scaleX, scaleY);
    ctx.translate(-width / 2, -height / 2);
    
    // Render children in order
    groupLayer.children.forEach(childId => {
      const childLayer = layers.find(l => l.id === childId);
      if (!childLayer || !childLayer.visible) return;
      
      // Skip nested groups - they'll be handled when we encounter them in layerOrder
      if (childLayer.type === 'group') return;
      
      const effectiveChild: Layer =
        childLayer.type === 'image'
          ? resolveSyncedForegroundLayer(childLayer as ImageLayer, layers)
          : childLayer;
      const { x: cx, y: cy, width: cw, height: ch, rotation: cr, scaleX: csx, scaleY: csy } = effectiveChild.transform;
      
      ctx.save();
      ctx.globalAlpha = (effectiveChild.opacity / 100);
      ctx.globalCompositeOperation = effectiveChild.blendMode as GlobalCompositeOperation;
      
      // Apply child's own transform (relative to group)
      ctx.translate(cx + cw / 2, cy + ch / 2);
      ctx.rotate((cr * Math.PI) / 180);
      ctx.scale(csx, csy);
      ctx.translate(-cw / 2, -ch / 2);
      
      switch (effectiveChild.type) {
        case 'image':
          renderImageLayer(ctx, effectiveChild as ImageLayer);
          break;
        case 'text':
          if (editingTextLayerId !== effectiveChild.id || isCurvedOrWarpedText(effectiveChild as TextLayer)) {
            renderTextLayer(ctx, effectiveChild as TextLayer);
          }
          break;
        case 'shape':
          renderShapeLayer(ctx, effectiveChild as ShapeLayer);
          break;
        case 'drawing':
          renderDrawingLayer(ctx, effectiveChild as DrawingLayer);
          break;
      }
      
      ctx.restore();
    });
    
    ctx.restore();
  };

  const renderImageLayer = (ctx: CanvasRenderingContext2D, layer: ImageLayer) => {
    const img = imageCache.current.get(layer.src);
    if (!img) {
      const isFailed = failedImages.current.has(layer.src);
      ctx.fillStyle = isFailed ? '#3f1d24' : '#2a2a3e';
      ctx.fillRect(0, 0, layer.transform.width, layer.transform.height);
      if (isFailed) {
        ctx.strokeStyle = '#ef4444';
        ctx.lineWidth = 2;
        ctx.setLineDash([8, 6]);
        ctx.strokeRect(2, 2, Math.max(0, layer.transform.width - 4), Math.max(0, layer.transform.height - 4));
        ctx.setLineDash([]);
      }
      ctx.fillStyle = isFailed ? '#fca5a5' : '#6b7280';
      ctx.font = '14px Inter, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(
        isFailed ? 'Image failed to load' : 'Loading...',
        layer.transform.width / 2,
        layer.transform.height / 2
      );
      return;
    }

    renderEnhancedImageLayer(ctx, img, layer);
  };

  const renderTextLayer = (ctx: CanvasRenderingContext2D, layer: TextLayer) => {
    renderEnhancedTextLayer(ctx, layer);
    void parseTextShadow;
  };

  const renderShapeLayer = (ctx: CanvasRenderingContext2D, layer: ShapeLayer) => {
    if (layer.scrimConfig) {
      renderScrimLayer(ctx, layer);
      return;
    }
    if (layer.frameBorderConfig) {
      renderFrameBorderLayer(ctx, layer);
      return;
    }
    if (layer.headerBarConfig) {
      renderHeaderBarLayer(ctx, layer);
      return;
    }
    if (layer.socialCardConfig) {
      renderSocialCardLayer(ctx, layer);
      return;
    }
    if (layer.calloutStyle) {
      renderCalloutShape(ctx, layer);
      return;
    }
    const { width, height } = layer.transform;

    ctx.fillStyle = layer.fill;
    ctx.strokeStyle = layer.stroke;
    ctx.lineWidth = layer.strokeWidth;

    switch (layer.shapeType) {
      case 'rectangle':
        if (layer.cornerRadius) {
          roundRect(ctx, 0, 0, width, height, layer.cornerRadius);
        } else {
          ctx.fillRect(0, 0, width, height);
          if (layer.strokeWidth) ctx.strokeRect(0, 0, width, height);
        }
        break;
      case 'ellipse':
        ctx.beginPath();
        ctx.ellipse(width / 2, height / 2, width / 2, height / 2, 0, 0, Math.PI * 2);
        ctx.fill();
        if (layer.strokeWidth) ctx.stroke();
        break;
      case 'line':
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(width, height);
        ctx.stroke();
        break;
    }
  };

  const roundRect = (
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    r: number
  ) => {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
  };

  const renderDrawingLayer = (ctx: CanvasRenderingContext2D, layer: DrawingLayer) => {
    layer.paths.forEach((path: DrawingPath) => {
      if (path.points.length < 2) return;

      ctx.beginPath();
      ctx.strokeStyle = path.color;
      ctx.lineWidth = path.lineWidth;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.globalAlpha = path.opacity / 100;

      ctx.moveTo(path.points[0].x, path.points[0].y);
      path.points.slice(1).forEach((point: { x: number; y: number; pressure?: number }) => {
        ctx.lineTo(point.x, point.y);
      });
      ctx.stroke();
    });
  };

  const renderSelectionOverlay = () => {
    const overlayCtx = overlayCanvasRef.current ? getSrgbContext(overlayCanvasRef.current) : null;
    if (!overlayCtx || !overlayCanvasRef.current) return;

    // Clear overlay
    overlayCtx.clearRect(0, 0, canvas.width, canvas.height);

    // Draw rotated selection boxes + 8 resize handles + top rotation handle
    const handleSize = Math.max(8, Math.round(10 / Math.max(0.25, canvas.zoom)));
    selection.layerIds.forEach(layerId => {
      const layer = layers.find(l => l.id === layerId);
      if (!layer) return;

      const { x, y, width, height, rotation = 0 } = layer.transform;
      const cx = x + width / 2;
      const cy = y + height / 2;

      overlayCtx.save();
      overlayCtx.translate(cx, cy);
      overlayCtx.rotate((rotation * Math.PI) / 180);
      overlayCtx.strokeStyle = layer.locked ? '#f59e0b' : '#3b82f6';
      overlayCtx.lineWidth = Math.max(1.5, 2 / Math.max(0.3, canvas.zoom));
      overlayCtx.setLineDash(layer.locked ? [6, 4] : []);
      overlayCtx.strokeRect(-width / 2, -height / 2, width, height);
      overlayCtx.restore();

      // Subtle Canva-style dashed arc guide when curved text is selected
      if (layer.type === 'text') {
        const tl = layer as TextLayer;
        if ((tl.curve ?? 0) !== 0 && (tl.warpType ?? 'none') === 'none') {
          overlayCtx.save();
          overlayCtx.translate(cx, cy);
          overlayCtx.rotate((rotation * Math.PI) / 180);
          overlayCtx.translate(-width / 2, -height / 2);
          const { layout } = computeCenteredCurvedLayout(overlayCtx, tl, width, height);
          if (Number.isFinite(layout.radius)) {
            const circleX = layout.apexX;
            const circleY = layout.apexY + layout.sign * layout.radius;
            const padAngle = Math.min(0.35, 24 / Math.max(20, layout.radius));
            const baseAngle = layout.sign > 0 ? -Math.PI / 2 : Math.PI / 2;
            const halfSpan = layout.turn / 2 + padAngle;
            overlayCtx.strokeStyle = 'rgba(99, 102, 241, 0.55)';
            overlayCtx.lineWidth = Math.max(1.25, 1.5 / Math.max(0.3, canvas.zoom));
            overlayCtx.setLineDash([6, 5]);
            overlayCtx.beginPath();
            overlayCtx.arc(
              circleX,
              circleY,
              layout.radius,
              baseAngle - halfSpan,
              baseAngle + halfSpan,
              false
            );
            overlayCtx.stroke();
          }
          overlayCtx.restore();
        }
      }

      if (layer.locked) return;

      const hideSide = shouldHideSideHandles(layer);
      const handles = getHandlePositions(layer.transform, ROTATE_HANDLE_OFFSET, hideSide);
      const topMid = localToCanvas(cx, cy, 0, -height / 2, rotation);
      const rotHandle = handles.find(h => h.id === 'rotate');
      if (rotHandle) {
        overlayCtx.save();
        overlayCtx.strokeStyle = '#3b82f6';
        overlayCtx.lineWidth = 1.5;
        overlayCtx.setLineDash([]);
        overlayCtx.beginPath();
        overlayCtx.moveTo(topMid.x, topMid.y);
        overlayCtx.lineTo(rotHandle.x, rotHandle.y);
        overlayCtx.stroke();
        overlayCtx.restore();
      }

      overlayCtx.fillStyle = '#ffffff';
      overlayCtx.strokeStyle = '#3b82f6';
      overlayCtx.lineWidth = 1.5;
      handles.forEach(handle => {
        if (handle.id === 'rotate') {
          overlayCtx.beginPath();
          overlayCtx.arc(handle.x, handle.y, handleSize * 0.65, 0, Math.PI * 2);
          overlayCtx.fill();
          overlayCtx.stroke();
        } else {
          overlayCtx.fillRect(
            handle.x - handleSize / 2,
            handle.y - handleSize / 2,
            handleSize,
            handleSize
          );
          overlayCtx.strokeRect(
            handle.x - handleSize / 2,
            handle.y - handleSize / 2,
            handleSize,
            handleSize
          );
        }
      });
    });

    // Draw current drawing path
    if (currentPath.length > 1 && (activeTool === 'brush' || activeTool === 'eraser' || activeTool === 'pen')) {
      overlayCtx.beginPath();
      overlayCtx.strokeStyle = activeTool === 'eraser' ? '#ffffff' : toolSettings.brush.color;
      overlayCtx.lineWidth = activeTool === 'eraser' ? toolSettings.eraser.size : toolSettings.brush.size;
      overlayCtx.lineCap = 'round';
      overlayCtx.lineJoin = 'round';
      overlayCtx.globalAlpha = activeTool === 'eraser' ? toolSettings.eraser.opacity / 100 : toolSettings.brush.opacity / 100;

      overlayCtx.moveTo(currentPath[0].x, currentPath[0].y);
      currentPath.slice(1).forEach(point => {
        overlayCtx.lineTo(point.x, point.y);
      });
      overlayCtx.stroke();
    }

    // Draw shape preview
    if (shapeStart && shapeCurrent && (activeTool === 'rectangle' || activeTool === 'ellipse' || activeTool === 'line')) {
      overlayCtx.strokeStyle = toolSettings.brush.color;
      overlayCtx.lineWidth = 2;
      overlayCtx.setLineDash([5, 5]);

      if (activeTool === 'rectangle') {
        const width = shapeCurrent.x - shapeStart.x;
        const height = shapeCurrent.y - shapeStart.y;
        overlayCtx.strokeRect(shapeStart.x, shapeStart.y, width, height);
      } else if (activeTool === 'ellipse') {
        const radiusX = Math.abs(shapeCurrent.x - shapeStart.x) / 2;
        const radiusY = Math.abs(shapeCurrent.y - shapeStart.y) / 2;
        const centerX = (shapeStart.x + shapeCurrent.x) / 2;
        const centerY = (shapeStart.y + shapeCurrent.y) / 2;
        overlayCtx.beginPath();
        overlayCtx.ellipse(centerX, centerY, radiusX, radiusY, 0, 0, Math.PI * 2);
        overlayCtx.stroke();
      } else if (activeTool === 'line') {
        overlayCtx.beginPath();
        overlayCtx.moveTo(shapeStart.x, shapeStart.y);
        overlayCtx.lineTo(shapeCurrent.x, shapeCurrent.y);
        overlayCtx.stroke();
      }

      overlayCtx.setLineDash([]);
    }

    // Draw polygon preview
    if (polygonPoints.length > 0 && activeTool === 'polygon') {
      overlayCtx.strokeStyle = toolSettings.shape.stroke;
      overlayCtx.fillStyle = toolSettings.shape.fill;
      overlayCtx.lineWidth = 2;
      overlayCtx.setLineDash([5, 5]);

      overlayCtx.beginPath();
      overlayCtx.moveTo(polygonPoints[0].x, polygonPoints[0].y);
      polygonPoints.slice(1).forEach(point => {
        overlayCtx.lineTo(point.x, point.y);
      });
      overlayCtx.stroke();

      // Draw points
      polygonPoints.forEach((point, i) => {
        overlayCtx.beginPath();
        overlayCtx.arc(point.x, point.y, 4, 0, Math.PI * 2);
        overlayCtx.fillStyle = i === 0 ? '#ff6b6b' : '#3b82f6';
        overlayCtx.fill();
      });

      overlayCtx.setLineDash([]);
    }

    // Draw crop preview (during dragging)
    if (activeTool === 'crop' && shapeStart && shapeCurrent) {
      const minX = Math.min(shapeStart.x, shapeCurrent.x);
      const minY = Math.min(shapeStart.y, shapeCurrent.y);
      const width = Math.abs(shapeCurrent.x - shapeStart.x);
      const height = Math.abs(shapeCurrent.y - shapeStart.y);

      // Darken area outside crop
      overlayCtx.fillStyle = 'rgba(0, 0, 0, 0.5)';
      overlayCtx.fillRect(0, 0, canvas.width, minY); // Top
      overlayCtx.fillRect(0, minY, minX, height); // Left
      overlayCtx.fillRect(minX + width, minY, canvas.width - minX - width, height); // Right
      overlayCtx.fillRect(0, minY + height, canvas.width, canvas.height - minY - height); // Bottom

      // Draw crop border
      overlayCtx.strokeStyle = '#ffffff';
      overlayCtx.lineWidth = 2;
      overlayCtx.setLineDash([]);
      overlayCtx.strokeRect(minX, minY, width, height);

      // Draw rule of thirds grid
      overlayCtx.strokeStyle = 'rgba(255, 255, 255, 0.3)';
      overlayCtx.lineWidth = 1;
      const thirdW = width / 3;
      const thirdH = height / 3;
      overlayCtx.beginPath();
      overlayCtx.moveTo(minX + thirdW, minY);
      overlayCtx.lineTo(minX + thirdW, minY + height);
      overlayCtx.moveTo(minX + thirdW * 2, minY);
      overlayCtx.lineTo(minX + thirdW * 2, minY + height);
      overlayCtx.moveTo(minX, minY + thirdH);
      overlayCtx.lineTo(minX + width, minY + thirdH);
      overlayCtx.moveTo(minX, minY + thirdH * 2);
      overlayCtx.lineTo(minX + width, minY + thirdH * 2);
      overlayCtx.stroke();
    }

    // Draw confirmed crop rect
    if (cropRect && activeTool === 'crop') {
      const { x, y, width, height } = cropRect;

      // Darken area outside crop
      overlayCtx.fillStyle = 'rgba(0, 0, 0, 0.6)';
      overlayCtx.fillRect(0, 0, canvas.width, y); // Top
      overlayCtx.fillRect(0, y, x, height); // Left
      overlayCtx.fillRect(x + width, y, canvas.width - x - width, height); // Right
      overlayCtx.fillRect(0, y + height, canvas.width, canvas.height - y - height); // Bottom

      // Draw crop border
      overlayCtx.strokeStyle = '#3b82f6';
      overlayCtx.lineWidth = 2;
      overlayCtx.setLineDash([]);
      overlayCtx.strokeRect(x, y, width, height);

      // Draw corner handles
      const handleSize = 8;
      overlayCtx.fillStyle = '#ffffff';
      overlayCtx.strokeStyle = '#3b82f6';
      overlayCtx.lineWidth = 1;
      const corners = [
        [x - handleSize / 2, y - handleSize / 2],
        [x + width - handleSize / 2, y - handleSize / 2],
        [x - handleSize / 2, y + height - handleSize / 2],
        [x + width - handleSize / 2, y + height - handleSize / 2],
      ];
      corners.forEach(([cx, cy]) => {
        overlayCtx.fillRect(cx, cy, handleSize, handleSize);
        overlayCtx.strokeRect(cx, cy, handleSize, handleSize);
      });
    }

    // Draw live slot preview during template drag
    if (dragPreviewTemplate) {
      overlayCtx.globalAlpha = 1;
      overlayCtx.setLineDash([6, 4]);
      overlayCtx.lineWidth = 2;

      // Draw image slot outlines
      dragPreviewTemplate.slots.forEach(slot => {
        const sx = Math.round(slot.bounds.x * canvas.width);
        const sy = Math.round(slot.bounds.y * canvas.height);
        const sw = Math.round(slot.bounds.width * canvas.width);
        const sh = Math.round(slot.bounds.height * canvas.height);

        // Slot outline
        overlayCtx.strokeStyle = 'rgba(99, 102, 241, 0.6)';
        overlayCtx.fillStyle = 'rgba(99, 102, 241, 0.08)';
        overlayCtx.fillRect(sx, sy, sw, sh);
        overlayCtx.strokeRect(sx, sy, sw, sh);

        // Slot label
        const fontSize = Math.min(14, Math.max(10, sw * 0.06));
        overlayCtx.font = `500 ${fontSize}px Inter, system-ui, sans-serif`;
        overlayCtx.fillStyle = 'rgba(99, 102, 241, 0.8)';
        overlayCtx.textAlign = 'center';
        overlayCtx.textBaseline = 'middle';
        overlayCtx.fillText(slot.label, sx + sw / 2, sy + sh / 2);
      });

      // Draw text slot outlines in a different color
      dragPreviewTemplate.textSlots.forEach(ts => {
        const tx = Math.round(ts.bounds.x * canvas.width);
        const ty = Math.round(ts.bounds.y * canvas.height);
        const tw = Math.round(ts.bounds.width * canvas.width);
        const th = Math.round(ts.bounds.height * canvas.height);

        overlayCtx.strokeStyle = 'rgba(249, 115, 22, 0.5)';
        overlayCtx.fillStyle = 'rgba(249, 115, 22, 0.06)';
        overlayCtx.fillRect(tx, ty, tw, th);
        overlayCtx.strokeRect(tx, ty, tw, th);

        const fontSize = Math.min(12, Math.max(9, tw * 0.05));
        overlayCtx.font = `400 ${fontSize}px Inter, system-ui, sans-serif`;
        overlayCtx.fillStyle = 'rgba(249, 115, 22, 0.7)';
        overlayCtx.textAlign = 'center';
        overlayCtx.textBaseline = 'middle';
        overlayCtx.fillText(ts.label, tx + tw / 2, ty + th / 2);
      });

      overlayCtx.setLineDash([]);
    }
  };

  // Re-render on state change
  useEffect(() => {
    renderLayers();
  }, [renderLayers]);

  // Re-render overlay when drag preview template changes
  useEffect(() => {
    renderSelectionOverlay();
  }, [dragPreviewTemplate]);

  // Figma-style: selected single unlocked text layer + any printable key → start editing
  useEffect(() => {
    if (editingTextLayerId) return; // already editing
    if (selection.layerIds.length !== 1) return;
    const selectedId = selection.layerIds[0];
    if (!selectedId) return;
    const selectedLayer = layers.find(l => l.id === selectedId);
    if (!selectedLayer || selectedLayer.type !== 'text' || selectedLayer.locked) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      // Yield to IME composition, shortcuts/overlays, modals, editable fields, interactive controls, and reserved shortcuts
      if (isImeComposing(e)) return;
      if (e.defaultPrevented) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (isAnyModalOpen()) return;
      if (isEditableElement(e.target) || isEditableElement(document.activeElement)) return;
      if (isInteractiveControl(e.target) || isInteractiveControl(document.activeElement)) return;
      if (isReservedEditorShortcut(e)) return;

      if (['Tab', 'Shift', 'Control', 'Alt', 'Meta', 'CapsLock',
           'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
           'Delete', 'Backspace', 'F1', 'F2', 'F3', 'F4', 'F5',
           'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
          ].includes(e.key)) return;

      // Enter key or any printable key → start editing
      if (e.key === 'Enter' || e.key.length === 1) {
        e.preventDefault();
        e.stopPropagation();
        onTextEditStart?.(selectedId);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [editingTextLayerId, selection.layerIds, layers, onTextEditStart]);

  // Get canvas coordinates from mouse event
  const getCanvasCoords = (e: React.MouseEvent) => {
    const canvasElement = canvasRef.current;
    const rect = canvasElement?.getBoundingClientRect();
    if (!rect || !canvasElement) return { x: 0, y: 0 };

    // Get mouse position relative to the actual canvas element (after transform)
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    // Scale back to canvas coordinates (account for zoom)
    return {
      x: (x / canvas.zoom),
      y: (y / canvas.zoom),
    };
  };

  // Mouse handlers
  const handleMouseDown = (e: React.MouseEvent) => {
    // Dismiss inline text editing when clicking elsewhere on canvas
    if (editingTextLayerId) {
      onTextEditEnd?.();
      return;
    }

    const coords = getCanvasCoords(e);
    setLastPosition({ x: e.clientX, y: e.clientY });

    if (activeTool === 'hand' || e.button === 1) {
      setIsPanning(true);
      return;
    }

    if (activeTool === 'brush' || activeTool === 'eraser' || activeTool === 'pen') {
      setIsDrawing(true);
      setCurrentPath([coords]);
      return;
    }

    if (activeTool === 'clone') {
      if (e.altKey) {
        // Alt+click sets the clone source sampling point
        setCloneSource(coords);
      } else if (cloneSource) {
        // Normal click with source set: start clone painting
        setIsDrawing(true);
        setCurrentPath([coords]);
      }
      return;
    }

    if (activeTool === 'rectangle' || activeTool === 'ellipse' || activeTool === 'line') {
      setShapeStart(coords);
      setShapeCurrent(coords);
      setIsDrawing(true);
      return;
    }

    // Hit-test helper respecting curved text polar bounds and layer rotation
    const findHitLayer = (px: number, py: number): string | undefined => {
      const ctx = canvasRef.current ? getSrgbContext(canvasRef.current) : null;
      return [...layerOrder].reverse().find(layerId => {
        const layer = layers.find(l => l.id === layerId);
        if (!layer || !layer.visible) return false;
        if (layer.type === 'text') {
          const tl = layer as TextLayer;
          if (
            (tl.curve ?? 0) !== 0 &&
            (tl.warpType ?? 'none') === 'none' &&
            !isRtlText(tl.content || '') &&
            tl.textDirection !== 'rtl' &&
            ctx
          ) {
            const cx = tl.transform.x + tl.transform.width / 2;
            const cy = tl.transform.y + tl.transform.height / 2;
            const local = canvasToLocal(cx, cy, px, py, tl.transform.rotation || 0);
            ctx.save();
            const { layout, strokePad } = computeCenteredCurvedLayout(
              ctx,
              tl,
              tl.transform.width,
              tl.transform.height
            );
            ctx.restore();
            return hitTestCurvedText(
              local.x + tl.transform.width / 2,
              local.y + tl.transform.height / 2,
              layout,
              tl.fontSize,
              strokePad + 12
            );
          }
        }
        return hitTestRotatedBox(px, py, layer.transform);
      });
    };

    if (activeTool === 'move' || activeTool === 'select') {
      // 1. Check active resize/rotate handles on currently selected unlocked layer first
      if (selection.layerIds.length === 1) {
        const selected = layers.find(l => l.id === selection.layerIds[0]);
        if (selected && selected.visible && !selected.locked) {
          const hitRadius = Math.max(10, 14 / Math.max(0.25, canvas.zoom));
          const handle = hitTestHandles(
            coords.x,
            coords.y,
            selected.transform,
            hitRadius,
            ROTATE_HANDLE_OFFSET,
            shouldHideSideHandles(selected)
          );
          if (handle) {
            setActiveHandle(handle);
            handleDragRef.current = {
              layerId: selected.id,
              handle,
              startTransform: { ...selected.transform },
              startFontSize: selected.type === 'text' ? (selected as TextLayer).fontSize : undefined,
            };
            return;
          }
        }
      }

      // 2. Hit-test layers to select & immediately drag ANY unlocked layer
      const clickedLayer = findHitLayer(coords.x, coords.y);
      if (clickedLayer) {
        onLayerSelect(clickedLayer);
        const layer = layers.find(l => l.id === clickedLayer)!;
        if (!layer.locked) {
          setIsDraggingLayer(true);
          setDraggedLayerId(clickedLayer);
          setDragStartPos(coords);
          setDragLayerStartTransform({ x: layer.transform.x, y: layer.transform.y });
          if (layer.groupId) {
            const starts = new Map<string, { x: number; y: number }>();
            layers.filter(l => l.groupId === layer.groupId).forEach(l => {
              starts.set(l.id, { x: l.transform.x, y: l.transform.y });
            });
            groupDragStartTransformsRef.current = starts;
          } else {
            groupDragStartTransformsRef.current = new Map();
          }
        }
      } else {
        onLayerSelect(null);
      }
      return;
    }

    if (activeTool === 'text') {
      // Prevent browser mousedown focus shift from immediately blurring the new inline textarea
      e.preventDefault();
      // Create text layer at click position, start inline editing
      onTextCreate?.(coords.x, coords.y);
      onToolChange?.('select');
      // Signal that we want to start editing the newly created layer
      // ThumbnailStudio will handle setting editingTextLayerId after addTextLayer
      return;
    }

    if (activeTool === 'gradient') {
      // Start gradient drag
      setGradientStart(coords);
      setGradientEnd(coords);
      setIsDrawing(true);
      return;
    }

    if (activeTool === 'fill') {
      // Trigger flood fill at click position with current brush color
      onFillArea?.(coords.x, coords.y, toolSettings.brush.color);
      return;
    }

    if (activeTool === 'eyedropper') {
      // Get color from canvas at coords
      const canvas = canvasRef.current;
      const ctx = canvas?.getContext('2d');
      if (ctx && canvas) {
        const pixel = ctx.getImageData(coords.x, coords.y, 1, 1).data;
        const color = `#${((1 << 24) + (pixel[0] << 16) + (pixel[1] << 8) + pixel[2]).toString(16).slice(1)}`;
        // Apply picked color to tool settings
        onColorPick?.(color);
      }
      return;
    }

    if (activeTool === 'zoom') {
      hasUserZoomedRef.current = true;
      // Click to zoom in, Alt+Click to zoom out
      if (e.altKey) {
        onZoomChange(Math.max(canvas.zoom / 1.25, MIN_ZOOM));
      } else {
        onZoomChange(Math.min(canvas.zoom * 1.25, 5));
      }
      return;
    }

    if (activeTool === 'polygon') {
      // Multi-click polygon drawing
      setPolygonPoints(prev => [...prev, coords]);
      renderSelectionOverlay();
      return;
    }

    if (activeTool === 'crop') {
      // Start crop selection
      setShapeStart(coords);
      setShapeCurrent(coords);
      setIsCropping(true);
      return;
    }
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (isPanning) {
      hasUserZoomedRef.current = true;
      const dx = e.clientX - lastPosition.x;
      const dy = e.clientY - lastPosition.y;
      onPanChange(canvas.panX + dx, canvas.panY + dy);
      setLastPosition({ x: e.clientX, y: e.clientY });
      return;
    }

    // Direct manipulation: active resize / rotate handle drag (silent during move, 1 commit on release)
    if (activeHandle && handleDragRef.current) {
      const coords = getCanvasCoords(e);
      const { layerId, handle, startTransform, startFontSize } = handleDragRef.current;
      const targetLayer = layers.find(l => l.id === layerId);
      if (targetLayer) {
        const previewUpdate = onLayerTransformSilent ?? onLayerTransformChange;
        if (handle === 'rotate') {
          const nextRotation = computeRotatedAngle(startTransform, coords.x, coords.y, e.shiftKey);
          const updates: Partial<Layer> = {
            transform: { ...startTransform, rotation: nextRotation },
          };
          handleDragRef.current.latestUpdates = updates;
          previewUpdate?.(layerId, updates);
        } else {
          const updates = computeResizedLayerUpdates(
            targetLayer,
            startTransform,
            startFontSize,
            handle,
            coords.x,
            coords.y,
            e.shiftKey
          );
          handleDragRef.current.latestUpdates = updates;
          previewUpdate?.(layerId, updates);
        }
      }
      return;
    }

    // Update hover cursor when hovering selection handles
    if (!isDraggingLayer && !isDrawing && !isPanning && (activeTool === 'select' || activeTool === 'move') && selection.layerIds.length === 1) {
      const selected = layers.find(l => l.id === selection.layerIds[0]);
      if (selected && selected.visible && !selected.locked) {
        const coords = getCanvasCoords(e);
        const hitRadius = Math.max(10, 14 / Math.max(0.25, canvas.zoom));
        const handle = hitTestHandles(
          coords.x,
          coords.y,
          selected.transform,
          hitRadius,
          ROTATE_HANDLE_OFFSET,
          shouldHideSideHandles(selected)
        );
        setHoverCursor(handle ? getHandleCursor(handle) : null);
      } else if (hoverCursor) {
        setHoverCursor(null);
      }
    }

    // Move tool layer dragging
    if (isDraggingLayer && draggedLayerId) {
      const coords = getCanvasCoords(e);
      const dx = coords.x - dragStartPos.x;
      const dy = coords.y - dragStartPos.y;
      // Template-group layers: move the whole group as one unit
      const draggedLayer = layers.find(l => l.id === draggedLayerId);
      if (draggedLayer?.groupId && groupDragStartTransformsRef.current.size > 0 && onGroupMove) {
        const moves: Array<{ layerId: string; x: number; y: number }> = [];
        groupDragStartTransformsRef.current.forEach((start, layerId) => {
          moves.push({ layerId, x: start.x + dx, y: start.y + dy });
        });
        onGroupMove(moves);
      } else {
        const nextX = dragLayerStartTransform.x + dx;
        const nextY = dragLayerStartTransform.y + dy;
        dragLatestPosRef.current = { layerId: draggedLayerId, x: nextX, y: nextY };
        (onLayerMoveSilent ?? onLayerMove)?.(draggedLayerId, nextX, nextY);
      }
      return;
    }

    if (isDrawing) {
      const coords = getCanvasCoords(e);

      // For drawing tools (brush, eraser, pen) and clone stamp
      if (activeTool === 'brush' || activeTool === 'eraser' || activeTool === 'pen' || activeTool === 'clone') {
        setCurrentPath(prev => [...prev, coords]);
        renderSelectionOverlay();
      }

      // For shape tools (rectangle, ellipse, line)
      if ((activeTool === 'rectangle' || activeTool === 'ellipse' || activeTool === 'line') && shapeStart) {
        setShapeCurrent(coords);
        renderSelectionOverlay();
      }

      // For gradient tool
      if (activeTool === 'gradient') {
        setGradientEnd(coords);
        renderSelectionOverlay();
      }
    }

    // Crop tool dragging
    if (isCropping && activeTool === 'crop' && shapeStart) {
      const coords = getCanvasCoords(e);
      setShapeCurrent(coords);
      renderSelectionOverlay();
    }
  };

  const handleMouseUp = () => {
    if (isPanning) {
      setIsPanning(false);
      return;
    }

    if (activeHandle) {
      const drag = handleDragRef.current;
      if (drag && drag.latestUpdates && onLayerTransformSilent) {
        onLayerTransformChange?.(drag.layerId, drag.latestUpdates);
      }
      setActiveHandle(null);
      handleDragRef.current = null;
      return;
    }

    // Move tool: end layer drag (commit single history entry if silent preview was used)
    if (isDraggingLayer) {
      const latestPos = dragLatestPosRef.current;
      if (latestPos && onLayerMoveSilent) {
        onLayerMove?.(latestPos.layerId, latestPos.x, latestPos.y);
      }
      dragLatestPosRef.current = null;
      setIsDraggingLayer(false);
      setDraggedLayerId(null);
      groupDragStartTransformsRef.current = new Map();
      return;
    }
  
    if (isDrawing && currentPath.length > 1 && (activeTool === 'brush' || activeTool === 'eraser' || activeTool === 'pen')) {
      // Commit the drawing path
      onDrawingUpdate?.([
        {
          id: `path-${Date.now()}`,
          points: currentPath,
          color: activeTool === 'eraser' ? '#ffffff' : toolSettings.brush.color,
          lineWidth: activeTool === 'eraser' ? toolSettings.eraser.size : toolSettings.brush.size,
          opacity: activeTool === 'eraser' ? toolSettings.eraser.opacity : toolSettings.brush.opacity,
          blendMode: 'normal',
          smoothing: activeTool === 'pen' ? 1 : 0,
        },
      ]);
      setCurrentPath([]);
      setIsDrawing(false);
    }

    // Clone stamp: commit the clone stroke
    if (isDrawing && currentPath.length > 1 && activeTool === 'clone' && cloneSource) {
      onDrawingUpdate?.([
        {
          id: `clone-${Date.now()}`,
          points: currentPath,
          color: 'clone',
          lineWidth: toolSettings.clone.size,
          opacity: toolSettings.clone.opacity,
          blendMode: 'normal',
          smoothing: 0,
          cloneSource: { ...cloneSource },
        },
      ]);
      setCurrentPath([]);
      setIsDrawing(false);
    }

    // Gradient tool: apply gradient
    if (isDrawing && activeTool === 'gradient' && gradientStart && gradientEnd) {
      onGradientApply?.(gradientStart.x, gradientStart.y, gradientEnd.x, gradientEnd.y);
      setGradientStart(null);
      setGradientEnd(null);
      setIsDrawing(false);
    }
  
    // Handle shape completion
    if (isDrawing && shapeStart && shapeCurrent && (activeTool === 'rectangle' || activeTool === 'ellipse' || activeTool === 'line')) {
      const minX = Math.min(shapeStart.x, shapeCurrent.x);
      const minY = Math.min(shapeStart.y, shapeCurrent.y);
      const maxX = Math.max(shapeStart.x, shapeCurrent.x);
      const maxY = Math.max(shapeStart.y, shapeCurrent.y);
      const width = Math.max(maxX - minX, 1);
      const height = Math.max(maxY - minY, 1);
  
      // Create shape layer with these dimensions
      onShapeCreate?.(activeTool, minX, minY, width, height);
  
      setShapeStart(null);
      setShapeCurrent(null);
      setIsDrawing(false);
    }

    // Handle crop completion
    if (isCropping && shapeStart && shapeCurrent && activeTool === 'crop') {
      const minX = Math.min(shapeStart.x, shapeCurrent.x);
      const minY = Math.min(shapeStart.y, shapeCurrent.y);
      const maxX = Math.max(shapeStart.x, shapeCurrent.x);
      const maxY = Math.max(shapeStart.y, shapeCurrent.y);
      const width = Math.max(maxX - minX, 1);
      const height = Math.max(maxY - minY, 1);

      // Set crop rect for confirmation UI
      setCropRect({ x: minX, y: minY, width, height });
      setShapeStart(null);
      setShapeCurrent(null);
      setIsCropping(false);
    }
  };

  // Mouse leave handler: for template-group layers, enter "drag outside" mode
  // instead of ending the drag immediately
  const handleMouseLeave = () => {
    if (isDraggingLayer && draggedLayerId) {
      const layer = layers.find(l => l.id === draggedLayerId);
      if (layer?.groupId && onTemplateDragOutside) {
        // Template-group layer: enter outside-drag mode
        const layerCount = layers.filter(l => l.groupId === layer.groupId).length;
        dragOutsideGroupIdRef.current = layer.groupId;
        setIsDragOutside(true);
        onTemplateDragOutside({ groupId: layer.groupId, layerCount });
        return;
      }
    }
    // Non-template layer or not dragging: default behavior
    handleMouseUp();
  };

  // Global listeners for drag-off-canvas: active only when isDragOutside is true
  useEffect(() => {
    if (!isDragOutside) return;

    const handleGlobalMouseMove = (e: MouseEvent) => {
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      // If cursor re-enters the canvas viewport, cancel outside mode and resume drag
      if (e.clientX >= rect.left && e.clientX <= rect.right &&
          e.clientY >= rect.top && e.clientY <= rect.bottom) {
        dragOutsideGroupIdRef.current = null;
        setIsDragOutside(false);
        onTemplateDragReturn?.();
      }
    };

    const handleGlobalMouseUp = (e: MouseEvent) => {
      const rect = containerRef.current?.getBoundingClientRect();
      const groupId = dragOutsideGroupIdRef.current;
      // If released to the right of the canvas (over sidebar area), remove the template
      if (rect && groupId && e.clientX > rect.right) {
        onRemoveTemplateGroup?.(groupId);
      }
      // Clean up all drag state
      dragOutsideGroupIdRef.current = null;
      setIsDragOutside(false);
      setIsDraggingLayer(false);
      setDraggedLayerId(null);
      onTemplateDragReturn?.();
    };

    const handleBlur = () => {
      // Window lost focus during drag — cancel
      dragOutsideGroupIdRef.current = null;
      setIsDragOutside(false);
      setIsDraggingLayer(false);
      setDraggedLayerId(null);
      onTemplateDragReturn?.();
    };

    window.addEventListener('mousemove', handleGlobalMouseMove);
    window.addEventListener('mouseup', handleGlobalMouseUp);
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('mousemove', handleGlobalMouseMove);
      window.removeEventListener('mouseup', handleGlobalMouseUp);
      window.removeEventListener('blur', handleBlur);
    };
  }, [isDragOutside, onRemoveTemplateGroup, onTemplateDragReturn, layers, draggedLayerId]);

  const handleWheel = (e: React.WheelEvent) => {
    hasUserZoomedRef.current = true;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const delta = e.deltaY > 0 ? 0.9 : 1.1;
      const newZoom = Math.min(Math.max(canvas.zoom * delta, MIN_ZOOM), 5);
      onZoomChange(newZoom);
    } else {
      onPanChange(canvas.panX - e.deltaX, canvas.panY - e.deltaY);
    }
  };

  // Double-click handler for completing polygon or editing text
  const handleDoubleClick = (e: React.MouseEvent) => {
    if (activeTool === 'polygon' && polygonPoints.length >= 3) {
      // Calculate bounding box of polygon
      const xs = polygonPoints.map(p => p.x);
      const ys = polygonPoints.map(p => p.y);
      const minX = Math.min(...xs);
      const minY = Math.min(...ys);
      const maxX = Math.max(...xs);
      const maxY = Math.max(...ys);

      // Create polygon shape layer
      onShapeCreate?.('polygon', minX, minY, maxX - minX, maxY - minY, polygonPoints);
      setPolygonPoints([]);
      return;
    }

    // Double-click on text layer → start inline editing
    if (activeTool === 'select' || activeTool === 'move') {
      const coords = getCanvasCoords(e);
      const clickedTextLayerId = [...layerOrder].reverse().find(layerId => {
        const layer = layers.find(l => l.id === layerId);
        if (!layer || !layer.visible || layer.type !== 'text') return false;
        const { x, y, width, height } = layer.transform;
        return coords.x >= x && coords.x <= x + width &&
               coords.y >= y && coords.y <= y + height;
      });
      if (clickedTextLayerId) {
        onTextEditStart?.(clickedTextLayerId);
      }
    }
  };

  // Single-writer auto-fit zoom helper (measures clientWidth/clientHeight to ignore CSS transforms)
  const computeAndApplyFit = useCallback((resetPan: boolean) => {
    const el = containerRef.current;
    if (!el) return;
    const availW = el.clientWidth;
    const availH = el.clientHeight;
    if (availW <= 0 || availH <= 0 || canvas.width <= 0 || canvas.height <= 0) return;
    const FIT_PADDING = 48;
    const padX = Math.min(FIT_PADDING, Math.floor(availW * 0.2));
    const padY = Math.min(FIT_PADDING, Math.floor(availH * 0.2));
    const scaleX = (availW - padX) / canvas.width;
    const scaleY = (availH - padY) / canvas.height;
    const fitZoom = Math.round(Math.max(MIN_ZOOM, Math.min(scaleX, scaleY, 1)) * 10000) / 10000;
    if (Math.abs(fitZoom - latestZoomRef.current) >= 0.001) {
      onZoomChangeRef.current(fitZoom);
    }
    if (resetPan && (latestPanRef.current.x !== 0 || latestPanRef.current.y !== 0)) {
      onPanChangeRef.current(0, 0);
    }
  }, [canvas.width, canvas.height]);

  // Reset auto-fit latch and fit synchronously when document or canvas dimensions change
  useLayoutEffect(() => {
    hasUserZoomedRef.current = false;
    computeAndApplyFit(true);
  }, [canvas.width, canvas.height, documentKey, computeAndApplyFit]);

  // Re-fit on viewport resize while the user hasn't manually zoomed or panned
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (!hasUserZoomedRef.current) {
        computeAndApplyFit(true);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [computeAndApplyFit]);

  // Zoom controls
  const zoomIn = () => {
    hasUserZoomedRef.current = true;
    onZoomChange(Math.min(canvas.zoom * 1.25, 5));
  };
  const zoomOut = () => {
    hasUserZoomedRef.current = true;
    onZoomChange(Math.max(canvas.zoom / 1.25, MIN_ZOOM));
  };
  const zoomFit = () => {
    hasUserZoomedRef.current = false;
    computeAndApplyFit(true);
  };

  // Crop controls
  const applyCrop = () => {
    if (cropRect) {
      onCrop?.(cropRect.x, cropRect.y, cropRect.width, cropRect.height);
      setCropRect(null);
    }
  };

  const cancelCrop = () => {
    setCropRect(null);
  };

  // Cursor based on tool or active/hovered handle
  const getCursor = () => {
    if (activeHandle === 'rotate') return 'grabbing';
    if (activeHandle) return getHandleCursor(activeHandle);
    if (hoverCursor && (activeTool === 'select' || activeTool === 'move')) return hoverCursor;
    switch (activeTool) {
      case 'hand': return isPanning ? 'grabbing' : 'grab';
      case 'move': return isDraggingLayer ? 'grabbing' : 'move';
      case 'zoom': return 'zoom-in';
      case 'brush':
      case 'eraser':
      case 'clone':
      case 'gradient': return 'crosshair';
      case 'text': return 'text';
      case 'eyedropper': return 'crosshair';
      case 'crop': return 'crosshair';
      case 'fill': return 'crosshair';
      default: return 'default';
    }
  };

  const handleFileDragOver = (e: React.DragEvent) => {
    if (onImageDrop && e.dataTransfer.types.includes('Files')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    }
  };

  const handleFileDrop = (e: React.DragEvent) => {
    if (!onImageDrop || !e.dataTransfer.files || e.dataTransfer.files.length === 0) return;
    const files = Array.from(e.dataTransfer.files).filter(
      f => f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|svg|heic|heif)$/i.test(f.name)
    );
    if (files.length === 0) return;
    e.preventDefault();
    files.forEach(f => onImageDrop(f));
  };

  const handleInlineEditKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if (e.key !== 'Escape' || isImeComposing(e)) return;
      e.preventDefault();
      e.stopPropagation();
      onTextEditEnd?.();
    },
    [onTextEditEnd]
  );

  return (
    <div
      className="canvas-container"
      role="application"
      aria-label="Thumbnail canvas workspace"
      tabIndex={-1}
      onDragOver={handleFileDragOver}
      onDrop={handleFileDrop}
    >
      <div
        ref={containerRef}
        className="canvas-viewport"
        style={{ cursor: getCursor() }}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseLeave}
        onDoubleClick={handleDoubleClick}
        onWheel={handleWheel}
      >
        <div
          className="canvas-wrapper"
          style={{
            width: canvas.width * canvas.zoom,
            height: canvas.height * canvas.zoom,
            transform: `translate(${canvas.panX}px, ${canvas.panY}px)`,
            filter: globalFilterString,
          }}
        >
          <div
            style={{
              transform: `scale(${canvas.zoom}) ${globalTransformString}`,
              transformOrigin: '0 0',
              width: canvas.width,
              height: canvas.height,
              position: 'relative',
            }}
          >
            {/* Main canvas */}
            <canvas
              ref={canvasRef}
              width={canvas.width}
              height={canvas.height}
              style={{ display: 'block' }}
            />
            {/* Overlay canvas for selection, guides, etc. */}
            <canvas
              ref={overlayCanvasRef}
              width={canvas.width}
              height={canvas.height}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                pointerEvents: 'none',
              }}
            />
            {/* Interactive upload zone overlays for composition template placeholders */}
            {onFillUploadZone && onClearUploadZone && (
              <UploadZoneOverlay
                layers={layers}
                onFillZone={onFillUploadZone}
                onClearZone={onClearUploadZone}
              />
            )}
            {/* Drag handle for template group layers — drag to Layouts to remove */}
            <TemplateGroupDragHandle
              layers={layers}
              selection={selection}
              onRemoveGroup={onRemoveTemplateGroup}
            />
            {/* Inline text editing overlay: floating pill for curved/warped text, metric-synced box for flat text */}
            {editingTextLayerId && (() => {
              const editLayer = layers.find(
                (l): l is TextLayer => l.id === editingTextLayerId && l.type === 'text'
              );
              if (!editLayer) return null;
              const t = editLayer.transform;

              if (isCurvedOrWarpedText(editLayer)) {
                const pillW = Math.min(360, Math.max(220, canvas.width - 16));
                const pillLeft = Math.max(
                  8,
                  Math.min(canvas.width - pillW - 8, t.x + t.width / 2 - pillW / 2)
                );
                const belowTop = t.y + t.height + 14;
                const pillTop = belowTop + 90 > canvas.height ? Math.max(8, t.y - 86) : belowTop;
                const modeLabel = (editLayer.warpType ?? 'none') !== 'none' ? 'warped' : 'curved';
                return (
                  <div
                    className="inline-edit-curved-pill"
                    role="dialog"
                    aria-label={`Edit ${modeLabel} text`}
                    style={{
                      position: 'absolute',
                      left: pillLeft,
                      top: pillTop,
                      width: pillW,
                      zIndex: 60,
                      background: 'rgba(17, 24, 39, 0.94)',
                      border: '1.5px solid rgba(99, 102, 241, 0.85)',
                      borderRadius: 10,
                      padding: '8px 10px',
                      boxShadow: '0 10px 28px rgba(0, 0, 0, 0.45)',
                      boxSizing: 'border-box',
                    }}
                  >
                    <div
                      style={{
                        fontSize: 10,
                        fontWeight: 600,
                        color: '#a5b4fc',
                        marginBottom: 4,
                        display: 'flex',
                        justifyContent: 'space-between',
                      }}
                    >
                      <span>Editing {modeLabel} text (live preview)</span>
                      <span style={{ color: '#9ca3af' }}>Esc to finish</span>
                    </div>
                    <textarea
                      ref={curvedInputRef}
                      className="inline-edit-textarea inline-edit-textarea--curved"
                      aria-label={`Live ${modeLabel} text input`}
                      rows={2}
                      value={editLayer.content}
                      onChange={e => onTextContentChange?.(editLayer.id, e.target.value)}
                      onBlur={() => onTextEditEnd?.()}
                      onMouseDown={e => e.stopPropagation()}
                      onKeyDown={handleInlineEditKeyDown}
                      style={{
                        width: '100%',
                        background: 'rgba(255, 255, 255, 0.06)',
                        border: '1px solid rgba(255, 255, 255, 0.14)',
                        borderRadius: 6,
                        padding: '6px 8px',
                        color: '#f9fafb',
                        fontFamily: 'Inter, sans-serif',
                        fontSize: 16,
                        lineHeight: '22px',
                        outline: 'none',
                        resize: 'none',
                        boxSizing: 'border-box',
                      }}
                    />
                  </div>
                );
              }

              const grabPad = 12; // px — outer grab zone around the textarea
              const strokePad = editLayer.strokeWidth || 0;
              const bgPad = editLayer.backgroundColor ? (editLayer.backgroundPadding ?? 10) : 0;
              const isAreaText = editLayer.autoWidth === false;
              const padX = isAreaText ? TEXT_BOX_PAD_X + strokePad + bgPad : 4;
              const lineCount = Math.max(1, (editLayer.content || '').split('\n').length);
              const lineH = Math.ceil(editLayer.fontSize * (editLayer.lineHeight || 1.15));
              const textareaContentHeight = lineCount * lineH;
              const padY = TEXT_BOX_PAD_Y + strokePad + bgPad;
              const vertPad =
                editLayer.verticalAlign === 'top'
                  ? Math.max(0, padY)
                  : editLayer.verticalAlign === 'bottom'
                    ? Math.max(padY, t.height - padY - textareaContentHeight)
                    : Math.max(0, Math.floor((t.height - textareaContentHeight) / 2));
              return (
                <div
                  style={{
                    position: 'absolute',
                    left: t.x - grabPad,
                    top: t.y - grabPad,
                    width: t.width + grabPad * 2,
                    height: t.height + grabPad * 2,
                    transform: t.rotation ? `rotate(${t.rotation}deg)` : undefined,
                    transformOrigin: 'center center',
                    zIndex: 50,
                    cursor: 'grab',
                    border: '1.5px dashed rgba(168,85,247,0.7)',
                    borderRadius: 4,
                    boxSizing: 'border-box',
                  }}
                  onMouseDown={e => {
                    // Grab zone: start dragging this text layer
                    e.stopPropagation();
                    const coords = getCanvasCoords(e);
                    onLayerSelect(editLayer.id);
                    setIsDraggingLayer(true);
                    setDraggedLayerId(editLayer.id);
                    setDragStartPos(coords);
                    setDragLayerStartTransform({ x: t.x, y: t.y });
                  }}
                >
                  <textarea
                    className="inline-edit-textarea"
                    autoFocus
                    wrap={isAreaText ? 'soft' : 'off'}
                    value={editLayer.content}
                    onChange={e => onTextContentChange?.(editLayer.id, e.target.value)}
                    onBlur={() => onTextEditEnd?.()}
                    onKeyDown={handleInlineEditKeyDown}
                    onMouseDown={e => {
                      // Inner typing zone: stop propagation so drag doesn't start
                      e.stopPropagation();
                    }}
                    style={{
                      ...INLINE_EDIT_STYLES,
                      position: 'absolute',
                      left: grabPad,
                      top: grabPad,
                      width: t.width,
                      height: t.height,
                      boxSizing: 'border-box',
                      paddingTop: vertPad,
                      paddingLeft: padX,
                      paddingRight: padX,
                      color: editLayer.fill,
                      fontFamily: editLayer.fontFamily,
                      fontSize: editLayer.fontSize,
                      fontWeight: editLayer.fontWeight,
                      fontStyle: editLayer.fontStyle,
                      textAlign: editLayer.textAlign as CanvasTextAlign,
                      letterSpacing: `${editLayer.letterSpacing || 0}px`,
                      textTransform: editLayer.textTransform,
                      lineHeight: `${lineH}px`,
                      whiteSpace: isAreaText ? 'pre-wrap' : 'pre',
                      overflowWrap: isAreaText ? 'anywhere' : 'normal',
                      caretColor: '#a855f7',
                      cursor: 'text',
                    }}
                  />
                </div>
              );
            })()}
          </div>
        </div>
      </div>

      {/* Zoom controls */}
      <div className="canvas-controls">
        <div className="zoom-control">
          <button onClick={zoomOut} title="Zoom out" aria-label="Zoom out">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ width: 14, height: 14 }}>
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>
          <span className="zoom-control__value">{Math.round(canvas.zoom * 100)}%</span>
          <button onClick={zoomIn} title="Zoom in" aria-label="Zoom in">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ width: 14, height: 14 }}>
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>
          <button onClick={zoomFit} title="Fit to view" aria-label="Fit to view" style={{ marginLeft: 8, width: 'auto', padding: '0 8px' }}>
            Fit
          </button>
        </div>
        <span style={{ color: 'var(--editor-text-muted)', fontSize: 11 }}>
          {canvas.width} × {canvas.height}
        </span>
      </div>

      {/* Crop confirmation UI */}
      {cropRect && activeTool === 'crop' && (
        <div className="crop-controls" style={{
          position: 'absolute',
          bottom: 48,
          left: '50%',
          transform: 'translateX(-50%)',
          display: 'flex',
          gap: 8,
          padding: '8px 12px',
          background: 'var(--editor-bg-medium)',
          borderRadius: 8,
          border: '1px solid var(--editor-border-default)',
          boxShadow: '0 4px 12px rgba(0,0,0,0.3)',
          zIndex: 100,
        }}>
          <span style={{ fontSize: 12, color: 'var(--editor-text-secondary)', alignSelf: 'center' }}>
            {Math.round(cropRect.width)} × {Math.round(cropRect.height)}
          </span>
          <button
            onClick={cancelCrop}
            style={{
              padding: '6px 12px',
              background: 'var(--editor-bg-dark)',
              border: '1px solid var(--editor-border-default)',
              borderRadius: 4,
              color: 'var(--editor-text-primary)',
              fontSize: 12,
              cursor: 'pointer',
            }}
          >
            Cancel
          </button>
          <button
            onClick={applyCrop}
            style={{
              padding: '6px 12px',
              background: 'var(--editor-accent)',
              border: 'none',
              borderRadius: 4,
              color: 'white',
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
            }}
          >
            Apply Crop
          </button>
        </div>
      )}
    </div>
  );
};

export default React.memo(CanvasEngine);
