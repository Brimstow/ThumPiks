import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { TooltipProvider } from '@radix-ui/react-tooltip';
import '@testing-library/jest-dom';

// Mock environment config to avoid import.meta.env issues
jest.mock('../../config/environment', () => ({
  environment: {
    apiBaseUrl: 'http://localhost:3001',
    appUrl: 'http://localhost:8556',
    isProduction: false,
    isNetlify: false,
    isVercel: false,
    isCloudflare: false,
    apiKeys: {
      replicateApiKey: null,
      openrouterApiKey: null,
      cometApiKey: null,
      zenmuxApiKey: null,
    },
  },
}));

// Mock api utils
jest.mock('../../utils/api', () => ({
  authPost: jest.fn(),
  authGet: jest.fn(),
}));

// Mock video service to avoid FFmpeg issues in tests
jest.mock('../../services/video', () => ({
  VideoService: {
    getInstance: () => ({
      initialize: jest.fn(),
      extractFrames: jest.fn(),
    }),
  },
}));

// Mock useVideoService hook
jest.mock('../../hooks/useVideoService', () => ({
  useVideoService: () => ({
    isLoaded: false,
    isLoading: false,
    progress: 0,
    error: null,
    extractFrames: jest.fn(),
    cleanupFrames: jest.fn(),
  }),
}));

// Import component after mocks are set up
import ThumbnailStudio from './ThumbnailStudio';
import type { ThumbnailStudioProps } from './types/editor.types';

// Mock CanvasEngine to avoid canvas rendering complexity
jest.mock('./canvas/CanvasEngine', () => {
  return function MockCanvasEngine({ adjustments }: any) {
    return (
      <div data-testid="canvas-engine" data-adjustments={JSON.stringify(adjustments)}>
        Canvas Engine Mock
      </div>
    );
  };
});

// Mock FloatingLayerToolbar
jest.mock('./FloatingLayerToolbar', () => {
  return function MockFloatingLayerToolbar() {
    return <div data-testid="floating-toolbar">Floating Toolbar</div>;
  };
});

// Mock additional editor sub-components that ThumbnailStudio imports
jest.mock('./components/AttentionHeatmap', () => ({ __esModule: true, default: () => null }));
jest.mock('./components/ContextualToolbar', () => ({ __esModule: true, default: () => null }));
jest.mock('./components/PlatformPreviewOverlay', () => ({ __esModule: true, default: () => null }));
jest.mock('./components/SmartGuides', () => ({ __esModule: true, default: () => null }));
jest.mock('./components/SmartSelectTool', () => ({ __esModule: true, default: () => null }));
jest.mock('./components/AICommandBar', () => ({ __esModule: true, default: () => null }));
jest.mock('./panels/PropertiesPanel', () => ({ __esModule: true, default: () => <div>Properties</div> }));
jest.mock('./panels/VideoFrameExtractor', () => ({ __esModule: true, default: () => <div>Video Frame Extractor</div> }));
jest.mock('./panels/AIToolsPanel', () => ({ __esModule: true, default: () => <div>AI Tools Panel</div> }));
jest.mock('./panels/AdjustmentsPanel', () => ({
  __esModule: true,
  default: function MockAdjustmentsPanel() {
    return (
      <div data-testid="adjustments-panel">
        <span>Brightness</span>
        <span>Contrast</span>
        <span>Saturation</span>
        <span>Filter</span>
      </div>
    );
  },
}));
jest.mock('./panels/LayersPanel', () => ({ __esModule: true, default: () => <div data-testid="layers-panel">Layers Panel</div> }));
jest.mock('./panels/ToolsPanel', () => ({ __esModule: true, default: () => <div data-testid="tools-panel">Tools Panel</div> }));
jest.mock('../ui/Tooltip', () => ({ __esModule: true, default: ({ children }: any) => <>{children}</> }));

