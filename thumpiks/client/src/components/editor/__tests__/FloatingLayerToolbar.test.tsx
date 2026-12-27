import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import FloatingLayerToolbar from '../FloatingLayerToolbar';
import type { ImageLayer } from '../types/editor.types';

const mockGetFlatConfig = jest.fn();
const mockGetDefault = jest.fn();

jest.mock('../../../features/ai-tools', () => ({
  useModelTiers: () => ({
    getFlatConfig: mockGetFlatConfig,
    getDefault: mockGetDefault,
  }),
}));

jest.mock('../../../hooks/useBackendAI', () => ({
  useBackendAI: () => ({
    callBackendAI: jest.fn(),
    isLoading: false,
    progress: 0,
  }),
}));

jest.mock('../../ui/Tooltip', () => ({
  __esModule: true,
  default: ({ content, children }: { content: string; children: React.ReactNode }) => (
    <div data-tooltip={content}>{children}</div>
  ),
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
    x: 100,
    y: 120,
    width: 400,
    height: 225,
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

describe('FloatingLayerToolbar server-driven credits', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.localStorage.clear();
  });

  it('displays credit costs from useModelTiers', () => {
    mockGetFlatConfig.mockImplementation((id: string) => {
      if (id === 'remove-bg') return { credits: 4 };
      if (id === 'enhance') return { credits: 4 };
      return null;
    });
    mockGetDefault.mockImplementation((id: string) => {
      if (id === 'upscale') return { credits: 8 };
      return null;
    });

    const ref = {
      current: {
        getBoundingClientRect: () => ({ width: 1280, height: 720 }),
      } as HTMLDivElement,
    };

    const { container } = render(
      <FloatingLayerToolbar
        selectedLayers={[imageLayer]}
        onUpdateLayer={jest.fn()}
        canvasContainerRef={ref}
      />
    );

    const tooltips = Array.from(container.querySelectorAll('[data-tooltip]')).map(el =>
      el.getAttribute('data-tooltip')
    );
    expect(tooltips).toContain('Remove BG (4 credits)');
    expect(tooltips).toContain('Enhance (4 credits)');
    expect(tooltips).toContain('Upscale (8 credits)');
    expect(screen.getByText('Remove BG')).toBeInTheDocument();
  });

  it('omits numeric credits while model config is unavailable', () => {
    mockGetFlatConfig.mockReturnValue(null);
    mockGetDefault.mockReturnValue(null);

    const ref = {
      current: {
        getBoundingClientRect: () => ({ width: 1280, height: 720 }),
      } as HTMLDivElement,
    };

    const { container } = render(
      <FloatingLayerToolbar
        selectedLayers={[imageLayer]}
        onUpdateLayer={jest.fn()}
        canvasContainerRef={ref}
      />
    );

    const tooltips = Array.from(container.querySelectorAll('[data-tooltip]')).map(el =>
      el.getAttribute('data-tooltip')
    );
    expect(tooltips).toEqual(['Remove BG', 'Enhance', 'Upscale']);
  });

  it('supports dragging with localStorage persistence and reset snap-back', () => {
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
      mockGetDefault.mockReturnValue(null);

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
        <FloatingLayerToolbar
          selectedLayers={[imageLayer]}
          onUpdateLayer={jest.fn()}
          canvasContainerRef={ref}
        />
      );

      const handle = screen.getByRole('button', { name: /Drag floating toolbar/i });
      fireEvent(handle, new MockPointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 1, clientX: 800, clientY: 12 }));
      fireEvent(handle, new MockPointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 1, clientX: 400, clientY: 120 }));
      fireEvent(handle, new MockPointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 1, clientX: 400, clientY: 120 }));

      expect(window.localStorage.getItem('thumpiks_floating_layer_toolbar_pos')).not.toBeNull();
      const resetBtn = screen.getByRole('button', { name: 'Reset floating toolbar position' });
      fireEvent.click(resetBtn);
      expect(window.localStorage.getItem('thumpiks_floating_layer_toolbar_pos')).toBeNull();
    } finally {
      (global as any).PointerEvent = originalPE;
    }
  });

  it('avoids canvas and Ask AI pill when top-right corner overlaps canvas', () => {
    mockGetFlatConfig.mockReturnValue(null);
    mockGetDefault.mockReturnValue(null);

    const canvasEl = document.createElement('div');
    canvasEl.className = 'canvas-wrapper';
    // Canvas occupies top-center and top-right, leaving open dark space on the bottom-left
    canvasEl.getBoundingClientRect = () => ({
      left: 260,
      top: 10,
      right: 1120,
      bottom: 620,
      width: 860,
      height: 610,
      x: 260,
      y: 10,
      toJSON: () => ({}),
    });

    const askAiEl = document.createElement('button');
    askAiEl.className = 'ai-command-trigger';
    askAiEl.getBoundingClientRect = () => ({
      left: 490,
      top: 12,
      right: 630,
      bottom: 44,
      width: 140,
      height: 32,
      x: 490,
      y: 12,
      toJSON: () => ({}),
    });

    const containerEl = document.createElement('div');
    containerEl.appendChild(canvasEl);
    containerEl.appendChild(askAiEl);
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
      <FloatingLayerToolbar
        selectedLayers={[imageLayer]}
        onUpdateLayer={jest.fn()}
        canvasContainerRef={ref}
        canvasZoom={0.8}
      />
    );

    const toolbar = container.querySelector('.floating-toolbar') as HTMLElement;
    Object.defineProperty(toolbar, 'offsetWidth', { value: 220, configurable: true });
    Object.defineProperty(toolbar, 'offsetHeight', { value: 44, configurable: true });
    render(
      <FloatingLayerToolbar
        selectedLayers={[imageLayer]}
        onUpdateLayer={jest.fn()}
        canvasContainerRef={ref}
        canvasZoom={0.81}
      />,
      { container }
    );

    const match = toolbar.style.transform.match(/translate3d\(([\d.-]+)px,\s*([\d.-]+)px/);
    expect(match).not.toBeNull();
    const x = Number(match![1]);
    // Placed in the free top-left dark margin (0..260), NOT overlapping canvas (260..1120) or Ask AI
    expect(x + 220).toBeLessThanOrEqual(260);
  });

  it('cancels an active drag when selection switches away from an image layer and allows re-dragging', () => {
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
      mockGetDefault.mockReturnValue(null);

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

      const textLayer = {
        ...imageLayer,
        id: 'txt-1',
        name: 'Text',
        type: 'text' as const,
        content: 'Hello',
        fontFamily: 'Inter',
        fontSize: 48,
        fontWeight: 600,
        fontStyle: 'normal' as const,
        textAlign: 'left' as const,
        lineHeight: 1.2,
        letterSpacing: 0,
        color: '#ffffff',
        autoWidth: true,
      };

      const { rerender, container } = render(
        <FloatingLayerToolbar
          selectedLayers={[imageLayer]}
          onUpdateLayer={jest.fn()}
          canvasContainerRef={ref}
        />
      );

      const handle = screen.getByRole('button', { name: /Drag floating toolbar/i });
      fireEvent(handle, new MockPointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 1, clientX: 800, clientY: 12 }));
      fireEvent(handle, new MockPointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 1, clientX: 700, clientY: 100 }));

      // Switch selection to text layer mid-drag -> enabled flips false, drag must cancel
      rerender(
        <FloatingLayerToolbar
          selectedLayers={[textLayer]}
          onUpdateLayer={jest.fn()}
          canvasContainerRef={ref}
        />
      );
      expect(container.querySelector('.floating-toolbar')).toBeNull();

      // Re-select image layer -> toolbar must NOT be stuck dragging and must drag cleanly
      rerender(
        <FloatingLayerToolbar
          selectedLayers={[imageLayer]}
          onUpdateLayer={jest.fn()}
          canvasContainerRef={ref}
        />
      );
      const toolbar = container.querySelector('.floating-toolbar') as HTMLElement;
      expect(toolbar.className).not.toContain('floating-toolbar--dragging');

      const newHandle = screen.getByRole('button', { name: /Drag floating toolbar/i });
      fireEvent(newHandle, new MockPointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, button: 0, pointerId: 2, clientX: 800, clientY: 12 }));
      fireEvent(newHandle, new MockPointerEvent('pointermove', { bubbles: true, cancelable: true, pointerId: 2, clientX: 500, clientY: 200 }));
      fireEvent(newHandle, new MockPointerEvent('pointerup', { bubbles: true, cancelable: true, pointerId: 2, clientX: 500, clientY: 200 }));

      const saved = JSON.parse(window.localStorage.getItem('thumpiks_floating_layer_toolbar_pos') || 'null');
      expect(saved).not.toBeNull();
      expect(saved.y).toBe(200);
    } finally {
      (global as any).PointerEvent = originalPE;
    }
  });
});
