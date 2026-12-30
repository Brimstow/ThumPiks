import React, { useState, useMemo, useEffect } from 'react';
import LayersPanel from './LayersPanel';
import PropertiesPanel, {
  type CustomTextTextureItem,
  type SavedTypographyStyleItem,
} from './PropertiesPanel';
import type { CustomFontItem } from '../canvas/customFontCache';
import AIToolsPanel from './AIToolsPanel';
import AdjustmentsPanel from './AdjustmentsPanel';
import VideoFrameExtractor from './VideoFrameExtractor';
import { TemplatePicker, SlotEditor } from '../../../features/composition-templates';
import { TemplateResetDropZone } from '../../../features/drag-drop';
import Icons from '../EditorIcons';
import type {
  AdjustmentState,
  CalloutStyle,
  Layer,
  LayerType,
  ShapeLayer,
  TextLayer,
} from '../types/editor.types';
import type { ExtractedFrame } from '../../../services/video';
import type { useLayouts } from '../../../features/composition-templates';
import type { AdaptivePanelId } from '../types/adaptivePanel.types';

export type { AdaptivePanelId };

export type AdaptiveUtilityTab = 'video' | 'ai' | 'layouts' | 'adjust';

interface AdaptiveToolRailProps {
  layers: Layer[];
  layerOrder: string[];
  selection: { layerIds: string[] };
  selectedLayers: Layer[];
  adjustments: AdjustmentState;
  layouts: ReturnType<typeof useLayouts>;
  isLayersStripOpen: boolean;
  onToggleLayersStrip: () => void;
  onCollapseRail: () => void;
  suggestedPanels: AdaptivePanelId[];
  onDismissSuggestedPanels: () => void;
  activeUtilityTab: AdaptiveUtilityTab | null;
  onSelectUtilityTab: (tab: AdaptiveUtilityTab | null) => void;
  // Layer handlers
  onLayerSelect: (layerId: string) => void;
  onLayerVisibilityToggle: (layerId: string) => void;
  onLayerLockToggle: (layerId: string) => void;
  onLayerReorder: (fromIndex: number, toIndex: number) => void;
  onLayerDelete: (layerId: string) => void;
  onLayerDuplicate: (layerId: string) => void;
  onLayerUpdate: (layerId: string, updates: Partial<Layer>) => void;
  onAddLayer: (type: LayerType) => void;
  onGroupLayers: () => void;
  onMergeLayers: () => void;
  // AI handlers
  onAddImageLayer: (src: string, name?: string, selectAfterAdd?: boolean, options?: any) => string;
  onAddTextLayer: (text: string, x?: number, y?: number, options?: any) => string;
  onAddStyledTextLayer?: (...args: any[]) => any;
  onStartBatch: (label: string) => void;
  onEndBatch: () => void;
  onActivateSmartSelect: () => void;
  // Video / Layouts / Adjustments / Properties handlers
  onFrameSelect: (frame: ExtractedFrame) => void;
  onApplyLayoutToEditor: () => void;
  onUpdateAdjustments: (updates: Partial<AdjustmentState>) => void;
  onAddScrim: (targetTextLayer?: TextLayer) => void;
  onAddFrameBorder?: () => void;
  onAddHeaderBar?: () => void;
  onAddSocialCard?: () => void;
  onToggleTheme?: (textLayer: TextLayer) => void;
  onToggleBehindSubject?: (textLayer: TextLayer) => void;
  isMattingSubject?: boolean;
  onAddCallout: (style: CalloutStyle) => void;
  onAddBuiltinLogo: (logoId: string) => void;
  onUploadLogoFile: (file: File) => void;
  savedStylesEnabled?: boolean;
  savedTypographyStyles?: SavedTypographyStyleItem[];
  savedStylesLimit?: number;
  savedStylesTier?: string;
  onSaveTypographyStyle?: (name: string, textLayer: TextLayer) => Promise<{ ok: boolean; code?: string; requiredTier?: string; error?: string }>;
  onDeleteTypographyStyle?: (id: string) => Promise<{ ok: boolean; error?: string } | void>;
  onRefreshTypographyStyles?: () => Promise<{ enabled: boolean; limit: number; count: number; tier: string } | null>;
  textureFillsEnabled?: boolean;
  textureMode?: 'preview' | 'builtin' | 'custom';
  customTextures?: CustomTextTextureItem[];
  customTextureLimit?: number;
  onUploadTextTexture?: (name: string, file: File) => Promise<{ ok: boolean; error?: string; requiredTier?: string }>;
  onDeleteTextTexture?: (id: string) => Promise<{ ok: boolean; error?: string }>;
  customFontsEnabled?: boolean;
  customFonts?: CustomFontItem[];
  customFontLimit?: number;
  canUploadCustomFontTier?: boolean;
  onUploadCustomFont?: (name: string, file: File) => Promise<{ ok: boolean; error?: string; requiredTier?: string }>;
  onDeleteCustomFont?: (id: string) => Promise<{ ok: boolean; error?: string }>;
}

