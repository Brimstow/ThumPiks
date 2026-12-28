/**
 * Contextual Quick Actions Toolbar
 * 
 * A floating toolbar that appears when layers are selected,
 * showing context-relevant AI actions based on layer type.
 * 
 * Inspired by Adobe Photoshop's Contextual Task Bar (2024-2025)
 */

import React, { useMemo, useCallback, useRef } from 'react';
import { useModelTiers } from '../../../features/ai-tools';
import { useDraggableFloatingBar } from '../hooks/useDraggableFloatingBar';
import { STUDIO_Z_INDEX } from '../constants/zIndex';
import type { Layer, ImageLayer, TextLayer, ShapeLayer, QuickAction, QuickActionType } from '../types/editor.types';

// ============================================
// ICONS
// ============================================

const Icons = {
  RemoveBg: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
      <path d="m7 21-4.3-4.3c-1-1-1-2.5 0-3.4l9.6-9.6c1-1 2.5-1 3.4 0l5.6 5.6c1 1 1 2.5 0 3.4L13 21" />
      <path d="M22 21H7" /><path d="m5 11 9 9" />
    </svg>
  ),
  Upscale: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
      <polyline points="15 3 21 3 21 9" /><polyline points="9 21 3 21 3 15" />
      <line x1="21" y1="3" x2="14" y2="10" /><line x1="3" y1="21" x2="10" y2="14" />
    </svg>
  ),
  Enhance: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
      <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" />
    </svg>
  ),
  Replace: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
      <path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
      <path d="M3 3v5h5" />
      <path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" />
      <path d="M16 16h5v5" />
    </svg>
  ),
  Expand: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
      <polyline points="15 3 21 3 21 9" />
      <polyline points="9 21 3 21 3 15" />
      <polyline points="21 3 14 10" />
      <polyline points="3 21 10 14" />
    </svg>
  ),
  Inpaint: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
      <path d="M15 4V2M15 16v-2M8 9h2M20 9h2M17.8 11.8 19 13M17.8 6.2 19 5M3 21l9-9M12.2 6.2 11 5" />
    </svg>
  ),
  FaceSwap: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
      <circle cx="12" cy="8" r="5" /><path d="M20 21a8 8 0 1 0-16 0" />
    </svg>
  ),
  Restyle: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
      <path d="M4 7V4h16v3" /><path d="M9 20h6" /><path d="M12 4v16" />
    </svg>
  ),
  Effects: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  ),
  Sparkles: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
      <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" />
    </svg>
  ),
  Decompose: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
      <path d="M12 2H2v10l9.29 9.29c.94.94 2.48.94 3.42 0l6.58-6.58c.94-.94.94-2.48 0-3.42L12 2Z" />
      <path d="M7 7h.01" />
    </svg>
  ),
  MagicGrab: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
      <path d="M12 3l1.8 4.2L18 9l-4.2 1.8L12 15l-1.8-4.2L6 9l4.2-1.8L12 3Z" />
      <rect x="3" y="3" width="18" height="18" rx="2" strokeDasharray="3 3" />
    </svg>
  ),
  GrabText: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16">
      <polyline points="4 7 4 4 20 4 20 7" />
      <line x1="9" y1="20" x2="15" y2="20" />
      <line x1="12" y1="4" x2="12" y2="20" />
    </svg>
  ),
  Loader: () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" width="16" height="16" className="animate-spin">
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
// TYPES
// ============================================

interface ContextualToolbarProps {
  selectedLayers: Layer[];
  layerBounds: { x: number; y: number; width: number; height: number } | null;
  canvasZoom: number;
  canvasPan: { x: number; y: number };
  onAction: (action: QuickActionType, layerId: string) => void;
  loadingActions: Set<string>;  // Set of action IDs currently loading
  containerRef?: React.RefObject<HTMLDivElement | null>;
}

// ============================================
// ACTION DEFINITIONS
// ============================================

const IMAGE_ACTIONS: QuickAction[] = [
  { id: 'remove-bg', label: 'Remove BG', icon: 'RemoveBg', enabled: true, loading: false, tooltip: 'Remove background with AI' },
  { id: 'upscale', label: 'Upscale', icon: 'Upscale', enabled: true, loading: false, tooltip: 'Upscale image 2x or 4x' },
  { id: 'enhance', label: 'Enhance', icon: 'Enhance', enabled: true, loading: false, tooltip: 'AI image enhancement' },
  { id: 'replace', label: 'Replace', icon: 'Replace', enabled: true, loading: false, tooltip: 'Replace object with AI' },
  { id: 'expand', label: 'Expand', icon: 'Expand', enabled: true, loading: false, tooltip: 'Generatively expand image' },
  { id: 'decompose', label: 'Decompose', icon: 'Decompose', enabled: true, loading: false, tooltip: 'Smart Decompose into cutouts + clean plate' },
  { id: 'magic-grab', label: 'Magic Grab', icon: 'MagicGrab', enabled: true, loading: false, tooltip: 'Grab an object or sub-element onto its own layer' },
  { id: 'grab-text', label: 'Grab Text', icon: 'GrabText', enabled: true, loading: false, tooltip: 'Convert baked text into editable TextLayers' },
];

const TEXT_ACTIONS: QuickAction[] = [
  { id: 'ai-rewrite', label: 'AI Rewrite', icon: 'Sparkles', enabled: true, loading: false, tooltip: 'Generate click-worthy alternatives' },
  { id: 'restyle', label: 'Restyle', icon: 'Restyle', enabled: true, loading: false, tooltip: 'AI text styling' },
  { id: 'effects', label: 'Effects', icon: 'Effects', enabled: true, loading: false, tooltip: 'Add text effects' },
];