// Mock hooks and stores that require external providers
const mockHydrateDocument = jest.fn();
let mockIsModified = false;
jest.mock('./hooks/useEditorState', () => ({
  useEditorState: () => ({
    state: {
      isModified: mockIsModified,
      layers: [],
      layerOrder: [],
      selectedLayerId: null,
      canvas: { width: 1280, height: 720, zoom: 1, panX: 0, panY: 0, backgroundColor: '#1a1a2e' },
      adjustments: { brightness: 0, contrast: 0, saturation: 0 },
      history: { past: [], future: [] },
    },
    dispatch: jest.fn(),
    addImageLayer: jest.fn(), addTextLayer: jest.fn(), addShapeLayer: jest.fn(), addDrawingLayer: jest.fn(),
    selectLayer: jest.fn(), clearSelection: jest.fn(), selectedLayers: [], orderedLayers: [],
    canUndo: false, canRedo: false,
    updateAdjustments: jest.fn(), hydrateDocument: mockHydrateDocument, markSaved: jest.fn(),
    setSmartSelection: jest.fn(), clearSmartSelection: jest.fn(), smartSelection: null,
    clearCanvas: jest.fn(),
  }),
}));
jest.mock('../../hooks/useBackendAI', () => ({ useBackendAI: () => ({ generateThumbnail: jest.fn(), isGenerating: false, error: null }) }));
jest.mock('../../hooks/useSubscription', () => ({ useSubscription: () => ({ planType: 'free', shouldWatermark: false, watermarkFreeRemaining: 0, refreshSubscription: jest.fn() }) }));
jest.mock('../../stores/aiToolsStore', () => ({ useAIToolsStore: () => ({ activeTool: null, setActiveTool: jest.fn() }) }));
jest.mock('../../features/editor-mode', () => ({ EditorModeToggle: () => null, useEditorMode: () => ({ isSimpleMode: false, mode: 'edit', setMode: jest.fn() }) }));
jest.mock('../../features/ai-chat', () => ({
  ChatPanel: () => null,
  FloatingChatOverlay: () => null,
  useChatConversation: () => ({ messages: [], sendMessage: jest.fn() }),
  useChatActions: () => ({ actions: [] }),
}));
jest.mock('./hooks/useCommandExecutor', () => ({ useCommandExecutor: () => ({ execute: jest.fn() }) }));

