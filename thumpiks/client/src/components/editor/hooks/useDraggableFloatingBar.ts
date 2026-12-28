import { useState, useRef, useLayoutEffect, useEffect, useCallback } from 'react';
import type React from 'react';

export interface FloatingBarPos {
  x: number;
  y: number;
}

export interface UseDraggableFloatingBarOptions {
  storageKey: string;
  containerRef?: React.RefObject<HTMLDivElement | null>;
  toolbarRef: React.RefObject<HTMLDivElement | null>;
  defaultAnchor: 'below-canvas' | 'above-canvas' | 'bottom-right';
  recomputeDeps: unknown[];
  enabled: boolean;
}

const EDGE_MARGIN = 12;
const CANVAS_GAP = 12;
const CONTROLS_BAR_HEIGHT = 36;
const ASK_AI_CLEARANCE = 56;
const ASK_AI_GAP = 6;
const HUD_OBSTACLE_WEIGHT = 10;
const DRAG_SLOP_PX = 4;

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function rectOverlapArea(a: Rect, b: Rect): number {
  const overlapW = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const overlapH = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return overlapW * overlapH;
}

function inflateRect(r: Rect, pad: number): Rect {
  return {
    left: r.left - pad,
    top: r.top - pad,
    right: r.right + pad,
    bottom: r.bottom + pad,
  };
}

function readPersistedPos(storageKey: string): FloatingBarPos | null {
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<FloatingBarPos>;
    if (
      typeof parsed?.x === 'number' &&
      Number.isFinite(parsed.x) &&
      typeof parsed?.y === 'number' &&
      Number.isFinite(parsed.y)
    ) {
      return { x: parsed.x, y: parsed.y };
    }
  } catch {
    // Ignore storage errors (private mode / corrupt value)
  }
  return null;
}

function writePersistedPos(storageKey: string, pos: FloatingBarPos | null): void {
  try {
    if (pos) {
      window.localStorage.setItem(storageKey, JSON.stringify({ x: Math.round(pos.x), y: Math.round(pos.y) }));
    } else {
      window.localStorage.removeItem(storageKey);
    }
  } catch {
    // Ignore storage errors
  }
}