const SHAPE_ACTIONS: QuickAction[] = [
  { id: 'effects', label: 'Effects', icon: 'Effects', enabled: true, loading: false, tooltip: 'Add shape effects' },
];

// ============================================
// COMPONENT
// ============================================

const ContextualToolbar: React.FC<ContextualToolbarProps> = ({
  selectedLayers,
  layerBounds,
  canvasZoom,
  canvasPan,
  onAction,
  loadingActions,
  containerRef,
}) => {
  const { getFlatConfig } = useModelTiers();
  const toolbarRef = useRef<HTMLDivElement>(null);

  // Format dynamic credit suffix from server config (empty when loading/unavailable)
  const formatRangeSuffix = useCallback((toolIds: string[]) => {
    const costs = toolIds
      .map(id => getFlatConfig(id)?.credits)
      .filter((c): c is number => typeof c === 'number');
    if (costs.length === 0) return '';
    const min = Math.min(...costs);
    const max = Math.max(...costs);
    return min === max
      ? ` (${min} credit${min === 1 ? '' : 's'})`
      : ` (${min}-${max} credits)`;
  }, [getFlatConfig]);

  // Determine available actions based on selected layer type (always called before early return)
  const actions = useMemo(() => {
    if (selectedLayers.length !== 1) {
      return [];
    }

    const layer = selectedLayers[0];
    switch (layer.type) {
      case 'image':
        return IMAGE_ACTIONS.map(action => {
          if (action.id === 'decompose') {
            return {
              ...action,
              tooltip: `${action.tooltip}${formatRangeSuffix(['decompose', 'decompose-multi', 'decompose-full'])}`,
            };
          }
          if (action.id === 'magic-grab') {
            return {
              ...action,
              tooltip: `${action.tooltip}${formatRangeSuffix(['magic-grab-cutout', 'magic-grab'])}`,
            };
          }
          if (action.id === 'grab-text') {
            return {
              ...action,
              tooltip: `${action.tooltip}${formatRangeSuffix(['grab-text-ocr', 'grab-text'])}`,
            };
          }
          return action;
        });
      case 'text':
        return TEXT_ACTIONS;
      case 'shape':
        return SHAPE_ACTIONS;
      default:
        return [];
    }
  }, [selectedLayers, formatRangeSuffix]);

  const {
    pos: dragPos,
    isPinned,
    isDragging,
    handleProps,
    resetPosition,
  } = useDraggableFloatingBar({
    storageKey: 'thumpiks_contextual_toolbar_pos',
    containerRef,
    toolbarRef,
    defaultAnchor: 'below-canvas',
    recomputeDeps: [canvasZoom, canvasPan.x, canvasPan.y, actions.length, layerBounds],
    enabled: selectedLayers.length > 0 && actions.length > 0,
  });

  // Fallback style when rendered standalone without containerRef (e.g. isolated unit tests)
  const toolbarStyle = useMemo(() => {
    if (dragPos) {
      return {
        position: 'absolute' as const,
        left: 0,
        top: 0,
        transform: `translate3d(${dragPos.x}px, ${dragPos.y}px, 0)`,
        zIndex: STUDIO_Z_INDEX.CONTEXTUAL_TOOLBAR,
      };
    }
    if (!layerBounds) {
      return null;
    }
    const x = layerBounds.x + layerBounds.width / 2;
    const y = layerBounds.y + layerBounds.height + 12;

    return {
      position: 'absolute' as const,
      left: `${x}px`,
      top: `${y}px`,
      transform: 'translateX(-50%)',
      zIndex: STUDIO_Z_INDEX.CONTEXTUAL_TOOLBAR,
    };
  }, [dragPos, layerBounds]);

  const handleAction = useCallback((actionId: QuickActionType) => {
    if (selectedLayers.length === 1) {
      onAction(actionId, selectedLayers[0].id);
    }
  }, [selectedLayers, onAction]);

  // Get icon component by name
  const getIcon = (iconName: string, loading: boolean) => {
    if (loading) return <Icons.Loader />;
    const IconComponent = Icons[iconName as keyof typeof Icons];
    return IconComponent ? <IconComponent /> : null;
  };

  if (selectedLayers.length === 0 || !toolbarStyle || actions.length === 0) {
    return null;
  }

  return (
    <div
      ref={toolbarRef}
      className={`contextual-toolbar${dragPos ? ' contextual-toolbar--positioned' : ''}${isDragging ? ' contextual-toolbar--dragging' : ''}`}
      style={toolbarStyle}
    >
      <div className="contextual-toolbar__inner">
        <div
          className="contextual-toolbar__drag-handle"
          role="button"
          tabIndex={0}
          aria-label="Drag contextual toolbar (double-click or press Home to reset position)"
          title="Drag to move • Double-click to reset"
          {...handleProps}
        >
          <Icons.Grip />
        </div>
        {actions.map((action) => {
          const isLoading = loadingActions.has(action.id);
          return (
            <button
              key={action.id}
              className={`contextual-toolbar__action ${isLoading ? 'loading' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => handleAction(action.id)}
              disabled={!action.enabled || isLoading}
              title={action.tooltip}
            >
              {getIcon(action.icon, isLoading)}
              <span className="contextual-toolbar__label">{action.label}</span>
            </button>
          );
        })}
        {isPinned && (
          <button
            type="button"
            className="contextual-toolbar__reset"
            aria-label="Reset contextual toolbar position"
            title="Reset position"
            onMouseDown={(e) => e.preventDefault()}
            onClick={resetPosition}
          >
            <Icons.ResetPos />
          </button>
        )}
      </div>
    </div>
  );
};

export default React.memo(ContextualToolbar);
