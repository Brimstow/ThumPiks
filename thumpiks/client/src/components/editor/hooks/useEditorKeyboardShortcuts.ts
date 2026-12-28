import { useEffect } from 'react';
import type { ToolType } from '../types/editor.types';
import {
  isAnyModalOpen,
  isEditableElement,
  isImeComposing,
} from '../../../utils/keyboardGuards';

interface UseEditorKeyboardShortcutsOptions {
  dispatch: (action: any) => void;
  canUndo: boolean;
  canRedo: boolean;
  clearSelection: () => void;
  selectionLayerIds: string[];
  layers: Array<{ id: string; type: string; children?: string[] }>;
  layerOrder: string[];
  handleSave: () => void;
  handleExport: () => void;
  handleClearCanvas: () => void;
  setIsFullCanvas: React.Dispatch<React.SetStateAction<boolean>>;
  onToggleLayersStrip?: () => void;
}

export function useEditorKeyboardShortcuts({
  dispatch,
  canUndo,
  canRedo,
  clearSelection,
  selectionLayerIds,
  layers,
  layerOrder,
  handleSave,
  handleExport,
  handleClearCanvas,
  setIsFullCanvas,
  onToggleLayersStrip,
}: UseEditorKeyboardShortcutsOptions) {
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      // Prevent shortcuts during IME composition, inside editable elements, or behind open modals
      if (isImeComposing(e)) return;
      if (isEditableElement(e.target) || isEditableElement(document.activeElement)) {
        return;
      }
      if (isAnyModalOpen()) return;

      const isMod = e.ctrlKey || e.metaKey;

      // Adaptive rail: Shift+L toggles pinned Layers mini-strip without starting inline text edit
      if (!isMod && e.shiftKey && e.key.toLowerCase() === 'l') {
        if (onToggleLayersStrip) {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          onToggleLayersStrip();
          return;
        }
      }

      // Tool shortcuts (allows Shift+<tool> as before; Shift+L falls through here in Classic mode)
      if (!isMod) {
        if (e.defaultPrevented) return;
        const toolMap: Record<string, ToolType> = {
          'v': 'select',
          'w': 'smart-select',
          'm': 'move',
          'b': 'brush',
          'e': 'eraser',
          'p': 'pen',
          'k': 'clone',
          'j': 'gradient',
          'r': 'rectangle',
          'o': 'ellipse',
          'g': 'polygon',
          'l': 'line',
          't': 'text',
          'i': 'eyedropper',
          'f': 'fill',
          'c': 'crop',
          'h': 'hand',
          'z': 'zoom',
        };

        if (toolMap[e.key.toLowerCase()]) {
          dispatch({ type: 'SET_TOOL', tool: toolMap[e.key.toLowerCase()] });
          return;
        }
      }

      // Modifier shortcuts
      if (isMod) {
        switch (e.key.toLowerCase()) {
          case 'z':
            e.preventDefault();
            if (e.shiftKey) {
              if (canRedo) dispatch({ type: 'REDO' });
            } else {
              if (canUndo) dispatch({ type: 'UNDO' });
            }
            break;
          case 'y':
            e.preventDefault();
            if (canRedo) dispatch({ type: 'REDO' });
            break;
          case 's':
            e.preventDefault();
            handleSave();
            break;
          case 'n':
            if (e.shiftKey) {
              e.preventDefault();
              handleClearCanvas();
            }
            break;
          case 'g':
            e.preventDefault();
            if (selectionLayerIds.length > 1) {
              dispatch({ type: 'GROUP_LAYERS', layerIds: selectionLayerIds });
            }
            break;
          case 'd':
            e.preventDefault();
            selectionLayerIds.forEach(id => {
              const layer = layers.find(l => l.id === id);
              if (layer) {
                dispatch({ type: 'DUPLICATE_LAYER', layerId: id });
              }
            });
            break;
          case 'a':
            e.preventDefault();
            if (e.shiftKey) {
              clearSelection();
            } else {
              dispatch({
                type: 'SET_SELECTION',
                selection: { layerIds: layers.map(l => l.id) },
              });
            }
            break;
          case 'e':
            e.preventDefault();
            handleExport();
            break;
          case '[':
            e.preventDefault();
            if (selectionLayerIds.length > 0 && layerOrder.length > 1) {
              const selectedId = selectionLayerIds[0];
              const currentIndex = layerOrder.indexOf(selectedId);
              if (currentIndex < layerOrder.length - 1) {
                const newOrder = [...layerOrder];
                [newOrder[currentIndex], newOrder[currentIndex + 1]] = [newOrder[currentIndex + 1], newOrder[currentIndex]];
                dispatch({ type: 'REORDER_LAYERS', layerIds: newOrder });
              }
            }
            break;
          case ']':
            e.preventDefault();
            if (selectionLayerIds.length > 0 && layerOrder.length > 1) {
              const selectedId = selectionLayerIds[0];
              const currentIndex = layerOrder.indexOf(selectedId);
              if (currentIndex > 0) {
                const newOrder = [...layerOrder];
                [newOrder[currentIndex], newOrder[currentIndex - 1]] = [newOrder[currentIndex - 1], newOrder[currentIndex]];
                dispatch({ type: 'REORDER_LAYERS', layerIds: newOrder });
              }
            }
            break;
        }
      }

      // Shift+modifier shortcuts
      if (isMod && e.shiftKey) {
        switch (e.key.toLowerCase()) {
          case 'g':
            e.preventDefault();
            if (selectionLayerIds.length === 1) {
              const selectedId = selectionLayerIds[0];
              const group = layers.find(l => l.type === 'group' && (l as any).children?.includes(selectedId));
              if (group) {
                dispatch({ type: 'UNGROUP_LAYER', groupId: group.id });
              }
            }
            break;
          case '[':
            e.preventDefault();
            if (selectionLayerIds.length > 0) {
              const selectedIds = selectionLayerIds.filter(id => layerOrder.includes(id));
              const otherLayers = layerOrder.filter(id => !selectedIds.includes(id));
              dispatch({ type: 'REORDER_LAYERS', layerIds: [...otherLayers, ...selectedIds] });
            }
            break;
          case ']':
            e.preventDefault();
            if (selectionLayerIds.length > 0) {
              const selectedIds = selectionLayerIds.filter(id => layerOrder.includes(id));
              const otherLayers = layerOrder.filter(id => !selectedIds.includes(id));
              dispatch({ type: 'REORDER_LAYERS', layerIds: [...selectedIds, ...otherLayers] });
            }
            break;
        }
      }

      // Other shortcuts
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        clearSelection();
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        selectionLayerIds.forEach(id => {
          dispatch({ type: 'REMOVE_LAYER', layerId: id });
        });
      }
      if (e.key === 'F11') {
        e.preventDefault();
        setIsFullCanvas(prev => !prev);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [dispatch, canUndo, canRedo, clearSelection, selectionLayerIds, layers, layerOrder, handleSave, handleExport, handleClearCanvas, setIsFullCanvas, onToggleLayersStrip]);
}
