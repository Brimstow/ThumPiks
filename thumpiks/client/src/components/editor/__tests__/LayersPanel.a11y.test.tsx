import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import LayersPanel from '../panels/LayersPanel';
import { TemplateDragDropProvider } from '../../../features/drag-drop';
import { useEditorStore } from '../../../stores/editorStore';
import type { Layer } from '../types/editor.types';

const mockLayers: Layer[] = [
  {
    id: 'layer-1',
    name: 'Headline',
    type: 'text',
    visible: true,
    locked: false,
    opacity: 100,
    blendMode: 'normal',
    effects: [],
    transform: { x: 0, y: 0, width: 200, height: 80, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
    content: 'WOW',
    fontFamily: 'Inter',
    fontSize: 48,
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
  } as Layer,
  {
    id: 'layer-2',
    name: 'Hero Photo',
    type: 'image',
    visible: false,
    locked: true,
    opacity: 80,
    blendMode: 'multiply',
    effects: [],
    transform: { x: 0, y: 0, width: 1280, height: 720, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
    src: 'https://example.com/hero.png',
    originalWidth: 1280,
    originalHeight: 720,
    filters: { brightness: 100, contrast: 100, saturation: 100, hue: 0, blur: 0, sharpen: 0, noise: 0, sepia: 0, grayscale: 0, invert: 0 },
  } as Layer,
];

function renderLayersPanel(overrides: Partial<React.ComponentProps<typeof LayersPanel>> = {}) {
  const props: React.ComponentProps<typeof LayersPanel> = {
    layers: mockLayers,
    layerOrder: ['layer-2', 'layer-1'],
    selection: { layerIds: ['layer-1'] },
    onLayerSelect: jest.fn(),
    onLayerVisibilityToggle: jest.fn(),
    onLayerLockToggle: jest.fn(),
    onLayerReorder: jest.fn(),
    onLayerDelete: jest.fn(),
    onLayerDuplicate: jest.fn(),
    onLayerUpdate: jest.fn(),
    onAddLayer: jest.fn(),
    onGroupLayers: jest.fn(),
    onMergeLayers: jest.fn(),
    ...overrides,
  };

  render(
    <TemplateDragDropProvider>
      <LayersPanel {...props} />
    </TemplateDragDropProvider>
  );

  return props;
}

describe('LayersPanel WCAG 2.1 AA accessibility', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useEditorStore.setState({ editorMode: 'pro' });
  });

  it('uses a single role="list" whose direct children are role="listitem" with no live region inside', () => {
    renderLayersPanel();

    const lists = screen.getAllByRole('list', { name: 'Layer list' });
    expect(lists).toHaveLength(1);
    const list = lists[0];

    expect(list.querySelector('[aria-live]')).toBeNull();
    const listItems = within(list).getAllByRole('listitem');
    expect(listItems).toHaveLength(2);
    listItems.forEach((item) => {
      expect(item.parentElement).toBe(list);
    });
  });

  it('does not nest interactive controls inside another interactive element and provides DragHandle per row', () => {
    renderLayersPanel();

    const dragHandle = screen.getByRole('button', { name: 'Reorder layer Headline' });
    expect(dragHandle).toBeInTheDocument();

    const selectHeadline = screen.getByRole('button', { name: /Headline\s*text/i });
    expect(selectHeadline).toHaveClass('layer-item__select');
    expect(selectHeadline).toHaveAttribute('aria-pressed', 'true');
    expect(selectHeadline.querySelector('button, [role="button"]')).toBeNull();

    // Every row has accessible visibility/lock buttons as siblings
    const visBtn = screen.getByRole('button', { name: 'Hide layer Headline' });
    expect(visBtn).toHaveAttribute('aria-pressed', 'false');
    const hiddenVisBtn = screen.getByRole('button', { name: 'Show layer Hero Photo' });
    expect(hiddenVisBtn).toHaveAttribute('aria-pressed', 'true');

    const lockBtn = screen.getByRole('button', { name: 'Lock layer Headline' });
    expect(lockBtn).toHaveAttribute('aria-pressed', 'false');
    const lockedBtn = screen.getByRole('button', { name: 'Unlock layer Hero Photo' });
    expect(lockedBtn).toHaveAttribute('aria-pressed', 'true');

    // No row wrapper should carry interactive role="button" or aria-selected
    document.querySelectorAll('.layer-item').forEach((row) => {
      expect(row).not.toHaveAttribute('role');
      expect(row).not.toHaveAttribute('aria-selected');
    });
  });

  it('hides collapsed blend/opacity controls and provides accessible labels when expanded', () => {
    renderLayersPanel();

    expect(screen.queryByLabelText(/Blend mode/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Opacity/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Advanced/i }));
    expect(screen.getByLabelText(/Blend mode/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Opacity/i)).toBeInTheDocument();
  });

  it('stops click propagation from DragHandle and triggers layer selection only from select button', () => {
    const props = renderLayersPanel();

    fireEvent.click(screen.getByRole('button', { name: 'Reorder layer Headline' }));
    expect(props.onLayerSelect).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Headline\s*text/i }));
    expect(props.onLayerSelect).toHaveBeenCalledWith('layer-1', false);
  });

  it('hands focus to canvas workspace on pointer click (detail > 0) and retains focus on keyboard activation (detail === 0)', () => {
    const workspace = document.createElement('div');
    workspace.className = 'canvas-container';
    workspace.setAttribute('role', 'application');
    workspace.setAttribute('tabindex', '-1');
    document.body.appendChild(workspace);

    try {
      const props = renderLayersPanel();
      const selectBtn = screen.getByRole('button', { name: /Headline\s*text/i });

      // Keyboard activation (detail: 0) keeps focus on the layer select button
      selectBtn.focus();
      fireEvent.click(selectBtn, { detail: 0 });
      expect(props.onLayerSelect).toHaveBeenCalledWith('layer-1', false);
      expect(selectBtn).toHaveFocus();

      // Pointer click (detail: 1) hands focus to the canvas workspace
      fireEvent.click(selectBtn, { detail: 1 });
      expect(workspace).toHaveFocus();
    } finally {
      workspace.remove();
    }
  });
});