describe('ThumbnailStudio', () => {
  const defaultProps: ThumbnailStudioProps = {
    onSave: jest.fn(),
    onClose: jest.fn(),
  };

  const renderWithProviders = (ui: React.ReactElement) =>
    render(<TooltipProvider>{ui}</TooltipProvider>);

  beforeEach(() => {
    jest.clearAllMocks();
    mockIsModified = false;
  });

  describe('basic rendering', () => {
    it('renders without crashing', () => {
      renderWithProviders(<ThumbnailStudio {...defaultProps} />);
      expect(screen.getByText('Thumbnail Studio')).toBeInTheDocument();
    });

    it('renders toolbar with undo/redo buttons', () => {
      renderWithProviders(<ThumbnailStudio {...defaultProps} />);
      expect(screen.getByRole('button', { name: /undo/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /redo/i })).toBeInTheDocument();
    });

    it('renders save and export buttons', () => {
      renderWithProviders(<ThumbnailStudio {...defaultProps} />);
      expect(screen.getByRole('button', { name: /save/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /export/i })).toBeInTheDocument();
    });

    it('renders panel tabs', () => {
      renderWithProviders(<ThumbnailStudio {...defaultProps} />);
      // Accessible panel controls exist in Adaptive mode (default) and Classic mode
      const layersTab = screen.getByRole('button', { name: /layers/i });
      const videoTab = screen.getByRole('button', { name: 'Video' });
      const aiTab = screen.getByRole('button', { name: 'AI' });
      const adjustTab = screen.getByRole('button', { name: 'Adjust' });
      
      expect(layersTab).toBeInTheDocument();
      expect(videoTab).toBeInTheDocument();
      expect(aiTab).toBeInTheDocument();
      expect(adjustTab).toBeInTheDocument();
    });
  });

  describe('thumbnail loading', () => {
    it('atomically hydrates Background layer sized to match canvas dimensions', async () => {
      const originalImage = global.Image;
      const mockDecode = jest.fn().mockResolvedValue(undefined);
      (global as any).Image = class MockImage {
        crossOrigin = '';
        complete = false;
        naturalWidth = 1080;
        naturalHeight = 1920;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        decode = mockDecode;
        set src(_v: string) {
          this.complete = true;
        }
      };

      try {
        const thumbnailData = {
          id: 'thumb-123',
          imageUrl: 'https://example.com/thumbnail.png',
          title: 'Portrait Short',
          parameters: {},
        };

        renderWithProviders(
          <ThumbnailStudio
            {...defaultProps}
            thumbnailId="thumb-123"
            thumbnailData={thumbnailData}
          />
        );

        await waitFor(() => {
          expect(mockHydrateDocument).toHaveBeenCalledTimes(1);
        });

        const payload = mockHydrateDocument.mock.calls[0][0];
        expect(payload.canvas).toEqual({ width: 1080, height: 1920 });
        expect(payload.layers).toHaveLength(1);
        expect(payload.layers[0].name).toBe('Background');
        expect(payload.layers[0].transform.width).toBe(payload.canvas.width);
        expect(payload.layers[0].transform.height).toBe(payload.canvas.height);
        expect(payload.layerOrder).toEqual([payload.layers[0].id]);
      } finally {
        global.Image = originalImage;
      }
    });

    it('clamps huge probed image dimensions to cross-browser canvas limits', async () => {
      const originalImage = global.Image;
      const mockDecode = jest.fn().mockResolvedValue(undefined);
      (global as any).Image = class MockImage {
        crossOrigin = '';
        complete = false;
        naturalWidth = 12000;
        naturalHeight = 6000;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        decode = mockDecode;
        set src(_v: string) {
          this.complete = true;
        }
      };

      try {
        renderWithProviders(
          <ThumbnailStudio
            {...defaultProps}
            thumbnailId="thumb-huge"
            thumbnailData={{
              id: 'thumb-huge',
              imageUrl: 'https://example.com/huge.png',
              title: 'Huge Image',
              parameters: {},
            }}
          />
        );

        await waitFor(() => {
          expect(mockHydrateDocument).toHaveBeenCalledTimes(1);
        });

        const payload = mockHydrateDocument.mock.calls[0][0];
        expect(payload.canvas).toEqual({ width: 4096, height: 2048 });
        expect(payload.layers[0].transform.width).toBe(4096);
        expect(payload.layers[0].transform.height).toBe(2048);
      } finally {
        global.Image = originalImage;
      }
    });

    it('skips hydrateDocument if the document becomes modified while probing', async () => {
      const originalImage = global.Image;
      let resolveDecode: (() => void) | null = null;
      (global as any).Image = class MockImage {
        crossOrigin = '';
        complete = false;
        naturalWidth = 1280;
        naturalHeight = 720;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        decode = () => new Promise<void>(resolve => { resolveDecode = resolve; });
        set src(_v: string) {
          this.complete = false;
        }
      };

      try {
        const thumbnailData = {
          id: 'thumb-race',
          imageUrl: 'https://example.com/slow.png',
          title: 'Slow Image',
          parameters: {},
        };

        const { rerender } = renderWithProviders(
          <ThumbnailStudio
            {...defaultProps}
            thumbnailId="thumb-race"
            thumbnailData={thumbnailData}
          />
        );

        expect(screen.getByRole('status')).toHaveTextContent('Loading image...');

        mockIsModified = true;
        rerender(
          <TooltipProvider>
            <ThumbnailStudio
              {...defaultProps}
              thumbnailId="thumb-race"
              thumbnailData={thumbnailData}
            />
          </TooltipProvider>
        );

        resolveDecode?.();
        await waitFor(() => {
          expect(screen.queryByRole('status')).not.toBeInTheDocument();
        });

        expect(mockHydrateDocument).not.toHaveBeenCalled();
      } finally {
        global.Image = originalImage;
      }
    });
  });

  describe('adjustments panel', () => {
    it('switches to adjustments tab when ADJUST clicked', async () => {
      renderWithProviders(<ThumbnailStudio {...defaultProps} />);
      
      const adjustTab = screen.getByRole('button', { name: /adjust/i });
      fireEvent.click(adjustTab);

      // Should show adjustment controls
      await waitFor(() => {
        expect(screen.getByText(/brightness/i)).toBeInTheDocument();
      });
    });

    it('shows brightness slider in adjustments panel', async () => {
      renderWithProviders(<ThumbnailStudio {...defaultProps} />);
      
      const adjustTab = screen.getByRole('button', { name: /adjust/i });
      fireEvent.click(adjustTab);

      await waitFor(() => {
        expect(screen.getByText(/brightness/i)).toBeInTheDocument();
      });
    });

    it('shows contrast slider in adjustments panel', async () => {
      renderWithProviders(<ThumbnailStudio {...defaultProps} />);
      
      const adjustTab = screen.getByRole('button', { name: /adjust/i });
      fireEvent.click(adjustTab);

      await waitFor(() => {
        expect(screen.getByText(/contrast/i)).toBeInTheDocument();
      });
    });

    it('shows saturation slider in adjustments panel', async () => {
      renderWithProviders(<ThumbnailStudio {...defaultProps} />);
      
      const adjustTab = screen.getByRole('button', { name: /adjust/i });
      fireEvent.click(adjustTab);

      await waitFor(() => {
        expect(screen.getByText(/saturation/i)).toBeInTheDocument();
      });
    });

    it('shows filter presets in adjustments panel', async () => {
      renderWithProviders(<ThumbnailStudio {...defaultProps} />);
      
      const adjustTab = screen.getByRole('button', { name: /adjust/i });
      fireEvent.click(adjustTab);

      await waitFor(() => {
        // Look for filter section
        expect(screen.getByText(/filter/i)).toBeInTheDocument();
      });
    });
  });

  describe('undo/redo functionality', () => {
    it('undo button is disabled initially', () => {
      renderWithProviders(<ThumbnailStudio {...defaultProps} />);
      
      const undoButton = screen.getByRole('button', { name: /undo/i });
      expect(undoButton).toBeDisabled();
    });

    it('redo button is disabled initially', () => {
      renderWithProviders(<ThumbnailStudio {...defaultProps} />);
      
      const redoButton = screen.getByRole('button', { name: /redo/i });
      expect(redoButton).toBeDisabled();
    });
  });

  describe('close button', () => {
    it('calls onClose when close button clicked', () => {
      const onClose = jest.fn();
      renderWithProviders(<ThumbnailStudio {...defaultProps} onClose={onClose} />);
      
      const closeButton = screen.getByRole('button', { name: /close/i });
      fireEvent.click(closeButton);
      
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  describe('fullscreen toggle', () => {
    it('renders fullscreen toggle button', () => {
      renderWithProviders(<ThumbnailStudio {...defaultProps} />);
      
      expect(screen.getByRole('button', { name: /fullscreen/i })).toBeInTheDocument();
    });
  });

  describe('tools panel', () => {
    it('renders tool buttons', () => {
      renderWithProviders(<ThumbnailStudio {...defaultProps} />);
      
      // Check for common tool buttons
      expect(screen.getByRole('button', { name: /select/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /move/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /text/i })).toBeInTheDocument();
    });
  });

  describe('zoom controls', () => {
    it('renders zoom tool button', () => {
      renderWithProviders(<ThumbnailStudio {...defaultProps} />);
      
      // Zoom tool in the toolbar
      expect(screen.getByRole('button', { name: /zoom.*z/i })).toBeInTheDocument();
    });
  });
});
