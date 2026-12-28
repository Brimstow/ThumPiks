import React, { useRef } from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import '@testing-library/jest-dom';

const mockReportLayoutSwitched = jest.fn();
jest.mock('../../../utils/editorTelemetry', () => ({
  reportLayoutSwitched: (...args: unknown[]) => mockReportLayoutSwitched(...args),
}));

jest.mock('../panels/LayersPanel', () => ({
  __esModule: true,
  default: () => <div data-testid="mock-layers-panel">Layers Panel Body</div>,
}));
jest.mock('../panels/PropertiesPanel', () => ({
  __esModule: true,
  default: ({ selectedLayers }: any) => (
    <div data-testid="mock-properties-panel">
      Props ({selectedLayers.length})
    </div>
  ),
}));
jest.mock('../panels/AIToolsPanel', () => ({
  __esModule: true,
  default: () => {
    const [note, setNote] = React.useState('');
    return (
      <div data-testid="mock-ai-panel">
        AI Tools Body
        <input
          aria-label="AI Draft Prompt"
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </div>
    );
  },
}));
jest.mock('../panels/AdjustmentsPanel', () => ({
  __esModule: true,
  default: () => <div data-testid="mock-adjust-panel">Adjustments Body</div>,
}));
jest.mock('../panels/VideoFrameExtractor', () => ({
  __esModule: true,
  default: () => <div data-testid="mock-video-panel">Video Body</div>,
}));
jest.mock('../../../features/composition-templates', () => ({
  TemplatePicker: () => <div data-testid="mock-template-picker">Templates</div>,
  SlotEditor: () => <div data-testid="mock-slot-editor">Slot Editor</div>,
}));
jest.mock('../../../features/drag-drop', () => ({
  TemplateResetDropZone: ({ children }: any) => <>{children}</>,
}));

import AdaptiveToolRail, {
  type AdaptivePanelId,
  type AdaptiveUtilityTab,
} from '../panels/AdaptiveToolRail';
import RailModeToggle from '../components/RailModeToggle';
import {
  useRailLayout,
  RAIL_MODE_STORAGE_KEY,
  CHAT_MODE_STORAGE_KEY,
} from '../hooks/useRailLayout';
import type { Layer } from '../types/editor.types';

