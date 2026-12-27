import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import ContextualToolbar from '../ContextualToolbar';
import type { ImageLayer } from '../../types/editor.types';

const mockGetFlatConfig = jest.fn();

jest.mock('../../../../features/ai-tools', () => ({
  useModelTiers: () => ({
    getFlatConfig: mockGetFlatConfig,
  }),
}));

const imageLayer: ImageLayer = {
  id: 'img-1',
  name: 'Background',
  type: 'image',
  visible: true,
  locked: false,
  opacity: 100,
  blendMode: 'normal',
  transform: {
    x: 0,
    y: 0,
    width: 1280,
    height: 720,
    rotation: 0,
    scaleX: 1,
    scaleY: 1,
    skewX: 0,
    skewY: 0,
  },
  effects: [],
  src: 'https://example.com/img.png',
  originalWidth: 1280,
  originalHeight: 720,
  filters: {
    brightness: 100,
    contrast: 100,
    saturation: 100,
    hue: 0,
    blur: 0,
    sharpen: 0,
    noise: 0,
    sepia: 0,
    grayscale: 0,
    invert: 0,
  },
};

describe('ContextualToolbar', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.localStorage.clear();
  });

  it('transitions cleanly between empty and selected states (Rules of Hooks)', () => {
    mockGetFlatConfig.mockReturnValue(null);

    const { rerender } = render(
      <ContextualToolbar
        selectedLayers={[]}
        layerBounds={null}
        canvasZoom={1}
        canvasPan={{ x: 0, y: 0 }}
        onAction={jest.fn()}
        loadingActions={new Set()}
      />
    );

    expect(screen.queryByText('Decompose')).not.toBeInTheDocument();

    rerender(
      <ContextualToolbar
        selectedLayers={[imageLayer]}
        layerBounds={{ x: 0, y: 0, width: 640, height: 360 }}
        canvasZoom={1}
        canvasPan={{ x: 0, y: 0 }}
        onAction={jest.fn()}
        loadingActions={new Set()}
      />
    );

    expect(screen.getByText('Decompose')).toBeInTheDocument();
  });

  it('derives smart decompose, magic grab, and grab text tooltip ranges from server config', () => {
    const prices: Record<string, number> = {
      decompose: 14,
      'decompose-multi': 16,
      'decompose-full': 18,
      'magic-grab-cutout': 3,
      'magic-grab': 12,
      'grab-text-ocr': 2,
      'grab-text': 10,
    };
    mockGetFlatConfig.mockImplementation((id: string) =>
      id in prices ? { credits: prices[id] } : null
    );

    render(
      <ContextualToolbar
        selectedLayers={[imageLayer]}
        layerBounds={{ x: 0, y: 0, width: 640, height: 360 }}
        canvasZoom={1}
        canvasPan={{ x: 0, y: 0 }}
        onAction={jest.fn()}
        loadingActions={new Set()}
      />
    );

    expect(screen.getByRole('button', { name: 'Decompose' })).toHaveAttribute(
      'title',
      'Smart Decompose into cutouts + clean plate (14-18 credits)'
    );
    expect(screen.getByRole('button', { name: 'Magic Grab' })).toHaveAttribute(
      'title',
      'Grab an object or sub-element onto its own layer (3-12 credits)'
    );
    expect(screen.getByRole('button', { name: 'Grab Text' })).toHaveAttribute(
      'title',
      'Convert baked text into editable TextLayers (2-10 credits)'
    );
  });

  it('omits credit ranges when server config is unavailable', () => {
    mockGetFlatConfig.mockReturnValue(null);

    render(
      <ContextualToolbar
        selectedLayers={[imageLayer]}
        layerBounds={{ x: 0, y: 0, width: 640, height: 360 }}
        canvasZoom={1}
        canvasPan={{ x: 0, y: 0 }}
        onAction={jest.fn()}
        loadingActions={new Set()}
      />
    );

    expect(screen.getByRole('button', { name: 'Decompose' })).toHaveAttribute(
      'title',
      'Smart Decompose into cutouts + clean plate'
    );
    expect(screen.getByRole('button', { name: 'Magic Grab' })).toHaveAttribute(
      'title',
      'Grab an object or sub-element onto its own layer'
    );
    expect(screen.getByRole('button', { name: 'Grab Text' })).toHaveAttribute(
      'title',
      'Convert baked text into editable TextLayers'
    );
  });

  it('positions below canvas, supports pointer drag + localStorage persistence, Escape cancel, and reset', () => {
    const originalPE = (global as any).PointerEvent;
    class MockPointerEvent extends MouseEvent {
      pointerId: number;
      isPrimary: boolean;
      constructor(type: string, props: PointerEventInit = {}) {
        super(type, props);
        this.pointerId = props.pointerId ?? 1;
        this.isPrimary = props.isPrimary ?? true;
      }
    }
    (global as any).PointerEvent = MockPointerEvent;

    try {
      mockGetFlatConfig.mockReturnValue(null);
      const canvasEl = document.createElement('div');
      canvasEl.className = 'canvas-wrapper';
      canvasEl.getBoundingClientRect = () => ({
        left: 160,
        top: 60,
        right: 960,
        bottom: 510,
        width: 800,
        height: 450,
        x: 160,
        y: 60,
        toJSON: () => ({}),
      });

      const containerEl = document.createElement('div');
      containerEl.appendChild(canvasEl);
      Object.defineProperty(containerEl, 'clientWidth', { value: 1120, configurable: true });
      Object.defineProperty(containerEl, 'clientHeight', { value: 860, configurable: true });
      containerEl.getBoundingClientRect = () => ({
        left: 0,
        top: 0,
        right: 1120,
        bottom: 860,
        width: 1120,
        height: 860,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      const ref = { current: containerEl };

      const { container } = render(
        <ContextualToolbar
          selectedLayers={[imageLayer]}
          layerBounds={{ x: 0, y: 0, width: 1280, height: 720 }}
          canvasZoom={0.625}
          canvasPan={{ x: 0, y: 0 }}
          onAction={jest.fn()}
          loadingActions={new Set()}
          containerRef={ref}
        />
      );

      const toolbar = container.querySelector('.contextual-toolbar') as HTMLElement;
      const handle = screen.getByRole('button', { name: /Drag contextual toolbar/i });

      // Default y is placed cleanly below canvas (510 + 12 = 522)
      expect(toolbar.style.transform).toContain('522px');

      // Drag to a new position
      fireEvent(handle, new MockPointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 1, clientX: 500, clientY: 522 }));
      fireEvent(handle, new MockPointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 1, clientX: 300, clientY: 622 }));
      fireEvent(handle, new MockPointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 1, clientX: 300, clientY: 622 }));

      const saved = JSON.parse(window.localStorage.getItem('thumpiks_contextual_toolbar_pos') || 'null');
      expect(saved).not.toBeNull();
      expect(saved.y).toBe(622);
      expect(screen.getByRole('button', { name: 'Reset contextual toolbar position' })).toBeInTheDocument();

      // Start a drag and press Escape -> restores pre-drag position
      fireEvent(handle, new MockPointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 2, clientX: 300, clientY: 622 }));
      fireEvent(handle, new MockPointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 2, clientX: 100, clientY: 100 }));
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(toolbar.style.transform).toContain('622px');

      // Double-click handle clears persisted position and snaps back below canvas
      fireEvent.doubleClick(handle);
      expect(window.localStorage.getItem('thumpiks_contextual_toolbar_pos')).toBeNull();
      expect(toolbar.style.transform).toContain('522px');
    } finally {
      (global as any).PointerEvent = originalPE;
    }
  });

  it('does not pin or persist on plain click / sub-4px jitter and blocks Escape from bubbling', () => {
    const originalPE = (global as any).PointerEvent;
    class MockPointerEvent extends MouseEvent {
      pointerId: number;
      isPrimary: boolean;
      constructor(type: string, props: PointerEventInit = {}) {
        super(type, props);
        this.pointerId = props.pointerId ?? 1;
        this.isPrimary = props.isPrimary ?? true;
      }
    }
    (global as any).PointerEvent = MockPointerEvent;

    const bubbleEscapeSpy = jest.fn();
    window.addEventListener('keydown', bubbleEscapeSpy);

    try {
      mockGetFlatConfig.mockReturnValue(null);
      const containerEl = document.createElement('div');
      Object.defineProperty(containerEl, 'clientWidth', { value: 1120, configurable: true });
      Object.defineProperty(containerEl, 'clientHeight', { value: 860, configurable: true });
      containerEl.getBoundingClientRect = () => ({
        left: 0,
        top: 0,
        right: 1120,
        bottom: 860,
        width: 1120,
        height: 860,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      const ref = { current: containerEl };

      render(
        <ContextualToolbar
          selectedLayers={[imageLayer]}
          layerBounds={{ x: 0, y: 0, width: 1280, height: 720 }}
          canvasZoom={0.5}
          canvasPan={{ x: 0, y: 0 }}
          onAction={jest.fn()}
          loadingActions={new Set()}
          containerRef={ref}
        />
      );

      const handle = screen.getByRole('button', { name: /Drag contextual toolbar/i });

      // Sub-4px jitter click should NOT pin or persist
      const downEvt = new MockPointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        isPrimary: true,
        button: 0,
        pointerId: 1,
        clientX: 500,
        clientY: 500,
      });
      fireEvent(handle, downEvt);
      expect(downEvt.defaultPrevented).toBe(false);
      fireEvent(handle, new MockPointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 1, clientX: 502, clientY: 501 }));
      fireEvent(handle, new MockPointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 1, clientX: 502, clientY: 501 }));

      expect(window.localStorage.getItem('thumpiks_contextual_toolbar_pos')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Reset contextual toolbar position' })).not.toBeInTheDocument();

      // Active drag (>4px) + Escape must NOT reach bubble-phase window keydown listeners
      fireEvent(handle, new MockPointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 2, clientX: 500, clientY: 500 }));
      fireEvent(handle, new MockPointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 2, clientX: 520, clientY: 520 }));
      fireEvent.keyDown(document.body, { key: 'Escape', bubbles: true, cancelable: true });
      expect(bubbleEscapeSpy).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', bubbleEscapeSpy);
      (global as any).PointerEvent = originalPE;
    }
  });

  it('places contextual toolbar in an open side margin when zoomed canvas hits the bottom edge', () => {
    mockGetFlatConfig.mockReturnValue(null);
    const canvasEl = document.createElement('div');
    canvasEl.className = 'canvas-wrapper';
    // Canvas spans top-to-bottom of viewport (y: 0..860) leaving wide side margins (x: 0..320, 800..1120)
    canvasEl.getBoundingClientRect = () => ({
      left: 320,
      top: 0,
      right: 800,
      bottom: 860,
      width: 480,
      height: 860,
      x: 320,
      y: 0,
      toJSON: () => ({}),
    });

    const containerEl = document.createElement('div');
    containerEl.appendChild(canvasEl);
    Object.defineProperty(containerEl, 'clientWidth', { value: 1120, configurable: true });
    Object.defineProperty(containerEl, 'clientHeight', { value: 860, configurable: true });
    containerEl.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      right: 1120,
      bottom: 860,
      width: 1120,
      height: 860,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const ref = { current: containerEl };

    const { container } = render(
      <ContextualToolbar
        selectedLayers={[imageLayer]}
        layerBounds={{ x: 0, y: 0, width: 1280, height: 720 }}
        canvasZoom={1.2}
        canvasPan={{ x: 0, y: 0 }}
        onAction={jest.fn()}
        loadingActions={new Set()}
        containerRef={ref}
      />
    );

    const toolbar = container.querySelector('.contextual-toolbar') as HTMLElement;
    // Give realistic toolbar dimensions and trigger resize/layout fallback via a fresh render
    Object.defineProperty(toolbar, 'offsetWidth', { value: 260, configurable: true });
    Object.defineProperty(toolbar, 'offsetHeight', { value: 44, configurable: true });
    // Force recompute by re-rendering with changed zoom
    render(
      <ContextualToolbar
        selectedLayers={[imageLayer]}
        layerBounds={{ x: 0, y: 0, width: 1280, height: 720 }}
        canvasZoom={1.21}
        canvasPan={{ x: 0, y: 0 }}
        onAction={jest.fn()}
        loadingActions={new Set()}
        containerRef={ref}
      />,
      { container }
    );
    const match = toolbar.style.transform.match(/translate3d\(([\d.-]+)px,\s*([\d.-]+)px/);
    expect(match).not.toBeNull();
    const x = Number(match![1]);
    // Placed cleanly in right dark margin (800..1120), NOT over canvas (320..800)
    expect(x).toBeGreaterThanOrEqual(800);
  });
});