const SUGGESTION_LABELS: Record<AdaptivePanelId, string> = {
  text: 'Text',
  'image-ai': 'Image AI',
  'layer-props': 'Layer Props',
  layers: 'Layers',
};

function getContextLabel(selectedLayers: Layer[]): string {
  if (selectedLayers.length === 0) return 'Canvas / Start';
  if (selectedLayers.length > 1) return `Multi-Select (${selectedLayers.length})`;
  const primary = selectedLayers[0];
  if (primary.type === 'text') return 'Headline / Text';
  if (primary.type === 'image') return 'Image / Subject';
  if (primary.type === 'shape') {
    if ((primary as ShapeLayer).scrimConfig) return 'Contrast Scrim';
    return 'Shape / Callout';
  }
  if (primary.type === 'drawing') return 'Drawing Layer';
  return 'Layer Properties';
}

export const AdaptiveToolRail: React.FC<AdaptiveToolRailProps> = ({
  layers,
  layerOrder,
  selection,
  selectedLayers,
  adjustments,
  layouts,
  isLayersStripOpen,
  onToggleLayersStrip,
  onCollapseRail,
  suggestedPanels,
  onDismissSuggestedPanels,
  activeUtilityTab,
  onSelectUtilityTab,
  onLayerSelect,
  onLayerVisibilityToggle,
  onLayerLockToggle,
  onLayerReorder,
  onLayerDelete,
  onLayerDuplicate,
  onLayerUpdate,
  onAddLayer,
  onGroupLayers,
  onMergeLayers,
  onAddImageLayer,
  onAddTextLayer,
  onAddStyledTextLayer,
  onStartBatch,
  onEndBatch,
  onActivateSmartSelect,
  onFrameSelect,
  onApplyLayoutToEditor,
  onUpdateAdjustments,
  onAddScrim,
  onAddFrameBorder,
  onAddHeaderBar,
  onAddSocialCard,
  onToggleTheme,
  onToggleBehindSubject,
  isMattingSubject,
  onAddCallout,
  onAddBuiltinLogo,
  onUploadLogoFile,
  savedStylesEnabled,
  savedTypographyStyles,
  savedStylesLimit,
  savedStylesTier,
  onSaveTypographyStyle,
  onDeleteTypographyStyle,
  onRefreshTypographyStyles,
  textureFillsEnabled,
  textureMode,
  customTextures,
  customTextureLimit,
  onUploadTextTexture,
  onDeleteTextTexture,
  customFontsEnabled,
  customFonts,
  customFontLimit,
  canUploadCustomFontTier,
  onUploadCustomFont,
  onDeleteCustomFont,
}) => {
  const [imageSubView, setImageSubView] = useState<'props' | 'ai'>('props');
  const contextLabel = useMemo(() => getContextLabel(selectedLayers), [selectedLayers]);
  const singleSelectedImageId =
    selectedLayers.length === 1 && selectedLayers[0].type === 'image'
      ? selectedLayers[0].id
      : null;
  const isSingleImageSelected = singleSelectedImageId !== null;

  // Reset image sub-view whenever selected image identity changes
  useEffect(() => {
    setImageSubView('props');
  }, [singleSelectedImageId]);

  const handleSuggestionClick = (panelId: AdaptivePanelId) => {
    if (panelId === 'layers') {
      if (!isLayersStripOpen) onToggleLayersStrip();
      return;
    }
    if (panelId === 'image-ai') {
      onSelectUtilityTab('ai');
      return;
    }
    // 'text' | 'layer-props' -> return to context PropertiesPanel
    setImageSubView('props');
    onSelectUtilityTab(null);
  };

  const showAiPanel =
    activeUtilityTab === 'ai' ||
    (!activeUtilityTab && isSingleImageSelected && imageSubView === 'ai');

  const renderUtilityContent = () => {
    if (activeUtilityTab === 'video') {
      return (
        <VideoFrameExtractor
          onFrameSelect={onFrameSelect}
          onAddToCanvas={onAddImageLayer}
        />
      );
    }
    if (activeUtilityTab === 'layouts') {
      return (
        <TemplateResetDropZone>
          <div className="layouts-tab-content">
            <div className="composition-section">
              {layouts.selectedTemplate && layouts.compositionState ? (
                <div className="composition-active">
                  <SlotEditor
                    template={layouts.selectedTemplate}
                    compositionState={layouts.compositionState}
                    onFillSlot={layouts.fillSlot}
                    onClearSlot={layouts.clearSlot}
                    onFillTextSlot={layouts.fillTextSlot}
                    onClearTextSlot={layouts.clearTextSlot}
                  />
                  <div className="composition-actions">
                    <button
                      type="button"
                      className="editor-btn editor-btn--secondary"
                      onClick={() => layouts.clearTemplate()}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="editor-btn editor-btn--primary"
                      onClick={onApplyLayoutToEditor}
                      disabled={!layouts.isComplete()}
                      title={
                        layouts.getMissingSlots().length > 0
                          ? `Missing: ${layouts.getMissingSlots().join(', ')}`
                          : 'Add layout layers to editor'
                      }
                    >
                      Add to Canvas
                    </button>
                  </div>
                </div>
              ) : (
                <TemplatePicker
                  templates={layouts.filteredTemplates}
                  selectedTemplateId={null}
                  categoryFilter={layouts.categoryFilter}
                  searchQuery={layouts.searchQuery}
                  onCategoryChange={layouts.setCategoryFilter}
                  onSearchChange={layouts.setSearchQuery}
                  onSelectTemplate={layouts.selectTemplate}
                  onClearTemplate={layouts.clearTemplate}
                />
              )}
            </div>
          </div>
        </TemplateResetDropZone>
      );
    }
    if (activeUtilityTab === 'adjust') {
      return (
        <div className="properties-panel">
          <AdjustmentsPanel
            adjustments={adjustments}
            onChange={onUpdateAdjustments}
          />
        </div>
      );
    }
    return null;
  };

  return (
    <div className="adaptive-rail" data-testid="adaptive-tool-rail">
      {/* Header bar: active selection context + collapse */}
      <div className="adaptive-rail__header">
        <span className="adaptive-rail__context-pill">{contextLabel}</span>
        <button
          type="button"
          className="adaptive-rail__collapse-btn"
          onClick={onCollapseRail}
          title="Collapse panel"
          aria-label="Collapse panel"
        >
          <Icons.ChevronRight />
        </button>
      </div>

      {/* Pinned collapsible Layers mini-strip (Shift+L) */}
      <section className="adaptive-layers-strip" aria-label="Layers strip">
        <button
          type="button"
          className="adaptive-layers-strip__toggle"
          onClick={onToggleLayersStrip}
          aria-expanded={isLayersStripOpen}
        >
          <Icons.Layers />
          <span>Layers</span>
          <span className="adaptive-layers-strip__count">{layers.length}</span>
          <span className="adaptive-layers-strip__hint">Shift+L</span>
          <span
            className={`adaptive-layers-strip__chevron ${isLayersStripOpen ? 'adaptive-layers-strip__chevron--open' : ''}`}
          >
            <Icons.ChevronRight />
          </span>
        </button>
        {isLayersStripOpen && (
          <div className="adaptive-layers-strip__body">
            <LayersPanel
              layers={layers}
              layerOrder={layerOrder}
              selection={selection}
              onLayerSelect={onLayerSelect}
              onLayerVisibilityToggle={onLayerVisibilityToggle}
              onLayerLockToggle={onLayerLockToggle}
              onLayerReorder={onLayerReorder}
              onLayerDelete={onLayerDelete}
              onLayerDuplicate={onLayerDuplicate}
              onLayerUpdate={onLayerUpdate}
              onAddLayer={onAddLayer}
              onGroupLayers={onGroupLayers}
              onMergeLayers={onMergeLayers}
            />
          </div>
        )}
      </section>

      {/* AI-intent suggested micro-panel chips */}
      {suggestedPanels.length > 0 && (
        <div className="adaptive-ai-suggestions" role="region" aria-label="AI suggested panels">
          <span className="adaptive-ai-suggestions__label">AI suggested:</span>
          <div className="adaptive-ai-suggestions__chips">
            {suggestedPanels.map(panelId => (
              <button
                key={panelId}
                type="button"
                className="adaptive-ai-suggestions__chip"
                onClick={() => handleSuggestionClick(panelId)}
              >
                {SUGGESTION_LABELS[panelId]}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="adaptive-ai-suggestions__dismiss"
            onClick={onDismissSuggestedPanels}
            aria-label="Dismiss AI suggestions"
            title="Dismiss suggestions"
          >
            <Icons.X />
          </button>
        </div>
      )}

      {/* Active micro-panel content */}
      <div className="panel-content adaptive-rail__body">
        {activeUtilityTab ? (
          <>
            <button
              type="button"
              className="adaptive-rail__back-btn"
              onClick={() => onSelectUtilityTab(null)}
            >
              ← Back to {contextLabel}
            </button>
            {renderUtilityContent()}
          </>
        ) : (
          <>
            {isSingleImageSelected && (
              <div className="adaptive-rail__subtoggle" role="tablist" aria-label="Image context tools">
                <button
                  type="button"
                  role="tab"
                  aria-selected={imageSubView === 'props'}
                  className={`adaptive-rail__subtab ${imageSubView === 'props' ? 'adaptive-rail__subtab--active' : ''}`}
                  onClick={() => setImageSubView('props')}
                >
                  Transform &amp; Insert
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={imageSubView === 'ai'}
                  className={`adaptive-rail__subtab ${imageSubView === 'ai' ? 'adaptive-rail__subtab--active' : ''}`}
                  onClick={() => setImageSubView('ai')}
                >
                  Quick AI
                </button>
              </div>
            )}

            {!(isSingleImageSelected && imageSubView === 'ai') && (
              <div className="properties-panel">
                <PropertiesPanel
                  selectedLayers={selectedLayers}
                  onUpdateLayer={onLayerUpdate}
                  onAddScrim={onAddScrim}
                  onAddFrameBorder={onAddFrameBorder}
                  onAddHeaderBar={onAddHeaderBar}
                  onAddSocialCard={onAddSocialCard}
                  onToggleTheme={onToggleTheme}
                  onToggleBehindSubject={onToggleBehindSubject}
                  isMattingSubject={isMattingSubject}
                  onAddCallout={onAddCallout}
                  onAddBuiltinLogo={onAddBuiltinLogo}
                  onUploadLogoFile={onUploadLogoFile}
                  savedStylesEnabled={savedStylesEnabled}
                  savedTypographyStyles={savedTypographyStyles}
                  savedStylesLimit={savedStylesLimit}
                  savedStylesTier={savedStylesTier}
                  onSaveTypographyStyle={onSaveTypographyStyle}
                  onDeleteTypographyStyle={onDeleteTypographyStyle}
                  onRefreshTypographyStyles={onRefreshTypographyStyles}
                  textureFillsEnabled={textureFillsEnabled}
                  textureMode={textureMode}
                  customTextures={customTextures}
                  customTextureLimit={customTextureLimit}
                  onUploadTextTexture={onUploadTextTexture}
                  onDeleteTextTexture={onDeleteTextTexture}
                  customFontsEnabled={customFontsEnabled}
                  customFonts={customFonts}
                  customFontLimit={customFontLimit}
                  canUploadCustomFontTier={canUploadCustomFontTier}
                  onUploadCustomFont={onUploadCustomFont}
                  onDeleteCustomFont={onDeleteCustomFont}
                />
                {selectedLayers.length === 0 && (
                  <div className="adaptive-rail__start-grid">
                    <span className="adaptive-rail__start-label">Start with</span>
                    <div className="adaptive-rail__start-buttons">
                      <button type="button" className="properties-chip" onClick={() => onSelectUtilityTab('ai')}>
                        AI Generate
                      </button>
                      <button type="button" className="properties-chip" onClick={() => onSelectUtilityTab('layouts')}>
                        Templates
                      </button>
                      <button type="button" className="properties-chip" onClick={() => onSelectUtilityTab('video')}>
                        Video Frame
                      </button>
                      <button type="button" className="properties-chip" onClick={() => onSelectUtilityTab('adjust')}>
                        Adjustments
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {/* Single persistent AIToolsPanel mount so decompose/grab results & in-flight jobs survive selection/tab switches */}
        <div
          className="ai-tab-content"
          style={{ display: showAiPanel ? 'flex' : 'none' }}
          aria-hidden={!showAiPanel}
        >
          <AIToolsPanel
            selectedLayers={selectedLayers}
            onAddImageLayer={onAddImageLayer}
            onAddTextLayer={onAddTextLayer}
            onAddStyledTextLayer={onAddStyledTextLayer}
            onUpdateLayer={onLayerUpdate}
            onStartBatch={onStartBatch}
            onEndBatch={onEndBatch}
            onActivateSmartSelect={onActivateSmartSelect}
          />
        </div>
      </div>

      {/* Utility Escape Hatch Bar */}
      <nav className="adaptive-utility-bar" aria-label="Utility panels">
        <button
          type="button"
          className={`adaptive-utility-btn ${activeUtilityTab === 'video' ? 'adaptive-utility-btn--active' : ''}`}
          aria-pressed={activeUtilityTab === 'video'}
          onClick={() => onSelectUtilityTab(activeUtilityTab === 'video' ? null : 'video')}
        >
          <Icons.Video />
          Video
        </button>
        <button
          type="button"
          className={`adaptive-utility-btn ${activeUtilityTab === 'ai' ? 'adaptive-utility-btn--active' : ''}`}
          aria-pressed={activeUtilityTab === 'ai'}
          onClick={() => onSelectUtilityTab(activeUtilityTab === 'ai' ? null : 'ai')}
        >
          <Icons.Sparkles />
          AI
        </button>
        <button
          type="button"
          className={`adaptive-utility-btn ${activeUtilityTab === 'layouts' ? 'adaptive-utility-btn--active' : ''}`}
          aria-pressed={activeUtilityTab === 'layouts'}
          onClick={() => onSelectUtilityTab(activeUtilityTab === 'layouts' ? null : 'layouts')}
        >
          <Icons.Layout />
          Layouts
        </button>
        <button
          type="button"
          className={`adaptive-utility-btn ${activeUtilityTab === 'adjust' ? 'adaptive-utility-btn--active' : ''}`}
          aria-pressed={activeUtilityTab === 'adjust'}
          onClick={() => onSelectUtilityTab(activeUtilityTab === 'adjust' ? null : 'adjust')}
        >
          <Icons.Sliders />
          Adjust
        </button>
      </nav>
    </div>
  );
};

export default AdaptiveToolRail;
