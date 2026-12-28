/**
 * FloatingLayerToolbar
 * 
 * Contextual toolbar that appears near selected layers, providing
 * quick AI actions (Remove BG, Enhance, Upscale, etc.)
 */

import React, { useState, useMemo, useCallback, useRef } from 'react';
import { useBackendAI, BackendAIOperation } from '../../hooks/useBackendAI';
import { useModelTiers } from '../../features/ai-tools';
import { useDraggableFloatingBar } from './hooks/useDraggableFloatingBar';
import { STUDIO_Z_INDEX } from './constants/zIndex';
import type { Layer, ImageLayer } from './types/editor.types';
import Tooltip from '../ui/Tooltip';

// ============================================
// TYPES
// ============================================

interface FloatingLayerToolbarProps {
  selectedLayers: Layer[];
  onUpdateLayer: (layerId: string, updates: Partial<Layer>) => void;
  canvasContainerRef: React.RefObject<HTMLDivElement | null>;
  canvasZoom?: number;
  canvasPan?: { x: number; y: number };
}

interface AIAction {
  id: BackendAIOperation;
  label: string;
  icon: React.ReactNode;
  requiresImage: boolean;
}

// ============================================
// ICONS (inline SVGs for minimal dependencies)
// ============================================

const Icons = {
  RemoveBg: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="w-4 h-4">
      <rect x="3" y="3" width="18" height="18" rx="2" strokeDasharray="4 2" />
      <circle cx="12" cy="12" r="4" fill="currentColor" stroke="none" />
    </svg>
  ),
  Enhance: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="w-4 h-4">
      <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" />
    </svg>
  ),
  Upscale: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="w-4 h-4">
      <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />
    </svg>
  ),
  Inpaint: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="w-4 h-4">
      <path d="M12 19l7-7 3 3-7 7-3-3z" />
      <path d="M18 13l-1.5-7.5L2 2l3.5 14.5L13 18l5-5z" />
      <path d="M2 2l7.586 7.586" />
      <circle cx="11" cy="11" r="2" />
    </svg>
  ),
  FaceSwap: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="w-4 h-4">
      <circle cx="9" cy="9" r="6" />
      <path d="M15 9a6 6 0 1 1 0 12" strokeDasharray="3 2" />
      <path d="M12 15l4-4 4 4" />
    </svg>
  ),
  Loader: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="w-4 h-4 animate-spin">
      <path d="M21 12a9 9 0 1 1-6.219-8.56" />
    </svg>
  ),
  Grip: () => (
    <svg viewBox="0 0 16 16" fill="currentColor" width="12" height="14" aria-hidden="true">
      <circle cx="5" cy="3.5" r="1.25" />
      <circle cx="11" cy="3.5" r="1.25" />
      <circle cx="5" cy="8" r="1.25" />
      <circle cx="11" cy="8" r="1.25" />
      <circle cx="5" cy="12.5" r="1.25" />
      <circle cx="11" cy="12.5" r="1.25" />
    </svg>
  ),
  ResetPos: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="13" height="13" aria-hidden="true">
      <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
      <path d="M3 3v5h5" />
    </svg>
  ),
};

// ============================================
// AI ACTIONS CONFIG
// ============================================

const AI_ACTIONS: AIAction[] = [
  {
    id: 'remove-background',
    label: 'Remove BG',
    icon: <Icons.RemoveBg />,
    requiresImage: true,
  },
  {
    id: 'enhance',
    label: 'Enhance',
    icon: <Icons.Enhance />,
    requiresImage: true,
  },
  {
    id: 'upscale',
    label: 'Upscale',
    icon: <Icons.Upscale />,
    requiresImage: true,
  },
];

// ============================================
// COMPONENT
// ============================================

