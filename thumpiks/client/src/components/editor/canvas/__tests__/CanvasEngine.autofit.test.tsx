import React from 'react';
import { render, fireEvent, act } from '@testing-library/react';
import '@testing-library/jest-dom';
import CanvasEngine from '../CanvasEngine';
import type { EditorState } from '../../types/editor.types';

const createState = (width = 1280, height = 720, zoom = 0.5): EditorState => ({
  layers: [],
  layerOrder: [],
  selection: { layerIds: [] },
  activeTool: 'select',
  toolSettings: {
    brush: { size: 10, opacity: 100, hardness: 100, color: '#ffffff' },
    eraser: { size: 10, hardness: 100 },
    text: {
      fontFamily: 'Inter',
      fontSize: 48,
      fontWeight: 'bold',
      fontStyle: 'normal',
      color: '#ffffff',
      align: 'center',
    },
    shape: {
      fill: '#3b82f6',
      stroke: '#ffffff',
      strokeWidth: 2,
      cornerRadius: 0,
    },
    gradient: {
      type: 'linear',
      colors: ['#000000', '#ffffff'],
      angle: 90,
    },
    fill: { color: '#ffffff' },
  },
  canvas: {
    width,
    height,
    zoom,
    panX: 0,
    panY: 0,
    backgroundColor: '#1a1a2e',
    showGrid: false,
    showGuides: true,
    snapToGrid: false,
    gridSize: 20,
  },
  history: [],
  historyIndex: 0,
  isModified: false,
  adjustments: {
    brightness: 100,
    contrast: 100,
    saturation: 100,
    hue: 0,
    blur: 0,
    vignette: 0,
    temperature: 0,
    exposure: 0,
    highlights: 0,
    shadows: 0,
    clarity: 0,
    sharpness: 0,
    noise: 0,
    preset: 'none',
  },
  smartSelection: {
    mode: 'auto',
    points: [],
    masks: [],
    selectedMaskIds: [],
    isProcessing: false,
  },
});

describe('CanvasEngine auto-fit zoom', () => {
  const originalRO = (global as any).ResizeObserver;
  let roCallback: (() => void) | null = null;
  let viewportW = 1000;
  let viewportH = 700;

  beforeEach(() => {
    viewportW = 1000;
    viewportH = 700;
    roCallback = null;

    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get() {
        return this.classList?.contains('canvas-viewport') ? viewportW : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get() {
        return this.classList?.contains('canvas-viewport') ? viewportH : 0;
      },
    });

    (global as any).ResizeObserver = class MockResizeObserver {
      constructor(cb: () => void) {
        roCallback = cb;
      }
      observe() {}
      disconnect() {}
      unobserve() {}
    };
  });

  afterEach(() => {
    (global as any).ResizeObserver = originalRO;
  });

  it('auto-fits canvas dimensions on mount and clamps zoom at 1.0', () => {
    const onZoomChange = jest.fn();
    const onPanChange = jest.fn();

    render(
      <CanvasEngine
        state={createState(1280, 720, 0.5)}
        documentKey="thumb-1"
        onZoomChange={onZoomChange}
        onPanChange={onPanChange}
        onLayerSelect={jest.fn()}
      />
    );

    // (1000 - 48) / 1280 = 0.74375, (700 - 48) / 720 = 0.9055 -> min = 0.7438
    expect(onZoomChange).toHaveBeenCalledWith(0.7438);
  });

  it('preserves manual zoom on ResizeObserver updates until Fit is clicked', () => {
    const onZoomChange = jest.fn();
    const onPanChange = jest.fn();

    const { getByRole } = render(
      <CanvasEngine
        state={createState(1280, 720, 0.7438)}
        documentKey="thumb-1"
        onZoomChange={onZoomChange}
        onPanChange={onPanChange}
        onLayerSelect={jest.fn()}
      />
    );

    onZoomChange.mockClear();

    // User clicks Zoom In -> latches hasUserZoomedRef
    fireEvent.click(getByRole('button', { name: 'Zoom in' }));
    expect(onZoomChange).toHaveBeenCalledTimes(1);
    onZoomChange.mockClear();

    // Viewport resizes -> must NOT override user's manual zoom
    viewportW = 1200;
    act(() => {
      roCallback?.();
    });
    expect(onZoomChange).not.toHaveBeenCalled();

    // Clicking Fit resets the latch and re-fits to the new viewport
    fireEvent.click(getByRole('button', { name: 'Fit to view' }));
    expect(onZoomChange).toHaveBeenCalledWith(0.9);
  });

  it('re-fits when documentKey changes', () => {
    const onZoomChange = jest.fn();

    const { rerender } = render(
      <CanvasEngine
        state={createState(1280, 720, 0.7438)}
        documentKey="doc-a"
        onZoomChange={onZoomChange}
        onPanChange={jest.fn()}
        onLayerSelect={jest.fn()}
      />
    );

    onZoomChange.mockClear();
    rerender(
      <CanvasEngine
        state={createState(1080, 1920, 0.7438)}
        documentKey="doc-b"
        onZoomChange={onZoomChange}
        onPanChange={jest.fn()}
        onLayerSelect={jest.fn()}
      />
    );

    // (700 - 48) / 1920 = 0.33958 -> 0.3396
    expect(onZoomChange).toHaveBeenCalledWith(0.3396);
  });

  it('fits very large canvases below 10% zoom without cropping', () => {
    const onZoomChange = jest.fn();

    render(
      <CanvasEngine
        state={createState(20000, 12000, 0.5)}
        documentKey="huge-doc"
        onZoomChange={onZoomChange}
        onPanChange={jest.fn()}
        onLayerSelect={jest.fn()}
      />
    );

    // (1000 - 48) / 20000 = 0.0476
    expect(onZoomChange).toHaveBeenCalledWith(0.0476);
  });

  it('clamps padding safely on very narrow viewports without inverting scale', () => {
    viewportW = 40;
    viewportH = 40;
    const onZoomChange = jest.fn();

    render(
      <CanvasEngine
        state={createState(400, 400, 0.5)}
        documentKey="tiny-vp"
        onZoomChange={onZoomChange}
        onPanChange={jest.fn()}
        onLayerSelect={jest.fn()}
      />
    );

    // pad = min(48, floor(40 * 0.2)) = 8 -> (40 - 8) / 400 = 0.08
    expect(onZoomChange).toHaveBeenCalledWith(0.08);
  });
});
