import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Columns2, Eye, SlidersHorizontal } from 'lucide-react';
import { isEditableElement, isImeComposing } from '../../utils/keyboardGuards';

export type BeforeAfterMode = 'side-by-side' | 'split' | 'flash';

export interface BeforeAfterCompareProps {
  before: React.ReactNode;
  after: React.ReactNode;
  afterOverlay?: React.ReactNode;
  beforeLabel?: string;
  afterLabel?: string;
  mode: BeforeAfterMode;
  onModeChange: (mode: BeforeAfterMode) => void;
  /** Disable hold-to-flash Spacebar shortcut (e.g., when modal is closed or inactive). */
  enableKeyboardShortcuts?: boolean;
  /** Hide mode toggle buttons if parent renders custom toolbar. */
  hideModeToggle?: boolean;
  className?: string;
}

const MODE_OPTIONS: ReadonlyArray<{
  id: BeforeAfterMode;
  label: string;
  icon: React.FC<{ className?: string }>;
}> = [
  { id: 'side-by-side', label: 'Side by Side', icon: Columns2 },
  { id: 'split', label: 'Split Wipe', icon: SlidersHorizontal },
  { id: 'flash', label: 'Hold Original', icon: Eye },
];

const SPLIT_STEP_PERCENT = 5;

function clampPercent(value: number): number {
  return Math.min(Math.max(value, 0), 100);
}