export const FloatingLayerToolbar: React.FC<FloatingLayerToolbarProps> = ({
  selectedLayers,
  onUpdateLayer,
  canvasContainerRef,
  canvasZoom = 1,
  canvasPan,
}) => {
  const { callBackendAI, isLoading, progress } = useBackendAI();
  const { getFlatConfig, getDefault } = useModelTiers();
  const [activeOperation, setActiveOperation] = useState<BackendAIOperation | null>(null);
  const [hoveredAction, setHoveredAction] = useState<string | null>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);

  const getActionCreditCost = useCallback((actionId: BackendAIOperation): number | null => {
    switch (actionId) {
      case 'remove-background':
        return getFlatConfig('remove-bg')?.credits ?? null;
      case 'enhance':
        return getFlatConfig('enhance')?.credits ?? null;
      case 'upscale':
        return getDefault('upscale')?.credits ?? null;
      default:
        return null;
    }
  }, [getFlatConfig, getDefault]);

  // Get the first selected image layer (AI ops only work on images)
  const selectedImageLayer = useMemo(() => {
    return selectedLayers.find((layer): layer is ImageLayer => layer.type === 'image');
  }, [selectedLayers]);

  const {
    pos: dragPos,
    isPinned,
    isDragging,
    handleProps,
    resetPosition,
  } = useDraggableFloatingBar({
    storageKey: 'thumpiks_floating_layer_toolbar_pos',
    containerRef: canvasContainerRef,
    toolbarRef,
    defaultAnchor: 'above-canvas',
    recomputeDeps: [canvasZoom, canvasPan?.x ?? 0, canvasPan?.y ?? 0, selectedImageLayer?.id],
    enabled: Boolean(selectedImageLayer),
  });

  // Handle AI operation
  const handleAIAction = useCallback(async (action: AIAction) => {
    if (!selectedImageLayer || isLoading) return;

    setActiveOperation(action.id);

    try {
      const request: Record<string, unknown> = {
        image: selectedImageLayer.src,
      };

      // Add operation-specific parameters
      if (action.id === 'upscale') {
        request.scale = 2;
      }

      const results = await callBackendAI(action.id, request);

      if (results && results.length > 0) {
        // Update the layer with the new image
        onUpdateLayer(selectedImageLayer.id, {
          src: results[0],
        } as Partial<ImageLayer>);
      }
    } catch (error) {
      console.error(`AI ${action.id} failed:`, error);
      // Error is handled by useBackendAI hook
    } finally {
      setActiveOperation(null);
    }
  }, [selectedImageLayer, isLoading, callBackendAI, onUpdateLayer]);

  // Don't render if no image layer selected or no container
  if (!selectedImageLayer || !canvasContainerRef.current) {
    return null;
  }

  const resolvedPos = dragPos ?? { x: 12, y: 12 };

  return (
    <div
      ref={toolbarRef}
      className={`floating-toolbar floating-toolbar--positioned${isDragging ? ' floating-toolbar--dragging' : ''}`}
      style={{
        position: 'absolute',
        left: 0,
        top: 0,
        transform: `translate3d(${resolvedPos.x}px, ${resolvedPos.y}px, 0)`,
        zIndex: STUDIO_Z_INDEX.FLOATING_TOOLBAR,
      }}
    >
      <div
        className="floating-toolbar__drag-handle"
        role="button"
        tabIndex={0}
        aria-label="Drag floating toolbar (double-click or press Home to reset position)"
        title="Drag to move • Double-click to reset"
        {...handleProps}
      >
        <Icons.Grip />
      </div>
      {AI_ACTIONS.map((action) => {
        const isActive = activeOperation === action.id;
        const isDisabled = isLoading || !action.requiresImage;
        const creditCost = getActionCreditCost(action.id);
        const tooltipLabel =
          typeof creditCost === 'number'
            ? `${action.label} (${creditCost} credit${creditCost === 1 ? '' : 's'})`
            : action.label;

        return (
          <div key={action.id} className="floating-toolbar__btn-wrapper">
            <Tooltip content={tooltipLabel} side="top">
            <button
              className={`floating-toolbar__btn ${isActive ? 'floating-toolbar__btn--active' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => handleAIAction(action)}
              onMouseEnter={() => setHoveredAction(action.id)}
              onMouseLeave={() => setHoveredAction(null)}
              disabled={isDisabled}
            >
              {isActive ? <Icons.Loader /> : action.icon}
              <span className="floating-toolbar__btn-label">{action.label}</span>
            </button>
            </Tooltip>
          </div>
        );
      })}
      {isPinned && (
        <button
          type="button"
          className="floating-toolbar__reset"
          aria-label="Reset floating toolbar position"
          title="Reset position"
          onMouseDown={(e) => e.preventDefault()}
          onClick={resetPosition}
        >
          <Icons.ResetPos />
        </button>
      )}

      {/* Progress indicator */}
      {isLoading && (
        <div className="floating-toolbar__progress">
          <div 
            className="floating-toolbar__progress-bar"
            style={{ width: `${progress}%` }}
          />
        </div>
      )}
    </div>
  );
};

export default React.memo(FloatingLayerToolbar);
