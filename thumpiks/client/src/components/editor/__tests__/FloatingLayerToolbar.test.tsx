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
});