export function useDraggableFloatingBar({
  storageKey,
  containerRef,
  toolbarRef,
  defaultAnchor,
  recomputeDeps,
  enabled,
}: UseDraggableFloatingBarOptions) {
  const [pinnedPos, setPinnedPos] = useState<FloatingBarPos | null>(() => readPersistedPos(storageKey));
  const [pos, setPos] = useState<FloatingBarPos | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const posRef = useRef<FloatingBarPos | null>(null);
  posRef.current = pos;
  const pinnedPosRef = useRef<FloatingBarPos | null>(pinnedPos);
  pinnedPosRef.current = pinnedPos;

  const dragRef = useRef<{
    pointerId: number;
    handleEl: HTMLElement;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    latestX: number;
    latestY: number;
    hasMoved: boolean;
  } | null>(null);

  const clampPos = useCallback((x: number, y: number): FloatingBarPos => {
    const container = containerRef?.current;
    const bar = toolbarRef.current;
    if (!container) return { x, y };

    const containerW = container.clientWidth || container.getBoundingClientRect().width;
    const containerH = container.clientHeight || container.getBoundingClientRect().height;
    const barW = bar?.offsetWidth || bar?.getBoundingClientRect().width || 0;
    const barH = bar?.offsetHeight || bar?.getBoundingClientRect().height || 0;

    if (containerW <= 0 || containerH <= 0) return { x, y };

    const maxX = Math.max(EDGE_MARGIN, containerW - barW - EDGE_MARGIN);
    const maxY = Math.max(EDGE_MARGIN, containerH - CONTROLS_BAR_HEIGHT - barH - EDGE_MARGIN);
    return {
      x: Math.round(Math.min(Math.max(x, EDGE_MARGIN), maxX)),
      y: Math.round(Math.min(Math.max(y, EDGE_MARGIN), maxY)),
    };
  }, [containerRef, toolbarRef]);

  const computeDefaultPos = useCallback((): FloatingBarPos | null => {
    const container = containerRef?.current;
    if (!container) return null;

    const bar = toolbarRef.current;
    const containerRect = container.getBoundingClientRect();
    const containerW = container.clientWidth || containerRect.width;
    const containerH = container.clientHeight || containerRect.height;
    const barW = bar?.offsetWidth || bar?.getBoundingClientRect().width || 0;
    const barH = bar?.offsetHeight || bar?.getBoundingClientRect().height || 0;

    if (containerW <= 0 || containerH <= 0) return null;

    const maxX = Math.max(EDGE_MARGIN, containerW - barW - EDGE_MARGIN);
    const maxY = Math.max(EDGE_MARGIN, containerH - CONTROLS_BAR_HEIGHT - barH - EDGE_MARGIN);

    const canvasWrapper =
      typeof container.querySelector === 'function'
        ? (container.querySelector('.canvas-wrapper') as HTMLElement | null)
        : null;
    const canvasRect = canvasWrapper ? canvasWrapper.getBoundingClientRect() : null;
    const hasCanvasRect = Boolean(canvasRect && canvasRect.width > 0 && canvasRect.height > 0);

    if (defaultAnchor === 'bottom-right') {
      return clampPos(maxX, maxY);
    }

    if (!hasCanvasRect || !canvasRect) {
      return defaultAnchor === 'below-canvas'
        ? clampPos((containerW - barW) / 2, maxY)
        : clampPos(maxX, EDGE_MARGIN);
    }

    const canvasRel: Rect = {
      left: canvasRect.left - containerRect.left,
      top: canvasRect.top - containerRect.top,
      right: canvasRect.right - containerRect.left,
      bottom: canvasRect.bottom - containerRect.top,
    };

    const askAiEl =
      typeof container.querySelector === 'function'
        ? (container.querySelector('.ai-command-trigger') as HTMLElement | null)
        : null;
    const askAiDomRect = askAiEl ? askAiEl.getBoundingClientRect() : null;
    const askAiRect: Rect =
      askAiDomRect && askAiDomRect.width > 0 && askAiDomRect.height > 0
        ? inflateRect(
            {
              left: askAiDomRect.left - containerRect.left,
              top: askAiDomRect.top - containerRect.top,
              right: askAiDomRect.right - containerRect.left,
              bottom: askAiDomRect.bottom - containerRect.top,
            },
            ASK_AI_GAP
          )
        : {
            left: containerW / 2 - 70,
            top: 0,
            right: containerW / 2 + 70,
            bottom: ASK_AI_CLEARANCE,
          };

    const canvasCenterX = canvasRel.left + (canvasRel.right - canvasRel.left - barW) / 2;
    const candidates: FloatingBarPos[] =
      defaultAnchor === 'below-canvas'
        ? [
            { x: canvasCenterX, y: canvasRel.bottom + CANVAS_GAP },
            { x: maxX, y: maxY },
            { x: EDGE_MARGIN, y: maxY },
            { x: canvasRel.right + CANVAS_GAP, y: Math.min(maxY, canvasRel.bottom - barH) },
            { x: canvasRel.left - barW - CANVAS_GAP, y: Math.min(maxY, canvasRel.bottom - barH) },
            { x: canvasCenterX, y: canvasRel.top - barH - CANVAS_GAP },
            { x: maxX, y: EDGE_MARGIN },
            { x: EDGE_MARGIN, y: EDGE_MARGIN },
          ]
        : [
            { x: canvasCenterX, y: canvasRel.top - barH - CANVAS_GAP },
            { x: maxX, y: EDGE_MARGIN },
            { x: EDGE_MARGIN, y: EDGE_MARGIN },
            { x: canvasRel.right + CANVAS_GAP, y: Math.max(EDGE_MARGIN, canvasRel.top) },
            { x: canvasRel.left - barW - CANVAS_GAP, y: Math.max(EDGE_MARGIN, canvasRel.top) },
            { x: maxX, y: maxY },
            { x: EDGE_MARGIN, y: maxY },
          ];

    const effW = Math.max(barW, 1);
    const effH = Math.max(barH, 1);
    let bestPos: FloatingBarPos | null = null;
    let bestScore = Infinity;

    for (const candidate of candidates) {
      const clamped = clampPos(candidate.x, candidate.y);
      const candRect: Rect = {
        left: clamped.x,
        top: clamped.y,
        right: clamped.x + effW,
        bottom: clamped.y + effH,
      };
      const score =
        rectOverlapArea(candRect, askAiRect) * HUD_OBSTACLE_WEIGHT +
        rectOverlapArea(candRect, canvasRel);
      if (score === 0) {
        return clamped;
      }
      if (score < bestScore) {
        bestScore = score;
        bestPos = clamped;
      }
    }

    return bestPos ?? clampPos(maxX, EDGE_MARGIN);
  }, [containerRef, toolbarRef, defaultAnchor, clampPos]);

  const applyEffectivePos = useCallback(() => {
    if (!enabled || dragRef.current) return;
    if (!containerRef?.current) {
      setPos(null);
      return;
    }
    const next = pinnedPosRef.current
      ? clampPos(pinnedPosRef.current.x, pinnedPosRef.current.y)
      : computeDefaultPos();
    if (!next) return;
    setPos(prev =>
      prev && Math.abs(prev.x - next.x) < 1 && Math.abs(prev.y - next.y) < 1
        ? prev
        : next
    );
  }, [enabled, containerRef, clampPos, computeDefaultPos]);

  // Recompute synchronously when anchor inputs or pinned state change
  useLayoutEffect(() => {
    applyEffectivePos();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applyEffectivePos, pinnedPos, ...recomputeDeps]);

  // Re-clamp on container resize and dynamic toolbar width changes (e.g. image vs text layer)
  useEffect(() => {
    if (!enabled || typeof ResizeObserver === 'undefined') return;
    const container = containerRef?.current;
    const bar = toolbarRef.current;
    if (!container && !bar) return;

    const observer = new ResizeObserver(() => {
      applyEffectivePos();
    });
    if (container) observer.observe(container);
    if (bar) observer.observe(bar);
    return () => observer.disconnect();
  }, [enabled, containerRef, toolbarRef, applyEffectivePos]);

  const cancelActiveDrag = useCallback(() => {
    const active = dragRef.current;
    if (!active) return;
    dragRef.current = null;
    try {
      if (active.handleEl.isConnected && active.handleEl.hasPointerCapture?.(active.pointerId)) {
        active.handleEl.releasePointerCapture(active.pointerId);
      }
    } catch {
      // Ignore capture release errors
    }
    if (active.hasMoved && toolbarRef.current) {
      toolbarRef.current.style.transform = `translate3d(${active.originX}px, ${active.originY}px, 0)`;
    }
    setIsDragging(false);
  }, [toolbarRef]);

  // Cancel active drag if toolbar is disabled (e.g. selection switch) or unmounted
  useEffect(() => {
    if (!enabled) {
      cancelActiveDrag();
    }
  }, [enabled, cancelActiveDrag]);

  useEffect(() => () => {
    cancelActiveDrag();
  }, [cancelActiveDrag]);

  // Escape key cancels an active drag (capture phase prevents editor clearSelection)
  useEffect(() => {
    if (!isDragging) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        cancelActiveDrag();
      }
    };
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [isDragging, cancelActiveDrag]);

  const resetPosition = useCallback(() => {
    setPinnedPos(null);
    pinnedPosRef.current = null;
    writePersistedPos(storageKey, null);
    const next = computeDefaultPos();
    if (next) {
      setPos(next);
      if (toolbarRef.current) {
        toolbarRef.current.style.transform = `translate3d(${next.x}px, ${next.y}px, 0)`;
      }
    }
  }, [storageKey, computeDefaultPos, toolbarRef]);

  const onPointerDown = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (!e.isPrimary || e.button !== 0) return;
    const pointerId = e.pointerId;
    const currentPos = posRef.current ?? computeDefaultPos() ?? { x: EDGE_MARGIN, y: EDGE_MARGIN };
    const handleEl = e.currentTarget;
    try {
      handleEl.setPointerCapture?.(pointerId);
    } catch {
      // Ignore synthetic events without active pointer
    }
    dragRef.current = {
      pointerId,
      handleEl,
      startX: e.clientX,
      startY: e.clientY,
      originX: currentPos.x,
      originY: currentPos.y,
      latestX: currentPos.x,
      latestY: currentPos.y,
      hasMoved: false,
    };
    // Omit e.preventDefault() so W3C compatibility mouse events (dblclick) still fire;
    // drag handle CSS applies touch-action: none and user-select: none.
    e.stopPropagation();
  }, [computeDefaultPos]);

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== e.pointerId) return;
    const dx = e.clientX - active.startX;
    const dy = e.clientY - active.startY;
    if (!active.hasMoved) {
      if (Math.hypot(dx, dy) < DRAG_SLOP_PX) return;
      active.hasMoved = true;
      setIsDragging(true);
    }
    const next = clampPos(active.originX + dx, active.originY + dy);
    active.latestX = next.x;
    active.latestY = next.y;
    if (toolbarRef.current) {
      toolbarRef.current.style.transform = `translate3d(${next.x}px, ${next.y}px, 0)`;
    }
  }, [clampPos, toolbarRef]);

  const onPointerUp = useCallback((e: React.PointerEvent<HTMLElement>) => {
    const active = dragRef.current;
    if (!active || active.pointerId !== e.pointerId) return;
    dragRef.current = null;
    try {
      if (active.handleEl.isConnected && active.handleEl.hasPointerCapture?.(active.pointerId)) {
        active.handleEl.releasePointerCapture(active.pointerId);
      }
    } catch {
      // Ignore capture release errors
    }
    if (!active.hasMoved) {
      setIsDragging(false);
      return;
    }
    const finalPos = { x: active.latestX, y: active.latestY };
    setPos(finalPos);
    setPinnedPos(finalPos);
    pinnedPosRef.current = finalPos;
    writePersistedPos(storageKey, finalPos);
    setIsDragging(false);
  }, [storageKey]);

  const onPointerCancel = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (dragRef.current?.pointerId === e.pointerId) {
      cancelActiveDrag();
    }
  }, [cancelActiveDrag]);

  const onLostPointerCapture = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (dragRef.current?.pointerId === e.pointerId) {
      cancelActiveDrag();
    }
  }, [cancelActiveDrag]);

  const onDoubleClick = useCallback((e: React.MouseEvent<HTMLElement>) => {
    e.preventDefault();
    e.stopPropagation();
    resetPosition();
  }, [resetPosition]);

  const onKeyDown = useCallback((e: React.KeyboardEvent<HTMLElement>) => {
    if (e.key === 'Home') {
      e.preventDefault();
      resetPosition();
    }
  }, [resetPosition]);

  return {
    pos,
    isPinned: pinnedPos !== null,
    isDragging,
    resetPosition,
    handleProps: {
      onPointerDown,
      onPointerMove,
      onPointerUp,
      onPointerCancel,
      onLostPointerCapture,
      onDoubleClick,
      onKeyDown,
    },
  };
}
