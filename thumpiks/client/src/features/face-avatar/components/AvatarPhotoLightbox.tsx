import React, { useCallback, useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  RefreshCw,
  Sparkles,
  Star,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import {
  isEditableElement,
  isImeComposing,
} from '../../../utils/keyboardGuards';
import {
  AVATAR_ANGLE_LABELS,
  EXPRESSION_LABELS,
  getPhotoExpressionLabel,
  getSafePhotoUrl,
  isPhotoActiveForGeneration,
  isReferencePoolPhoto,
} from '../pure/display';
import {
  AVATAR_ANGLES,
  EXPRESSION_TAGS,
  type AvatarAngle,
  type ExpressionTag,
  type FaceAvatarPhotoRecord,
  type UpdateAvatarPhotoInput,
} from '../types';

export type LightboxZoomMode = 'fit' | 'actual' | '2x';

export interface AvatarPhotoLightboxProps {
  open: boolean;
  avatarName: string;
  photos: ReadonlyArray<FaceAvatarPhotoRecord>;
  currentIndex: number;
  busyPhotoIds: Readonly<Record<string, boolean>>;
  onOpenChange: (open: boolean) => void;
  onNavigate: (index: number) => void;
  onUpdatePhoto: (
    photoId: string,
    input: UpdateAvatarPhotoInput
  ) => Promise<void> | void;
  onDeletePhoto: (photoId: string) => Promise<void> | void;
  onOpenBeautyStudio?: (photoId: string) => void;
  onCreateVariant?: (photoId: string) => void;
  onCloseRestoreFocus?: (photoId: string | null) => void;
}

interface NaturalSize {
  width: number;
  height: number;
}

interface PanOffset {
  x: number;
  y: number;
}

interface DragState {
  pointerId: number;
  startX: number;
  startY: number;
  originPanX: number;
  originPanY: number;
  moved: boolean;
}

const ZOOM_OPTIONS: ReadonlyArray<{
  mode: LightboxZoomMode;
  label: string;
  title: string;
  announcement: string;
}> = [
  { mode: 'fit', label: 'Fit', title: 'Fit to screen', announcement: 'Fit' },
  {
    mode: 'actual',
    label: '1:1',
    title: '1:1 (100%)',
    announcement: '1:1 (100%)',
  },
  { mode: '2x', label: '2×', title: '2× zoom', announcement: '2×' },
];

const DRAG_THRESHOLD_PX = 4;

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

export const AvatarPhotoLightbox: React.FC<AvatarPhotoLightboxProps> = ({
  open,
  avatarName,
  photos,
  currentIndex,
  busyPhotoIds,
  onOpenChange,
  onNavigate,
  onUpdatePhoto,
  onDeletePhoto,
  onOpenBeautyStudio,
  onCreateVariant,
  onCloseRestoreFocus,
}) => {
  const safeIndex =
    photos.length > 0 ? clamp(currentIndex, 0, photos.length - 1) : -1;
  const activePhoto = safeIndex >= 0 ? photos[safeIndex] : null;
  const isDialogOpen = open && activePhoto !== null;

  const [zoomMode, setZoomMode] = useState<LightboxZoomMode>('fit');
  const [pan, setPan] = useState<PanOffset>({ x: 0, y: 0 });
  const [naturalSize, setNaturalSize] = useState<NaturalSize | null>(null);
  const [stageInnerSize, setStageInnerSize] = useState<NaturalSize | null>(null);
  const [imgError, setImgError] = useState(false);
  const [imgRetryNonce, setImgRetryNonce] = useState(0);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [isDragging, setIsDragging] = useState(false);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageEl, setStageEl] = useState<HTMLDivElement | null>(null);
  const setStageNode = useCallback((node: HTMLDivElement | null) => {
    stageRef.current = node;
    setStageEl(node);
  }, []);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const suppressNextClickRef = useRef(false);
  const lastViewedPhotoIdRef = useRef<string | null>(activePhoto?.id ?? null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Track last-viewed photo id so onCloseAutoFocus restores focus to the right card
  useEffect(() => {
    if (open && activePhoto) {
      lastViewedPhotoIdRef.current = activePhoto.id;
    }
  }, [open, activePhoto]);

  // Gracefully close or clamp index if photos shrink while lightbox is open
  useEffect(() => {
    if (!open) return;
    if (photos.length === 0) {
      onOpenChange(false);
      return;
    }
    if (currentIndex < 0 || currentIndex >= photos.length) {
      onNavigate(clamp(currentIndex, 0, photos.length - 1));
    }
  }, [open, photos.length, currentIndex, onNavigate, onOpenChange]);

  // Reset inspection state whenever active photo changes or lightbox opens/closes
  const activePhotoId = activePhoto?.id ?? null;
  useEffect(() => {
    setZoomMode('fit');
    setPan({ x: 0, y: 0 });
    setNaturalSize(null);
    setImgError(false);
    setImgRetryNonce(0);
    setConfirmDelete(false);
    setIsDragging(false);
    dragRef.current = null;
    suppressNextClickRef.current = false;
  }, [activePhotoId, open]);

  // Measure stage inner dimensions so Fit mode always constrains tall portraits
  // cleanly within the visible stage (avoiding CSS max-height: 100% inside an
  // auto-height <button> resolving to unconstrained natural height).
  useEffect(() => {
    if (!isDialogOpen || !stageEl) {
      setStageInnerSize(null);
      return;
    }

    const measure = () => {
      const rect = stageEl.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      // Leave horizontal room for prev/next chevrons and clean vertical breathing room
      const usableWidth = Math.max(160, Math.floor(rect.width - 112));
      const usableHeight = Math.max(160, Math.floor(rect.height - 48));
      setStageInnerSize(prev =>
        prev && prev.width === usableWidth && prev.height === usableHeight
          ? prev
          : { width: usableWidth, height: usableHeight }
      );
    };

    measure();

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(measure);
      observer.observe(stageEl);
      return () => observer.disconnect();
    }

    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [isDialogOpen, stageEl]);

  // Capture natural dimensions if image was already complete from browser cache
  useEffect(() => {
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      setNaturalSize({ width: img.naturalWidth, height: img.naturalHeight });
    }
  }, [activePhotoId, imgRetryNonce, open]);

  const computeClampedPan = useCallback(
    (nextX: number, nextY: number, mode: LightboxZoomMode): PanOffset => {
      if (mode === 'fit') {
        return { x: 0, y: 0 };
      }

      const stageRect = stageRef.current?.getBoundingClientRect();
      const stageWidth = stageRect?.width ?? 0;
      const stageHeight = stageRect?.height ?? 0;
      const scale = mode === '2x' ? 2 : 1;

      const baseWidth = naturalSize?.width ?? stageWidth;
      const baseHeight = naturalSize?.height ?? stageHeight;
      const renderedWidth = baseWidth * scale;
      const renderedHeight = baseHeight * scale;

      const maxPanX =
        stageWidth > 0
          ? Math.max(0, (renderedWidth - stageWidth) / 2)
          : Math.max(0, renderedWidth / 2);
      const maxPanY =
        stageHeight > 0
          ? Math.max(0, (renderedHeight - stageHeight) / 2)
          : Math.max(0, renderedHeight / 2);

      return {
        x: clamp(nextX, -maxPanX, maxPanX),
        y: clamp(nextY, -maxPanY, maxPanY),
      };
    },
    [naturalSize]
  );

  const handleSelectZoom = useCallback((mode: LightboxZoomMode) => {
    setZoomMode(mode);
    setPan({ x: 0, y: 0 });
  }, []);

  const handleEscapeKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (isImeComposing(event)) {
        event.preventDefault();
        return;
      }
      if (confirmDelete) {
        event.preventDefault();
        setConfirmDelete(false);
        return;
      }
      if (zoomMode !== 'fit') {
        event.preventDefault();
        setZoomMode('fit');
        setPan({ x: 0, y: 0 });
        return;
      }
      // Otherwise let Radix Dialog close cleanly via onOpenChange(false)
    },
    [confirmDelete, zoomMode]
  );

  const handleDialogKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (isImeComposing(event)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      const target = event.target;
      if (
        isEditableElement(target) ||
        (target instanceof Element &&
          Boolean(target.closest('select, input, textarea, [contenteditable]')))
      ) {
        return;
      }

      if (event.key === 'ArrowLeft') {
        if (safeIndex > 0) {
          event.preventDefault();
          onNavigate(safeIndex - 1);
        }
      } else if (event.key === 'ArrowRight') {
        if (safeIndex >= 0 && safeIndex < photos.length - 1) {
          event.preventDefault();
          onNavigate(safeIndex + 1);
        }
      }
    },
    [safeIndex, photos.length, onNavigate]
  );

  const handleStagePointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (zoomMode === 'fit' || event.button !== 0) return;
      if (
        event.target instanceof Element &&
        event.target.closest('[data-no-pan="true"], select, input, textarea')
      ) {
        return;
      }

      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originPanX: pan.x,
        originPanY: pan.y,
        moved: false,
      };
      setIsDragging(true);
      event.currentTarget.setPointerCapture?.(event.pointerId);
    },
    [zoomMode, pan.x, pan.y]
  );

  const handleStagePointerMove = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;

      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (Math.hypot(dx, dy) > DRAG_THRESHOLD_PX) {
        drag.moved = true;
      }

      if (drag.moved) {
        setPan(
          computeClampedPan(drag.originPanX + dx, drag.originPanY + dy, zoomMode)
        );
      }
    },
    [computeClampedPan, zoomMode]
  );

  const finishPointerDrag = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;

      if (drag.moved) {
        suppressNextClickRef.current = true;
      }

      dragRef.current = null;
      setIsDragging(false);

      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId);
      }
    },
    []
  );

  const handleBackdropClick = useCallback(() => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    onOpenChange(false);
  }, [onOpenChange]);

  const handleImageToggleZoom = useCallback(
    (event: React.MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      if (suppressNextClickRef.current) {
        suppressNextClickRef.current = false;
        return;
      }
      setZoomMode(prev => (prev === 'fit' ? '2x' : 'fit'));
      setPan({ x: 0, y: 0 });
    },
    []
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!activePhoto) return;
    try {
      await onDeletePhoto(activePhoto.id);
    } finally {
      if (mountedRef.current) {
        setConfirmDelete(false);
      }
    }
  }, [activePhoto, onDeletePhoto]);

  const handleRetryImage = useCallback(() => {
    setImgError(false);
    setNaturalSize(null);
    setImgRetryNonce(prev => prev + 1);
  }, []);

  if (!activePhoto) {
    return <Dialog.Root open={false} onOpenChange={onOpenChange} />;
  }

  const safeUrl = getSafePhotoUrl(activePhoto);
  const isBusy = Boolean(busyPhotoIds[activePhoto.id]);
  const isFirst = safeIndex <= 0;
  const isLast = safeIndex >= photos.length - 1;
  const zoomMeta =
    ZOOM_OPTIONS.find(option => option.mode === zoomMode) ?? ZOOM_OPTIONS[0];

  const fitMaxWidth = stageInnerSize
    ? naturalSize
      ? `${Math.min(stageInnerSize.width, naturalSize.width)}px`
      : `${stageInnerSize.width}px`
    : naturalSize
      ? `min(calc(100vw - 128px), ${naturalSize.width}px)`
      : 'calc(100vw - 128px)';

  const fitMaxHeight = stageInnerSize
    ? naturalSize
      ? `${Math.min(stageInnerSize.height, naturalSize.height)}px`
      : `${stageInnerSize.height}px`
    : naturalSize
      ? `min(calc(100dvh - 196px), ${naturalSize.height}px)`
      : 'calc(100dvh - 196px)';

  const imageStyle: React.CSSProperties =
    zoomMode === 'fit'
      ? {
          maxWidth: fitMaxWidth,
          maxHeight: fitMaxHeight,
          width: 'auto',
          height: 'auto',
        }
      : {
          maxWidth: 'none',
          maxHeight: 'none',
          width: naturalSize ? `${naturalSize.width}px` : undefined,
          height: naturalSize ? `${naturalSize.height}px` : undefined,
          transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${
            zoomMode === '2x' ? 2 : 1
          })`,
          transformOrigin: 'center center',
        };

  return (
    <Dialog.Root open={isDialogOpen} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[100] bg-black/90 backdrop-blur-sm" />
        <Dialog.Content
          aria-modal="true"
          onEscapeKeyDown={handleEscapeKeyDown}
          onKeyDown={handleDialogKeyDown}
          onInteractOutside={event => {
            if (suppressNextClickRef.current) {
              suppressNextClickRef.current = false;
              event.preventDefault();
            }
          }}
          onCloseAutoFocus={event => {
            event.preventDefault();
            onCloseRestoreFocus?.(lastViewedPhotoIdRef.current ?? null);
          }}
          className="fixed inset-0 z-[100] flex flex-col bg-black/90 text-slate-100 outline-none"
        >
          <Dialog.Title className="sr-only">
            {avatarName} photo preview
          </Dialog.Title>
          <Dialog.Description className="sr-only">
            Inspect full-resolution avatar photo, zoom, pan, or update angle,
            expression, primary status, or delete.
          </Dialog.Description>

          {/* Screen-reader live region for photo + zoom changes */}
          <div role="status" aria-live="polite" className="sr-only">
            {`Photo ${safeIndex + 1} of ${photos.length}: ${
              AVATAR_ANGLE_LABELS[activePhoto.angle]
            }, ${getPhotoExpressionLabel(activePhoto)}, zoom ${
              zoomMeta.announcement
            }`}
          </div>

          {/* Top Bar */}
          <header className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 border-b border-slate-800/90 bg-slate-950/90">
            <div className="flex items-center gap-2.5 min-w-0 flex-wrap">
              <span className="text-sm font-semibold text-white truncate">
                {avatarName}
              </span>
              <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-slate-800 text-slate-200 tabular-nums">
                {`${safeIndex + 1} / ${photos.length}`}
              </span>
              <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-slate-800/90 border border-slate-700 text-slate-300">
                {isReferencePoolPhoto(activePhoto)
                  ? 'Reference Pool'
                  : 'Expression Gallery'}
              </span>
              {activePhoto.sourceType === 'expression_pack' && (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-violet-500/20 border border-violet-500/40 text-violet-200">
                  AI
                </span>
              )}
              {activePhoto.modelLabel && (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-indigo-500/15 border border-indigo-500/35 text-indigo-200">
                  {activePhoto.modelLabel}
                </span>
              )}
              {naturalSize && (
                <span className="px-2 py-0.5 rounded-full text-xs font-medium bg-slate-800/90 border border-slate-700 text-slate-300 tabular-nums">
                  {`${naturalSize.width} × ${naturalSize.height} px`}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              <div
                role="group"
                aria-label="Zoom level"
                className="inline-flex items-center rounded-xl bg-slate-900 border border-slate-700 p-0.5"
              >
                {ZOOM_OPTIONS.map(option => {
                  const pressed = zoomMode === option.mode;
                  return (
                    <button
                      key={option.mode}
                      type="button"
                      title={option.title}
                      aria-pressed={pressed}
                      onClick={() => handleSelectZoom(option.mode)}
                      className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                        pressed
                          ? 'bg-indigo-600 text-white shadow'
                          : 'text-slate-300 hover:text-white hover:bg-slate-800'
                      }`}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>

              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="Close photo preview"
                  className="inline-flex items-center justify-center min-w-[40px] min-h-[40px] w-10 h-10 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-200 hover:text-white transition-colors"
                >
                  <X className="w-5 h-5" aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
          </header>

          {/* Dark Inspection Stage */}
          <div
            ref={setStageNode}
            data-testid="lightbox-stage"
            data-zoom-mode={zoomMode}
            onPointerDown={handleStagePointerDown}
            onPointerMove={handleStagePointerMove}
            onPointerUp={finishPointerDrag}
            onPointerCancel={finishPointerDrag}
            className={`relative flex-1 min-h-0 flex items-center justify-center overflow-hidden bg-black/90 p-4 sm:p-8 select-none ${
              zoomMode !== 'fit'
                ? `touch-none ${isDragging ? 'cursor-grabbing' : 'cursor-grab'}`
                : ''
            }`}
          >
            {/* Click-outside stage backdrop button (accessible alternative to div onClick) */}
            <button
              type="button"
              tabIndex={-1}
              aria-label="Dismiss backdrop"
              data-testid="lightbox-backdrop"
              onClick={handleBackdropClick}
              className="absolute inset-0 z-0 w-full h-full bg-transparent border-0 p-0 cursor-default"
            />

            {/* Previous Photo Chevron (kept mounted to preserve keyboard focus) */}
            <button
              type="button"
              data-no-pan="true"
              aria-label="Previous photo"
              disabled={isFirst}
              aria-disabled={isFirst}
              onClick={event => {
                event.stopPropagation();
                if (!isFirst) {
                  onNavigate(safeIndex - 1);
                }
              }}
              className="absolute left-3 sm:left-5 top-1/2 -translate-y-1/2 z-20 inline-flex items-center justify-center min-w-[40px] min-h-[40px] w-10 h-10 rounded-full bg-slate-950/85 hover:bg-slate-800 border border-slate-700 text-white shadow-lg transition-colors disabled:opacity-35 disabled:cursor-not-allowed"
            >
              <ChevronLeft className="w-5 h-5" aria-hidden="true" />
            </button>

            {/* Uncropped Photo or Broken/Unavailable Fallback */}
            {!safeUrl ? (
              <div className="relative z-10 flex flex-col items-center gap-2 text-center px-6 py-8 rounded-2xl bg-slate-900/90 border border-slate-800 max-w-sm">
                <AlertCircle
                  className="w-8 h-8 text-amber-400"
                  aria-hidden="true"
                />
                <p className="text-sm font-medium text-slate-200">
                  Photo URL is unavailable
                </p>
              </div>
            ) : imgError ? (
              <div
                role="alert"
                className="relative z-10 flex flex-col items-center gap-3 text-center px-6 py-8 rounded-2xl bg-slate-900/90 border border-slate-800 max-w-sm"
              >
                <AlertCircle
                  className="w-8 h-8 text-red-400"
                  aria-hidden="true"
                />
                <div className="space-y-1">
                  <p className="text-sm font-semibold text-white">
                    Could not load photo
                  </p>
                  <p className="text-xs text-slate-400">
                    The image failed to load. Check your connection and try
                    again.
                  </p>
                </div>
                <button
                  type="button"
                  data-no-pan="true"
                  onClick={event => {
                    event.stopPropagation();
                    handleRetryImage();
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors"
                >
                  <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                  Retry
                </button>
              </div>
            ) : (
              <button
                type="button"
                aria-label={
                  zoomMode === 'fit'
                    ? 'Zoom in photo to 2×'
                    : 'Reset photo zoom to Fit'
                }
                onClick={handleImageToggleZoom}
                className={`relative z-10 inline-flex items-center justify-center max-w-full max-h-full bg-transparent border-0 p-0 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 rounded ${
                  zoomMode === 'fit'
                    ? 'cursor-zoom-in'
                    : isDragging
                      ? 'cursor-grabbing'
                      : 'cursor-grab'
                }`}
              >
                <img
                  key={`${activePhoto.id}-${imgRetryNonce}`}
                  ref={imgRef}
                  src={safeUrl}
                  alt={`${avatarName} (${AVATAR_ANGLE_LABELS[activePhoto.angle]}, ${EXPRESSION_LABELS[activePhoto.expression]})`}
                  draggable={false}
                  onLoad={event => {
                    const target = event.currentTarget;
                    if (target.naturalWidth > 0 && target.naturalHeight > 0) {
                      setNaturalSize({
                        width: target.naturalWidth,
                        height: target.naturalHeight,
                      });
                    }
                  }}
                  onError={() => {
                    setNaturalSize(null);
                    setImgError(true);
                  }}
                  style={imageStyle}
                  className="object-contain select-none"
                />
              </button>
            )}

            {/* Next Photo Chevron (kept mounted to preserve keyboard focus) */}
            <button
              type="button"
              data-no-pan="true"
              aria-label="Next photo"
              disabled={isLast}
              aria-disabled={isLast}
              onClick={event => {
                event.stopPropagation();
                if (!isLast) {
                  onNavigate(safeIndex + 1);
                }
              }}
              className="absolute right-3 sm:right-5 top-1/2 -translate-y-1/2 z-20 inline-flex items-center justify-center min-w-[40px] min-h-[40px] w-10 h-10 rounded-full bg-slate-950/85 hover:bg-slate-800 border border-slate-700 text-white shadow-lg transition-colors disabled:opacity-35 disabled:cursor-not-allowed"
            >
              <ChevronRight className="w-5 h-5" aria-hidden="true" />
            </button>
          </div>

          {/* Bottom Inspection & Inline Edit Dock */}
          <footer className="border-t border-slate-800 bg-slate-950/95 px-4 py-3">
            <div className="max-w-4xl mx-auto flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2.5">
                <label className="inline-flex items-center gap-2 text-xs text-slate-400">
                  <span>Angle</span>
                  <select
                    aria-label="Lightbox photo angle"
                    value={activePhoto.angle}
                    disabled={isBusy}
                    onChange={event => {
                      void onUpdatePhoto(activePhoto.id, {
                        angle: event.target.value as AvatarAngle,
                      });
                    }}
                    className="px-2.5 py-1.5 rounded-lg text-xs bg-slate-900 border border-slate-700 text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:opacity-50"
                  >
                    {AVATAR_ANGLES.map(angle => (
                      <option key={angle} value={angle}>
                        {AVATAR_ANGLE_LABELS[angle]}
                      </option>
                    ))}
                  </select>
                </label>

                <label className="inline-flex items-center gap-2 text-xs text-slate-400">
                  <span>Expression</span>
                  <select
                    aria-label="Lightbox photo expression"
                    value={activePhoto.expression}
                    disabled={isBusy}
                    onChange={event => {
                      void onUpdatePhoto(activePhoto.id, {
                        expression: event.target.value as ExpressionTag,
                      });
                    }}
                    className="px-2.5 py-1.5 rounded-lg text-xs bg-slate-900 border border-slate-700 text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500 disabled:opacity-50"
                  >
                    {EXPRESSION_TAGS.map(expr => (
                      <option key={expr} value={expr}>
                        {EXPRESSION_LABELS[expr]}
                      </option>
                    ))}
                  </select>
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {onOpenBeautyStudio && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => {
                      onOpenChange(false);
                      onOpenBeautyStudio(activePhoto.id);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors disabled:opacity-50"
                  >
                    <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
                    Polish in Beauty Studio
                  </button>
                )}

                {onCreateVariant && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => {
                      onOpenChange(false);
                      onCreateVariant(activePhoto.id);
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-white border border-slate-600 transition-colors disabled:opacity-50"
                  >
                    <Wand2 className="w-3.5 h-3.5" aria-hidden="true" />
                    Create Variant
                  </button>
                )}

                {isReferencePoolPhoto(activePhoto) ? (
                  <>
                    <button
                      type="button"
                      disabled={isBusy}
                      aria-pressed={isPhotoActiveForGeneration(activePhoto)}
                      onClick={() => {
                        void onUpdatePhoto(activePhoto.id, {
                          isActiveReference:
                            !isPhotoActiveForGeneration(activePhoto),
                        });
                      }}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors disabled:opacity-50 ${
                        isPhotoActiveForGeneration(activePhoto)
                          ? 'bg-emerald-500/15 border-emerald-500/40 text-emerald-200 hover:bg-emerald-500/25'
                          : 'bg-slate-800 border-slate-700 text-slate-300 hover:bg-slate-700'
                      }`}
                    >
                      {isPhotoActiveForGeneration(activePhoto) ? (
                        <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                      ) : (
                        <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
                      )}
                      {isPhotoActiveForGeneration(activePhoto)
                        ? 'Active'
                        : 'Muted'}
                    </button>

                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => {
                        void onUpdatePhoto(activePhoto.id, { pool: 'gallery' });
                      }}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 transition-colors disabled:opacity-50"
                    >
                      <ArrowLeftRight className="w-3.5 h-3.5" aria-hidden="true" />
                      Move to Gallery
                    </button>

                    {activePhoto.isPrimary ? (
                      <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600/25 border border-indigo-500/50 text-indigo-200">
                        <Star className="w-3.5 h-3.5" aria-hidden="true" />
                        Primary
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => {
                          void onUpdatePhoto(activePhoto.id, {
                            isPrimary: true,
                          });
                        }}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 transition-colors disabled:opacity-50"
                      >
                        <Star className="w-3.5 h-3.5" aria-hidden="true" />
                        Set Primary
                      </button>
                    )}
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => {
                      void onUpdatePhoto(activePhoto.id, { pool: 'reference' });
                    }}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/40 text-emerald-200 transition-colors disabled:opacity-50"
                  >
                    <ArrowLeftRight className="w-3.5 h-3.5" aria-hidden="true" />
                    Move to Reference Pool
                  </button>
                )}

                {!confirmDelete ? (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => setConfirmDelete(true)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-red-500/15 hover:bg-red-500/25 border border-red-500/40 text-red-200 transition-colors disabled:opacity-50"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    Delete
                  </button>
                ) : (
                  <div className="inline-flex items-center gap-1.5 rounded-lg bg-red-500/15 border border-red-500/40 px-2.5 py-1">
                    <span className="text-xs font-medium text-red-200">
                      Delete?
                    </span>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => {
                        void handleConfirmDelete();
                      }}
                      className="px-2.5 py-1 rounded-md text-xs font-semibold bg-red-600 hover:bg-red-500 text-white transition-colors disabled:opacity-50"
                    >
                      Confirm Delete
                    </button>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => setConfirmDelete(false)}
                      className="px-2 py-1 rounded-md text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 transition-colors disabled:opacity-50"
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            </div>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

export default AvatarPhotoLightbox;
