import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { TooltipProvider } from '@radix-ui/react-tooltip';
import '@testing-library/jest-dom';

jest.mock('../../../config/environment', () => ({
  config: { apiBaseUrl: 'http://localhost:3001' },
  environment: { apiBaseUrl: 'http://localhost:3001' },
}));
jest.mock('../../../utils/api', () => ({ authPost: jest.fn(), authGet: jest.fn() }));
jest.mock('../../../services/video', () => ({
  VideoService: { getInstance: () => ({ initialize: jest.fn(), extractFrames: jest.fn() }) },
}));
jest.mock('../../../hooks/useVideoService', () => ({
  useVideoService: () => ({ isLoaded: false, isLoading: false, progress: 0, error: null, extractFrames: jest.fn(), cleanupFrames: jest.fn() }),
}));

let mockRailMode: 'adaptive' | 'classic' = 'adaptive';
const mockSetIsLayersStripOpen = jest.fn();
jest.mock('../hooks/useRailLayout', () => ({
  useRailLayout: () => ({
    railMode: mockRailMode,
    setRailMode: jest.fn(),
    chatMode: 'floating',
    setChatMode: jest.fn(),
    isLayersStripOpen: false,
    setIsLayersStripOpen: mockSetIsLayersStripOpen,
    toggleLayersStrip: jest.fn(),
  }),
}));

