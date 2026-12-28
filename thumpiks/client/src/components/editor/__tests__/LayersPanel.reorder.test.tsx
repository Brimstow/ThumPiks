import React from 'react';
import { render } from '@testing-library/react';
import '@testing-library/jest-dom';

let capturedLayerOrder: string[] = [];
let capturedOnReorder: ((from: number, to: number) => void) | null = null;

jest.mock('../../../features/drag-drop', () => ({
  LayerSortableList: ({ layerOrder, onReorder, children }: any) => {
    capturedLayerOrder = layerOrder;
    capturedOnReorder = onReorder;
    return <div data-testid="mock-sortable-list">{children}</div>;
  },
  SortableLayerItem: ({ children }: any) => <div>{children}</div>,
  DragHandle: () => <button type="button">drag</button>,
  DragInstructions: () => null,
  LayerDragHandle: () => null,
}));

import LayersPanel from '../panels/LayersPanel';
import type { Layer } from '../types/editor.types';

function makeLayer(id: string, name: string): Layer {
  return {
    id,
    name,
    type: 'text',
    visible: true,
    locked: false,
    opacity: 100,
    blendMode: 'normal',
    effects: [],
    transform: { x: 0, y: 0, width: 100, height: 50, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
    content: name,
    fontFamily: 'Inter',
    fontSize: 24,
    fontWeight: 700,
    fontStyle: 'normal',
    textAlign: 'left',
    verticalAlign: 'top',
    fill: '#ffffff',
    stroke: '#000000',
    strokeWidth: 0,
    letterSpacing: 0,
    lineHeight: 1.2,
    textDecoration: 'none',
    textTransform: 'none',
  } as Layer;
}

describe('LayersPanel reversed-index drag reorder mapping', () => {
  const layers = [
    makeLayer('bottom', 'Bottom'),
    makeLayer('middle', 'Middle'),
    makeLayer('top', 'Top'),
  ];
  // Canonical render order: index 0 = bottom, 1 = middle, 2 = top
  // Visual order (top first): index 0 = top, 1 = middle, 2 = bottom
  const layerOrder = ['bottom', 'middle', 'top'];

  beforeEach(() => {
    capturedLayerOrder = [];
    capturedOnReorder = null;
  });

  function setup(order = layerOrder, list = layers) {
    const onLayerReorder = jest.fn();
    render(
      <LayersPanel
        layers={list}
        layerOrder={order}
        selection={{ layerIds: [] }}
        onLayerSelect={jest.fn()}
        onLayerVisibilityToggle={jest.fn()}
        onLayerLockToggle={jest.fn()}
        onLayerReorder={onLayerReorder}
        onLayerDelete={jest.fn()}
        onLayerDuplicate={jest.fn()}
        onLayerUpdate={jest.fn()}
        onAddLayer={jest.fn()}
        onGroupLayers={jest.fn()}
        onMergeLayers={jest.fn()}
      />
    );
    return { onLayerReorder };
  }

  it('passes visual (reversed) layerOrder IDs to LayerSortableList', () => {
    setup();
    expect(capturedLayerOrder).toEqual(['top', 'middle', 'bottom']);
  });

  it('maps upward visual drags (2->0, 2->1) to canonical indices (0->2, 0->1)', () => {
    const { onLayerReorder } = setup();
    capturedOnReorder?.(2, 0);
    expect(onLayerReorder).toHaveBeenLastCalledWith(0, 2);

    capturedOnReorder?.(2, 1);
    expect(onLayerReorder).toHaveBeenLastCalledWith(0, 1);
  });

  it('maps downward visual drags (0->2, 0->1) to canonical indices (2->0, 2->1)', () => {
    const { onLayerReorder } = setup();
    capturedOnReorder?.(0, 2);
    expect(onLayerReorder).toHaveBeenLastCalledWith(2, 0);

    capturedOnReorder?.(0, 1);
    expect(onLayerReorder).toHaveBeenLastCalledWith(2, 1);
  });

  it('ignores out-of-bounds and no-op reorder requests', () => {
    const { onLayerReorder } = setup();
    capturedOnReorder?.(1, 1);
    capturedOnReorder?.(-1, 1);
    capturedOnReorder?.(0, 3);
    capturedOnReorder?.(3, 0);
    expect(onLayerReorder).not.toHaveBeenCalled();
  });

  it('skips missing/stale layer IDs cleanly and maps canonical indices accurately', () => {
    // Canonical order includes a stale ID 'ghost' at index 1
    // Visual order (filtered): ['top', 'bottom'] -> canonical indices 2 and 0
    const { onLayerReorder } = setup(['bottom', 'ghost', 'top'], layers);
    expect(capturedLayerOrder).toEqual(['top', 'bottom']);

    capturedOnReorder?.(0, 1);
    expect(onLayerReorder).toHaveBeenLastCalledWith(2, 0);

    capturedOnReorder?.(1, 0);
    expect(onLayerReorder).toHaveBeenLastCalledWith(0, 2);
  });
});