export const BeforeAfterCompare: React.FC<BeforeAfterCompareProps> = ({
  before,
  after,
  afterOverlay,
  beforeLabel = 'Original',
  afterLabel = 'Polished',
  mode,
  onModeChange,
  enableKeyboardShortcuts = true,
  hideModeToggle = false,
  className = '',
}) => {
  const [splitPercent, setSplitPercent] = useState(50);
  const [isFlashingOriginal, setIsFlashingOriginal] = useState(false);
  const [isDraggingSplit, setIsDraggingSplit] = useState(false);
  const splitContainerRef = useRef<HTMLDivElement | null>(null);

  const updateSplitFromClientX = useCallback((clientX: number) => {
    const el = splitContainerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pct = ((clientX - rect.left) / rect.width) * 100;
    setSplitPercent(clampPercent(pct));
  }, []);

  useEffect(() => {
    if (!enableKeyboardShortcuts) {
      setIsFlashingOriginal(false);
      return;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.code !== 'Space' || event.repeat) return;
      if (isImeComposing(event) || isEditableElement(event.target)) return;
      event.preventDefault();
      setIsFlashingOriginal(true);
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.code !== 'Space') return;
      setIsFlashingOriginal(false);
    };

    const handleBlur = () => {
      setIsFlashingOriginal(false);
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
    window.addEventListener('blur', handleBlur);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
      window.removeEventListener('keyup', handleKeyUp);
      window.removeEventListener('blur', handleBlur);
    };
  }, [enableKeyboardShortcuts]);

  const handleSplitPointerDown = (
    event: React.PointerEvent<HTMLDivElement>
  ) => {
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setIsDraggingSplit(true);
    updateSplitFromClientX(event.clientX);
  };

  const handleSplitPointerMove = (
    event: React.PointerEvent<HTMLDivElement>
  ) => {
    if (!isDraggingSplit) return;
    updateSplitFromClientX(event.clientX);
  };

  const handleSplitPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (isDraggingSplit) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      setIsDraggingSplit(false);
    }
  };

  const handleSplitKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      setSplitPercent(prev => clampPercent(prev - SPLIT_STEP_PERCENT));
    } else if (event.key === 'ArrowRight') {
      event.preventDefault();
      setSplitPercent(prev => clampPercent(prev + SPLIT_STEP_PERCENT));
    } else if (event.key === 'Home') {
      event.preventDefault();
      setSplitPercent(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      setSplitPercent(100);
    }
  };

  const effectiveShowOriginal =
    mode === 'flash' ? isFlashingOriginal : isFlashingOriginal;

  return (
    <div className={`flex flex-col gap-3 min-h-0 ${className}`}>
      {!hideModeToggle && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            role="group"
            aria-label="Comparison mode"
            className="inline-flex items-center rounded-lg bg-slate-200/80 dark:bg-slate-800/90 p-0.5 border border-slate-300/70 dark:border-slate-700"
          >
            {MODE_OPTIONS.map(option => {
              const Icon = option.icon;
              const isActive = mode === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  aria-pressed={isActive}
                  onClick={() => onModeChange(option.id)}
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-medium transition-colors ${
                    isActive
                      ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-white shadow-sm'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" aria-hidden="true" />
                  {option.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onPointerDown={() => setIsFlashingOriginal(true)}
            onPointerUp={() => setIsFlashingOriginal(false)}
            onPointerLeave={() => setIsFlashingOriginal(false)}
            onPointerCancel={() => setIsFlashingOriginal(false)}
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors select-none ${
              isFlashingOriginal
                ? 'bg-amber-500/20 border-amber-500/60 text-amber-200'
                : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
            }`}
          >
            <Eye className="w-3.5 h-3.5" aria-hidden="true" />
            {isFlashingOriginal ? 'Showing Original' : 'Hold to Compare (Space)'}
          </button>
        </div>
      )}

      {/* Single persistent layout tree so `after` (e.g. WebGL <canvas>) never unmounts on mode switches */}
      <div
        className={`grid gap-3 flex-1 min-h-0 ${
          mode === 'side-by-side' ? 'grid-cols-1 md:grid-cols-2' : 'grid-cols-1'
        }`}
      >
        {mode === 'side-by-side' && (
          <div
            key="before-pane"
            className="relative rounded-xl overflow-hidden bg-slate-950 border border-slate-700/70 flex items-center justify-center min-h-[240px]"
          >
            <span className="pointer-events-none absolute top-2.5 left-2.5 z-10 px-2 py-0.5 rounded-full text-[11px] font-medium bg-black/70 text-white">
              {beforeLabel}
            </span>
            {before}
          </div>
        )}

        <div
          key="after-pane"
          ref={mode === 'split' ? splitContainerRef : undefined}
          data-testid={
            mode === 'flash' ? 'before-after-flash-stage' : undefined
          }
          onPointerDown={
            mode === 'flash'
              ? event => {
                  if (afterOverlay) return;
                  if (event.button === 0) setIsFlashingOriginal(true);
                }
              : undefined
          }
          onPointerUp={
            mode === 'flash' ? () => setIsFlashingOriginal(false) : undefined
          }
          onPointerLeave={
            mode === 'flash' ? () => setIsFlashingOriginal(false) : undefined
          }
          onPointerCancel={
            mode === 'flash' ? () => setIsFlashingOriginal(false) : undefined
          }
          className={`relative rounded-xl overflow-hidden bg-slate-950 border flex items-center justify-center select-none ${
            mode === 'side-by-side'
              ? 'border-indigo-500/40 min-h-[240px]'
              : 'border-slate-700/70 min-h-[300px]'
          }`}
        >
          {/* Base Polished / After layer (always mounted) */}
          <div
            className={
              effectiveShowOriginal
                ? 'invisible w-full h-full flex items-center justify-center'
                : 'w-full h-full flex items-center justify-center'
            }
          >
            {after}
          </div>

          {/* Split Wipe: clipped Original on left, Polished visible on right */}
          {mode === 'split' && !effectiveShowOriginal && (
            <div
              data-testid="before-after-split-clip"
              className="absolute inset-0 z-[5] flex items-center justify-center pointer-events-none"
              style={{
                clipPath: `inset(0 ${100 - splitPercent}% 0 0)`,
              }}
            >
              {before}
            </div>
          )}

          {/* Hold-to-Flash / Spacebar Original overlay */}
          {effectiveShowOriginal && (
            <div className="absolute inset-0 z-[8] flex items-center justify-center bg-slate-950">
              {before}
            </div>
          )}

          {/* Labels */}
          {mode === 'split' ? (
            <>
              <span className="pointer-events-none absolute top-2.5 left-2.5 z-10 px-2 py-0.5 rounded-full text-[11px] font-medium bg-black/70 text-white">
                {beforeLabel}
              </span>
              <span className="pointer-events-none absolute top-2.5 right-2.5 z-10 px-2 py-0.5 rounded-full text-[11px] font-medium bg-indigo-600/90 text-white">
                {afterLabel}
              </span>
            </>
          ) : (
            <span
              className={`pointer-events-none absolute top-2.5 left-2.5 z-10 px-2 py-0.5 rounded-full text-[11px] font-medium text-white ${
                effectiveShowOriginal
                  ? mode === 'flash'
                    ? 'bg-amber-600/90'
                    : 'bg-black/70'
                  : 'bg-indigo-600/90'
              }`}
            >
              {effectiveShowOriginal ? beforeLabel : afterLabel}
            </span>
          )}

          {/* Draggable Split Wipe divider */}
          {mode === 'split' && !effectiveShowOriginal && (
            <div
              role="slider"
              tabIndex={0}
              aria-label="Before and after split divider"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(splitPercent)}
              onPointerDown={handleSplitPointerDown}
              onPointerMove={handleSplitPointerMove}
              onPointerUp={handleSplitPointerUp}
              onPointerCancel={handleSplitPointerUp}
              onKeyDown={handleSplitKeyDown}
              className="absolute top-0 bottom-0 w-8 -ml-4 z-20 cursor-ew-resize flex items-center justify-center focus:outline-none group"
              style={{ left: `${splitPercent}%` }}
            >
              <span className="block w-0.5 h-full bg-white shadow-[0_0_8px_rgba(0,0,0,0.8)]" />
              <span className="absolute w-7 h-7 rounded-full bg-white text-slate-900 shadow-lg flex items-center justify-center border border-slate-300 group-focus-visible:ring-2 group-focus-visible:ring-indigo-500">
                <SlidersHorizontal className="w-3.5 h-3.5" aria-hidden="true" />
              </span>
            </div>
          )}

          {!effectiveShowOriginal && afterOverlay}
        </div>
      </div>
    </div>
  );
};