const mockTextLayer = {
  id: 'txt-1',
  name: 'Headline',
  type: 'text' as const,
  visible: true,
  locked: false,
  opacity: 100,
  blendMode: 'normal' as const,
  effects: [],
  transform: { x: 10, y: 10, width: 200, height: 80, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
  content: 'HI',
  fontFamily: 'Inter',
  fontSize: 48,
  fontWeight: 700,
  fontStyle: 'normal' as const,
  textAlign: 'left' as const,
  verticalAlign: 'top' as const,
  fill: '#ffffff',
  stroke: '#000000',
  strokeWidth: 0,
  letterSpacing: 0,
  lineHeight: 1.2,
  textDecoration: 'none' as const,
  textTransform: 'none' as const,
};

const mockDispatch = jest.fn();
const mockClearCanvas = jest.fn();
jest.mock('../hooks/useEditorState', () => ({
  useEditorState: () => ({
    state: {
      isModified: false,
      layers: [mockTextLayer],
      layerOrder: ['txt-1'],
      selection: { layerIds: ['txt-1'] },
      activeTool: 'select',
      toolSettings: {
        brush: { size: 10, color: '#fff', opacity: 100, hardness: 100 },
        eraser: { size: 10, opacity: 100, hardness: 100 },
        clone: { size: 10, opacity: 100, hardness: 100, aligned: true },
        gradient: { type: 'linear', colorStart: '#000', colorEnd: '#fff', opacity: 100 },
        shape: { fill: '#000', stroke: '#fff', strokeWidth: 2, cornerRadius: 0 },
        text: { fontFamily: 'Inter', fontSize: 48, fontWeight: 700, fontStyle: 'normal', color: '#fff', align: 'left' },
        eyedropper: { sampleSize: 1 },
        crop: { aspectRatio: null },
      },
      canvas: { width: 1280, height: 720, zoom: 1, panX: 0, panY: 0, backgroundColor: '#1a1a2e' },
      adjustments: { brightness: 100, contrast: 100, saturation: 100, hue: 0, blur: 0 },
      history: { past: [], future: [] },
    },
    dispatch: mockDispatch,
    addImageLayer: jest.fn(),
    addTextLayer: jest.fn(),
    addStyledTextLayer: jest.fn(),
    addShapeLayer: jest.fn(),
    addDrawingLayer: jest.fn(),
    startBatch: jest.fn(),
    endBatch: jest.fn(),
    selectLayer: jest.fn(),
    clearSelection: jest.fn(),
    selectedLayers: [mockTextLayer],
    orderedLayers: [mockTextLayer],
    canUndo: false,
    canRedo: false,
    updateAdjustments: jest.fn(),
    hydrateDocument: jest.fn(),
    markSaved: jest.fn(),
    setSmartSelection: jest.fn(),
    clearSmartSelection: jest.fn(),
    smartSelection: null,
    clearCanvas: mockClearCanvas,
  }),
}));

jest.mock('../canvas/CanvasEngine', () => ({ __esModule: true, default: () => <div data-testid="canvas-mock" /> }));
jest.mock('../FloatingLayerToolbar', () => ({ __esModule: true, default: () => null }));
jest.mock('../components/AttentionHeatmap', () => ({ __esModule: true, default: () => null }));
jest.mock('../components/PlatformPreviewOverlay', () => ({ __esModule: true, default: () => null }));
jest.mock('../components/SmartGuides', () => ({ __esModule: true, default: () => null }));
jest.mock('../components/SmartSelectTool', () => ({ __esModule: true, default: () => null }));
jest.mock('../components/AICommandBar', () => ({ __esModule: true, default: () => null }));
jest.mock('../components/YouTubeFeedMockModal', () => ({ __esModule: true, default: () => null }));
jest.mock('../components/ContextualToolbar', () => ({
  __esModule: true,
  default: ({ onAction }: { onAction: (action: string) => void }) => (
    <button type="button" onClick={() => onAction('ai-rewrite')}>
      Trigger Contextual AI
    </button>
  ),
}));
jest.mock('../panels/AdaptiveToolRail', () => ({
  __esModule: true,
  default: ({ activeUtilityTab, onCollapseRail }: any) => (
    <div data-testid="adaptive-rail" data-utility-tab={activeUtilityTab ?? 'none'}>
      <button type="button" onClick={onCollapseRail}>
        Collapse Adaptive Rail
      </button>
    </div>
  ),
}));
jest.mock('../panels/ToolsPanel', () => ({ __esModule: true, default: () => null }));
jest.mock('../panels/LayersPanel', () => ({ __esModule: true, default: () => null }));
jest.mock('../panels/PropertiesPanel', () => ({ __esModule: true, default: () => null }));
jest.mock('../panels/VideoFrameExtractor', () => ({ __esModule: true, default: () => null }));
jest.mock('../panels/AIToolsPanel', () => ({ __esModule: true, default: () => null }));
jest.mock('../panels/AdjustmentsPanel', () => ({ __esModule: true, default: () => null }));
jest.mock('../../ui/Tooltip', () => ({ __esModule: true, default: ({ children }: any) => <>{children}</> }));
jest.mock('../../../hooks/useBackendAI', () => ({ useBackendAI: () => ({ callBackendAI: jest.fn(), isLoading: false }) }));
jest.mock('../../../hooks/useSubscription', () => ({
  useSubscription: () => ({ shouldWatermark: false, watermarkFreeRemaining: 0, refreshSubscription: jest.fn() }),
}));
jest.mock('../../../features/editor-mode', () => ({
  EditorModeToggle: () => null,
  useEditorMode: () => ({ isSimpleMode: false }),
}));
jest.mock('../../../features/ai-chat', () => ({
  ChatPanel: () => null,
  FloatingChatOverlay: () => null,
  useChatConversation: () => ({ messages: [], sendMessage: jest.fn(), updateActionResult: jest.fn() }),
  useChatActions: () => ({ executeActions: jest.fn() }),
}));
jest.mock('../hooks/useCommandExecutor', () => ({
  useCommandExecutor: () => ({ parseCommand: jest.fn(), executeAll: jest.fn(), executeAction: jest.fn(), buildContext: jest.fn() }),
}));
jest.mock('../../../features/composition-templates', () => ({
  useLayouts: () => ({
    selectedTemplate: null,
    compositionState: null,
    filteredTemplates: [],
    categoryFilter: 'all',
    searchQuery: '',
    setCategoryFilter: jest.fn(),
    setSearchQuery: jest.fn(),
    selectTemplate: jest.fn(),
    clearTemplate: jest.fn(),
    fillSlot: jest.fn(),
    clearSlot: jest.fn(),
    fillTextSlot: jest.fn(),
    clearTextSlot: jest.fn(),
    isComplete: () => false,
    getMissingSlots: () => [],
  }),
  TemplatePicker: () => null,
  SlotEditor: () => null,
  compositionToLayers: jest.fn(),
}));
jest.mock('../../../features/drag-drop', () => ({
  TemplateDragDropProvider: ({ children }: any) => <>{children}</>,
  CanvasDropZone: ({ children }: any) => <>{children}</>,
  TrashDropZone: () => null,
  TemplateResetDropZone: ({ children }: any) => <>{children}</>,
  useTemplateDragDropContext: () => ({ draggingTemplate: null, isOverCanvas: false }),
}));

import ThumbnailStudio from '../ThumbnailStudio';

describe('ThumbnailStudio rail routing & a11y', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRailMode = 'adaptive';
  });

  it('routes contextual AI actions through openPanelTab (uncollapses adaptive rail and opens ai utility tab)', async () => {
    render(
      <TooltipProvider>
        <ThumbnailStudio onSave={jest.fn()} onClose={jest.fn()} />
      </TooltipProvider>
    );

    // Collapse adaptive rail
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Adaptive Rail' }));
    const expandBtn = screen.getByRole('button', { name: /Expand/i });
    expect(expandBtn).toHaveAttribute('type', 'button');

    // Contextual action must uncollapse rail AND switch adaptiveUtilityTab to 'ai'
    fireEvent.click(screen.getByRole('button', { name: 'Trigger Contextual AI' }));
    await waitFor(() => {
      expect(screen.getByTestId('adaptive-rail')).toHaveAttribute('data-utility-tab', 'ai');
    });
  });

  it('labels export format select and quality slider', () => {
    render(
      <TooltipProvider>
        <ThumbnailStudio onSave={jest.fn()} onClose={jest.fn()} />
      </TooltipProvider>
    );

    const formatSelect = screen.getByLabelText('Export format');
    fireEvent.change(formatSelect, { target: { value: 'jpg' } });
    expect(screen.getByLabelText('Export quality')).toHaveAttribute('type', 'range');
  });

  it('labels Classic rail collapse button with type="button"', () => {
    mockRailMode = 'classic';
    render(
      <TooltipProvider>
        <ThumbnailStudio onSave={jest.fn()} onClose={jest.fn()} />
      </TooltipProvider>
    );

    const collapseBtn = screen.getByRole('button', { name: 'Collapse panel' });
    expect(collapseBtn).toHaveAttribute('type', 'button');
  });

  it('manages focus and Escape on Clear Canvas confirmation dialog', () => {
    render(
      <TooltipProvider>
        <ThumbnailStudio onSave={jest.fn()} onClose={jest.fn()} />
      </TooltipProvider>
    );

    const trigger = screen.getByRole('button', { name: 'New Canvas (Ctrl+Shift+N)' });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = screen.getByRole('dialog', { name: 'Clear Canvas' });
    expect(dialog).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Clear Canvas' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});