function makeTextLayer(): Layer {
  return {
    id: 'txt-1',
    name: 'Headline',
    type: 'text',
    visible: true,
    locked: false,
    opacity: 100,
    blendMode: 'normal',
    effects: [],
    transform: { x: 40, y: 80, width: 400, height: 120, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
    content: 'HELLO',
    fontFamily: 'Anton',
    fontSize: 80,
    fontWeight: 400,
    fontStyle: 'normal',
    textAlign: 'left',
    verticalAlign: 'middle',
    fill: '#FACC15',
    stroke: '#000000',
    strokeWidth: 8,
    letterSpacing: 0,
    lineHeight: 0.96,
    textDecoration: 'none',
    textTransform: 'uppercase',
  } as Layer;
}

function makeImageLayer(): Layer {
  return {
    id: 'img-1',
    name: 'Subject',
    type: 'image',
    visible: true,
    locked: false,
    opacity: 100,
    blendMode: 'normal',
    effects: [],
    transform: { x: 0, y: 0, width: 1280, height: 720, rotation: 0, scaleX: 1, scaleY: 1, skewX: 0, skewY: 0 },
    src: 'https://example.com/a.png',
    originalWidth: 1280,
    originalHeight: 720,
    filters: { brightness: 100, contrast: 100, saturation: 100, hue: 0, blur: 0, sharpen: 0 },
  } as Layer;
}

function HookHarness() {
  const layout = useRailLayout();
  return (
    <div>
      <RailModeToggle railMode={layout.railMode} onChange={layout.setRailMode} />
      <button type="button" onClick={() => layout.setChatMode(layout.chatMode === 'floating' ? 'docked' : 'floating')}>
        Toggle Chat ({layout.chatMode})
      </button>
      <span data-testid="rail-mode">{layout.railMode}</span>
      <span data-testid="chat-mode">{layout.chatMode}</span>
    </div>
  );
}

describe('AdaptiveToolRail & useRailLayout', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.localStorage.clear();
  });

  it('defaults to adaptive rail & floating chat, persists toggles, and emits layout_switched telemetry', () => {
    render(<HookHarness />);
    expect(screen.getByTestId('rail-mode')).toHaveTextContent('adaptive');
    expect(screen.getByTestId('chat-mode')).toHaveTextContent('floating');

    fireEvent.click(screen.getByRole('tab', { name: 'Classic rail' }));
    expect(screen.getByTestId('rail-mode')).toHaveTextContent('classic');
    expect(window.localStorage.getItem(RAIL_MODE_STORAGE_KEY)).toBe('classic');
    expect(mockReportLayoutSwitched).toHaveBeenCalledWith('rail', 'adaptive', 'classic', { railMode: 'classic' });

    fireEvent.click(screen.getByRole('button', { name: /Toggle Chat/i }));
    expect(screen.getByTestId('chat-mode')).toHaveTextContent('docked');
    expect(window.localStorage.getItem(CHAT_MODE_STORAGE_KEY)).toBe('docked');
    expect(mockReportLayoutSwitched).toHaveBeenCalledWith('chat', 'floating', 'docked', { chatMode: 'docked' });
  });

  it('shows context labels, collapsible Layers mini-strip, utility escape hatch, and AI suggestions', () => {
    const TestShell = ({
      selectedLayers,
      suggestedPanels = [],
    }: {
      selectedLayers: Layer[];
      suggestedPanels?: AdaptivePanelId[];
    }) => {
      const [stripOpen, setStripOpen] = React.useState(true);
      const [utilTab, setUtilTab] = React.useState<AdaptiveUtilityTab | null>(null);
      const [hints, setHints] = React.useState<AdaptivePanelId[]>(suggestedPanels);
      const dummyRef = useRef<HTMLDivElement>(null);
      return (
        <div ref={dummyRef}>
          <AdaptiveToolRail
            layers={selectedLayers}
            layerOrder={selectedLayers.map(l => l.id)}
            selection={{ layerIds: selectedLayers.map(l => l.id) }}
            selectedLayers={selectedLayers}
            adjustments={{ brightness: 0, contrast: 0, saturation: 0 } as any}
            layouts={{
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
            } as any}
            isLayersStripOpen={stripOpen}
            onToggleLayersStrip={() => setStripOpen(p => !p)}
            onCollapseRail={jest.fn()}
            suggestedPanels={hints}
            onDismissSuggestedPanels={() => setHints([])}
            activeUtilityTab={utilTab}
            onSelectUtilityTab={setUtilTab}
            onLayerSelect={jest.fn()}
            onLayerVisibilityToggle={jest.fn()}
            onLayerLockToggle={jest.fn()}
            onLayerReorder={jest.fn()}
            onLayerDelete={jest.fn()}
            onLayerDuplicate={jest.fn()}
            onLayerUpdate={jest.fn()}
            onAddLayer={jest.fn()}
            onGroupLayers={jest.fn()}
            onMergeLayers={jest.fn()}
            onAddImageLayer={() => 'img-new'}
            onAddTextLayer={() => 'txt-new'}
            onStartBatch={jest.fn()}
            onEndBatch={jest.fn()}
            onActivateSmartSelect={jest.fn()}
            onFrameSelect={jest.fn()}
            onApplyLayoutToEditor={jest.fn()}
            onUpdateAdjustments={jest.fn()}
            onAddScrim={jest.fn()}
            onAddCallout={jest.fn()}
            onAddBuiltinLogo={jest.fn()}
            onUploadLogoFile={jest.fn()}
          />
        </div>
      );
    };

    const { rerender } = render(
      <TestShell
        selectedLayers={[makeTextLayer()]}
        suggestedPanels={['image-ai', 'layer-props']}
      />
    );

    expect(screen.getByText('Headline / Text')).toBeInTheDocument();
    expect(screen.getByTestId('mock-layers-panel')).toBeInTheDocument();

    // Collapse pinned Layers strip
    fireEvent.click(screen.getByRole('button', { name: /layers/i }));
    expect(screen.queryByTestId('mock-layers-panel')).not.toBeInTheDocument();

    // Click AI suggested chip -> opens AI panel & keeps state across selection/tab switches
    fireEvent.click(screen.getByRole('button', { name: 'Image AI' }));
    expect(screen.getByTestId('mock-ai-panel')).toBeVisible();
    fireEvent.change(screen.getByLabelText('AI Draft Prompt'), {
      target: { value: 'keep my grab result' },
    });

    // Escape hatch back to context hides AI panel via display:none without unmounting
    fireEvent.click(screen.getByRole('button', { name: /Back to Headline \/ Text/i }));
    expect(screen.getByTestId('mock-properties-panel')).toBeInTheDocument();
    expect(screen.getByTestId('mock-ai-panel')).not.toBeVisible();

    // Utility escape hatch opens Video / Adjust / Layouts
    const utilityNav = screen.getByRole('navigation', { name: 'Utility panels' });
    fireEvent.click(within(utilityNav).getByRole('button', { name: 'Adjust' }));
    expect(screen.getByTestId('mock-adjust-panel')).toBeInTheDocument();

    // Rerender with image layer -> shows Image / Subject subtoggle & preserves AI state
    fireEvent.click(within(utilityNav).getByRole('button', { name: 'Adjust' }));
    rerender(<TestShell selectedLayers={[makeImageLayer()]} />);
    expect(screen.getByText('Image / Subject')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Quick AI' }));
    expect(screen.getByTestId('mock-ai-panel')).toBeVisible();
    expect(screen.getByLabelText('AI Draft Prompt')).toHaveValue('keep my grab result');
  });

  it('uses flex display when AI panel is visible and resets imageSubView when switching between distinct image layers', () => {
    const imgA = makeImageLayer();
    const imgB: Layer = { ...makeImageLayer(), id: 'img-2', name: 'Subject B' } as Layer;

    const TestShell = ({ selectedLayers }: { selectedLayers: Layer[] }) => {
      const [utilTab, setUtilTab] = React.useState<AdaptiveUtilityTab | null>(null);
      return (
        <AdaptiveToolRail
          layers={[imgA, imgB]}
          layerOrder={[imgA.id, imgB.id]}
          selection={{ layerIds: selectedLayers.map((l) => l.id) }}
          selectedLayers={selectedLayers}
          adjustments={{ brightness: 0, contrast: 0, saturation: 0 } as any}
          layouts={{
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
          } as any}
          isLayersStripOpen={false}
          onToggleLayersStrip={jest.fn()}
          onCollapseRail={jest.fn()}
          suggestedPanels={[]}
          onDismissSuggestedPanels={jest.fn()}
          activeUtilityTab={utilTab}
          onSelectUtilityTab={setUtilTab}
          onLayerSelect={jest.fn()}
          onLayerVisibilityToggle={jest.fn()}
          onLayerLockToggle={jest.fn()}
          onLayerReorder={jest.fn()}
          onLayerDelete={jest.fn()}
          onLayerDuplicate={jest.fn()}
          onLayerUpdate={jest.fn()}
          onAddLayer={jest.fn()}
          onGroupLayers={jest.fn()}
          onMergeLayers={jest.fn()}
          onAddImageLayer={() => 'img-new'}
          onAddTextLayer={() => 'txt-new'}
          onStartBatch={jest.fn()}
          onEndBatch={jest.fn()}
          onActivateSmartSelect={jest.fn()}
          onFrameSelect={jest.fn()}
          onApplyLayoutToEditor={jest.fn()}
          onUpdateAdjustments={jest.fn()}
          onAddScrim={jest.fn()}
          onAddCallout={jest.fn()}
          onAddBuiltinLogo={jest.fn()}
          onUploadLogoFile={jest.fn()}
        />
      );
    };

    const { rerender, container } = render(<TestShell selectedLayers={[imgA]} />);
    fireEvent.click(screen.getByRole('tab', { name: 'Quick AI' }));
    const aiWrapper = container.querySelector('.ai-tab-content') as HTMLElement;
    expect(aiWrapper.style.display).toBe('flex');
    expect(screen.getByRole('tab', { name: 'Quick AI' })).toHaveAttribute('aria-selected', 'true');

    // Switching to another distinct image layer resets imageSubView to 'props'
    rerender(<TestShell selectedLayers={[imgB]} />);
    expect(screen.getByRole('tab', { name: /Transform/i })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Quick AI' })).toHaveAttribute('aria-selected', 'false');
    expect(aiWrapper.style.display).toBe('none');
  });
});
