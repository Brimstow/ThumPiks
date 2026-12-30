import React from 'react';
import type {
  BuiltinTexturePresetId,
  CalloutStyle,
  ImageLayer,
  Layer,
  ShapeLayer,
  TextFillTexture,
  TextLayer,
  TextStyleRun,
  TextWarpType,
} from '../types/editor.types';
import { BUILTIN_TEXTURE_PRESETS } from '../canvas/textTextureCache';
import type { CustomFontItem } from '../canvas/customFontCache';
import {
  THUMBNAIL_FONTS,
  TEXT_COLOR_PRESETS,
  TEXT_STYLE_PRESETS,
} from '../../../constants/text-styles';
import { BUILTIN_LOGOS } from '../canvas/imageIngest';

export interface SavedTypographyStyleItem {
  id: string;
  name: string;
  typographyDna: {
    fontFamily: string;
    fontWeight?: number;
    fontStyle?: 'normal' | 'italic';
    fill: string;
    fillGradient?: { top: string; bottom: string } | null;
    stroke: string;
    strokeWidth: number;
    outerStroke?: boolean;
    textShadow?: string;
    liftShadow?: boolean;
    hardShadow?: { offsetX: number; offsetY: number; color: string } | null;
    extrude3d?: { depth: number; dx: number; dy: number; color?: string } | null;
    backgroundColor?: string;
    backgroundPadding?: number;
    letterSpacing?: number;
    lineHeight?: number;
    textTransform?: 'none' | 'uppercase' | 'lowercase' | 'capitalize';
    accentDecoration?: 'none' | 'brush-underline';
    accentDecorationColor?: string;
    backingCard?: {
      color: string;
      opacity: number;
      radius: number;
      borderColor?: string;
    } | null;
    curve?: number;
    warpType?: TextWarpType;
    warpIntensity?: number;
    fillTexture?: TextFillTexture | null;
    theme?: 'dark' | 'light';
  };
}

export interface CustomTextTextureItem {
  id: string;
  name: string;
  createdAt?: string;
}

interface PropertiesPanelProps {
  selectedLayers: Layer[];
  onUpdateLayer: (
    layerId: string,
    updates: Partial<ImageLayer> | Partial<TextLayer> | Partial<ShapeLayer> | Partial<Layer>
  ) => void;
  onAddScrim?: (targetTextLayer?: TextLayer) => void;
  onAddFrameBorder?: () => void;
  onAddHeaderBar?: () => void;
  onAddSocialCard?: () => void;
  onToggleTheme?: (textLayer: TextLayer) => void;
  onToggleBehindSubject?: (textLayer: TextLayer) => void;
  isMattingSubject?: boolean;
  onAddCallout?: (style: CalloutStyle) => void;
  onAddBuiltinLogo?: (logoId: string) => void;
  onUploadLogoFile?: (file: File) => void;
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

const WARP_OPTIONS: Array<{ id: TextWarpType; label: string }> = [
  { id: 'none', label: 'None' },
  { id: 'arch', label: 'Arch' },
  { id: 'wave', label: 'Wave' },
  { id: 'bulge', label: 'Bulge' },
  { id: 'perspective', label: 'Tilt' },
];

/** Splits text into clickable word spans for per-word highlight (StyledRun[]). */
function getWordRanges(text: string): Array<{ word: string; start: number; end: number }> {
  const results: Array<{ word: string; start: number; end: number }> = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    results.push({ word: m[0], start: m.index, end: m.index + m[0].length });
  }
  return results;
}

const PropertiesPanel: React.FC<PropertiesPanelProps> = ({
  selectedLayers,
  onUpdateLayer,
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
  savedTypographyStyles = [],
  savedStylesLimit = 0,
  savedStylesTier = 'free',
  onSaveTypographyStyle,
  onDeleteTypographyStyle,
  onRefreshTypographyStyles,
  textureFillsEnabled,
  textureMode = 'preview',
  customTextures = [],
  customTextureLimit = 0,
  onUploadTextTexture,
  onDeleteTextTexture,
  customFontsEnabled,
  customFonts = [],
  customFontLimit = 0,
  canUploadCustomFontTier = false,
  onUploadCustomFont,
  onDeleteCustomFont,
}) => {
  const [isSavingStyleOpen, setIsSavingStyleOpen] = React.useState(false);
  const [newStyleName, setNewStyleName] = React.useState('');
  const [styleError, setStyleError] = React.useState<string | null>(null);
  const [upsellTier, setUpsellTier] = React.useState<string | null>(null);
  const [isSubmittingStyle, setIsSubmittingStyle] = React.useState(false);
  const [textureError, setTextureError] = React.useState<string | null>(null);
  const [textureUpsell, setTextureUpsell] = React.useState<'pro' | 'ultra_pro' | null>(null);
  const [isUploadingTexture, setIsUploadingTexture] = React.useState(false);
  const textureFileInputRef = React.useRef<HTMLInputElement>(null);
  const [fontError, setFontError] = React.useState<string | null>(null);
  const [isUploadingFont, setIsUploadingFont] = React.useState(false);
  const fontFileInputRef = React.useRef<HTMLInputElement>(null);
  const toggleWordHighlight = (
    textLayer: TextLayer,
    start: number,
    end: number,
    mode: 'red' | 'yellow-pill' | 'lime' | 'clear'
  ) => {
    const existing = (textLayer.styleRuns || []).filter(
      (r) => r.end <= start || r.start >= end
    );
    if (mode === 'clear') {
      onUpdateLayer(textLayer.id, { styleRuns: existing } as Partial<TextLayer>);
      return;
    }
    const newRun: TextStyleRun =
      mode === 'red'
        ? { start, end, fill: '#FF2E2E', strokeColor: '#000000' }
        : mode === 'lime'
          ? { start, end, fill: '#B4FF00', strokeColor: '#000000' }
          : {
              start,
              end,
              fill: '#0A0A0A',
              highlightBg: '#FFD600',
              highlightPadX: 10,
              highlightPadY: 4,
              highlightRadius: 6,
            };
    onUpdateLayer(textLayer.id, {
      styleRuns: [...existing, newRun],
    } as Partial<TextLayer>);
  };

  return (
    <div>
      {/* Compact Quick Insert Strip — always accessible in Simple & Pro */}
      {(onAddCallout || onAddBuiltinLogo || onAddScrim) && (
        <div className="properties-section">
          <h4 className="properties-section__title">Quick Insert</h4>
          {onAddCallout && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
              <button type="button" className="properties-chip" onClick={() => onAddCallout('arrow-bold')}>
                Arrow
              </button>
              <button type="button" className="properties-chip" onClick={() => onAddCallout('arrow-curved')}>
                Curved Arrow
              </button>
              <button type="button" className="properties-chip" onClick={() => onAddCallout('arrow-hand-drawn')}>
                Marker Arrow
              </button>
              <button type="button" className="properties-chip" onClick={() => onAddCallout('circle-highlight')}>
                Circle
              </button>
              <button type="button" className="properties-chip" onClick={() => onAddCallout('strikethrough')}>
                Strike
              </button>
              <button type="button" className="properties-chip" onClick={() => onAddCallout('marker-box')}>
                Marker
              </button>
              {onAddScrim && (
                <button
                  type="button"
                  className="properties-chip"
                  onClick={() => onAddScrim(selectedLayers[0]?.type === 'text' ? (selectedLayers[0] as TextLayer) : undefined)}
                  title="Insert WCAG 7:1 directional contrast scrim"
                >
                  7:1 Scrim
                </button>
              )}
              {onAddFrameBorder && (
                <button
                  type="button"
                  className="properties-chip"
                  onClick={onAddFrameBorder}
                  title="Insert outer colored thumbnail frame border"
                >
                  Frame
                </button>
              )}
              {onAddHeaderBar && (
                <button
                  type="button"
                  className="properties-chip"
                  onClick={onAddHeaderBar}
                  title="Insert solid top header bar behind top-band headline"
                >
                  Header Bar
                </button>
              )}
              {onAddSocialCard && (
                <button
                  type="button"
                  className="properties-chip"
                  onClick={onAddSocialCard}
                  title="Insert trademark-safe social quote callout card"
                >
                  Quote Card
                </button>
              )}
            </div>
          )}
          {onAddBuiltinLogo && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
              <span style={{ fontSize: 10, color: '#9ca3af', width: '100%' }}>Logos (SVG):</span>
              {BUILTIN_LOGOS.map((logo) => (
                <button
                  key={logo.id}
                  type="button"
                  className="properties-chip"
                  onClick={() => onAddBuiltinLogo(logo.id)}
                >
                  {logo.label}
                </button>
              ))}
              {onUploadLogoFile && (
                <label
                  className="properties-chip"
                  style={{ cursor: 'pointer' }}
                >
                  + SVG/PNG
                  <input
                    type="file"
                    accept="image/svg+xml,image/png,image/jpeg,image/webp"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) onUploadLogoFile(f);
                      e.target.value = '';
                    }}
                  />
                </label>
              )}
            </div>
          )}
        </div>
      )}

      {selectedLayers.length === 0 && (
        <div
          style={{
            padding: '20px',
            textAlign: 'center',
            color: 'var(--editor-text-muted)',
            fontSize: '12px',
          }}
        >
          Select a layer to view properties
        </div>
      )}

      {selectedLayers.length > 0 && (
        <div className="properties-section">
          <h4 className="properties-section__title">Transform</h4>
          {selectedLayers.map((layer) => (
            <div key={layer.id}>
              <div className="properties-row">
                <span className="properties-label">X</span>
                <input
                  type="number"
                  className="properties-input"
                  value={Math.round(layer.transform.x)}
                  onChange={(e) =>
                    onUpdateLayer(layer.id, {
                      transform: { ...layer.transform, x: parseInt(e.target.value) || 0 },
                    })
                  }
                />
              </div>
              <div className="properties-row">
                <span className="properties-label">Y</span>
                <input
                  type="number"
                  className="properties-input"
                  value={Math.round(layer.transform.y)}
                  onChange={(e) =>
                    onUpdateLayer(layer.id, {
                      transform: { ...layer.transform, y: parseInt(e.target.value) || 0 },
                    })
                  }
                />
              </div>
              <div className="properties-row">
                <span className="properties-label">Width</span>
                <input
                  type="number"
                  className="properties-input"
                  value={Math.round(layer.transform.width)}
                  onChange={(e) => {
                    const nextWidth = parseInt(e.target.value) || 1;
                    const isFlatText =
                      layer.type === 'text' && ((layer as TextLayer).curve ?? 0) === 0;
                    onUpdateLayer(
                      layer.id,
                      isFlatText
                        ? ({
                            transform: { ...layer.transform, width: nextWidth },
                            autoWidth: false,
                          } as Partial<TextLayer>)
                        : {
                            transform: { ...layer.transform, width: nextWidth },
                          }
                    );
                  }}
                />
              </div>
              <div className="properties-row">
                <span className="properties-label">Height</span>
                <input
                  type="number"
                  className="properties-input"
                  value={Math.round(layer.transform.height)}
                  onChange={(e) =>
                    onUpdateLayer(layer.id, {
                      transform: { ...layer.transform, height: parseInt(e.target.value) || 1 },
                    })
                  }
                />
              </div>
              <div className="properties-row">
                <span className="properties-label">Rotation</span>
                <input
                  type="number"
                  className="properties-input"
                  value={Math.round(layer.transform.rotation)}
                  onChange={(e) =>
                    onUpdateLayer(layer.id, {
                      transform: { ...layer.transform, rotation: parseInt(e.target.value) || 0 },
                    })
                  }
                />
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Scrim Layer Controls */}
      {selectedLayers.length === 1 &&
        selectedLayers[0].type === 'shape' &&
        (selectedLayers[0] as ShapeLayer).scrimConfig && (() => {
          const shape = selectedLayers[0] as ShapeLayer;
          const cfg = shape.scrimConfig!;
          return (
            <div className="properties-section">
              <h4 className="properties-section__title">Adaptive Contrast Scrim</h4>
              <div className="properties-row">
                <span className="properties-label">Direction</span>
                <select
                  className="properties-input"
                  value={cfg.direction}
                  onChange={(e) =>
                    onUpdateLayer(shape.id, {
                      scrimConfig: {
                        ...cfg,
                        direction: e.target.value as typeof cfg.direction,
                      },
                    } as Partial<ShapeLayer>)
                  }
                >
                  <option value="left">Left</option>
                  <option value="right">Right</option>
                  <option value="top">Top</option>
                  <option value="bottom">Bottom</option>
                  <option value="radial">Radial</option>
                </select>
              </div>
              <div className="properties-row">
                <span className="properties-label">Color</span>
                <input
                  type="color"
                  className="properties-color"
                  value={cfg.color}
                  onChange={(e) =>
                    onUpdateLayer(shape.id, {
                      scrimConfig: { ...cfg, color: e.target.value },
                    } as Partial<ShapeLayer>)
                  }
                />
              </div>
              <div className="properties-row">
                <span className="properties-label">Opacity</span>
                <input
                  type="range"
                  min="0"
                  max="100"
                  value={Math.round(cfg.opacity * 100)}
                  onChange={(e) =>
                    onUpdateLayer(shape.id, {
                      scrimConfig: { ...cfg, opacity: parseInt(e.target.value) / 100 },
                    } as Partial<ShapeLayer>)
                  }
                  className="properties-slider"
                />
                <span className="properties-value">{Math.round(cfg.opacity * 100)}%</span>
              </div>
              <div className="properties-row">
                <span className="properties-label">Coverage</span>
                <input
                  type="range"
                  min="20"
                  max="100"
                  value={Math.round(cfg.coverage * 100)}
                  onChange={(e) =>
                    onUpdateLayer(shape.id, {
                      scrimConfig: { ...cfg, coverage: parseInt(e.target.value) / 100 },
                    } as Partial<ShapeLayer>)
                  }
                  className="properties-slider"
                />
                <span className="properties-value">{Math.round(cfg.coverage * 100)}%</span>
              </div>
            </div>
          );
        })()}

      {/* Social Quote Card Controls */}
      {selectedLayers.length === 1 &&
        selectedLayers[0].type === 'shape' &&
        (selectedLayers[0] as ShapeLayer).socialCardConfig && (() => {
          const shape = selectedLayers[0] as ShapeLayer;
          const sc = shape.socialCardConfig!;
          const updateCard = (patch: Partial<typeof sc>) =>
            onUpdateLayer(shape.id, {
              socialCardConfig: { ...sc, ...patch },
            } as Partial<ShapeLayer>);
          return (
            <div className="properties-section">
              <h4 className="properties-section__title">Social Quote Card</h4>
              <div className="properties-row">
                <span className="properties-label">Quote</span>
                <input
                  type="text"
                  value={sc.quote}
                  maxLength={90}
                  onChange={(e) => updateCard({ quote: e.target.value })}
                  className="properties-input"
                  style={{ flex: 1 }}
                />
              </div>
              <div className="properties-row">
                <span className="properties-label">Author</span>
                <input
                  type="text"
                  value={sc.author}
                  maxLength={28}
                  onChange={(e) => updateCard({ author: e.target.value })}
                  className="properties-input"
                  style={{ flex: 1 }}
                />
              </div>
              <div className="properties-row">
                <span className="properties-label">Handle</span>
                <input
                  type="text"
                  value={sc.handle ?? ''}
                  maxLength={28}
                  onChange={(e) => updateCard({ handle: e.target.value })}
                  className="properties-input"
                  style={{ flex: 1 }}
                />
              </div>
              <div className="properties-row">
                <span className="properties-label">Badge</span>
                <input
                  type="text"
                  value={sc.badgeLabel ?? ''}
                  maxLength={16}
                  onChange={(e) => updateCard({ badgeLabel: e.target.value })}
                  className="properties-input"
                  style={{ flex: 1 }}
                />
              </div>
              <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                <button
                  type="button"
                  className={`properties-chip${sc.theme === 'light' ? ' is-active' : ''}`}
                  onClick={() => updateCard({ theme: sc.theme === 'light' ? 'dark' : 'light' })}
                >
                  {sc.theme === 'light' ? 'Light Card' : 'Dark Card'}
                </button>
                <button
                  type="button"
                  className={`properties-chip${sc.verified ? ' is-active' : ''}`}
                  onClick={() => updateCard({ verified: !sc.verified })}
                >
                  {sc.verified ? 'Check: On' : 'Check: Off'}
                </button>
              </div>
            </div>
          );
        })()}

      {/* Per-layer image filters + Cutout & Card Framing */}
      {selectedLayers.length === 1 && selectedLayers[0].type === 'image' && (() => {
        const imgLayer = selectedLayers[0] as ImageLayer;
        const filters = imgLayer.filters || {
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
        };
        const outline = imgLayer.cutoutOutline ?? { enabled: false, color: '#FFFFFF', width: 10 };
        const glow = imgLayer.cutoutGlow ?? { enabled: false, color: '#FFD600', blur: 24, opacity: 80 };
        const rim = imgLayer.rimLight ?? { enabled: false, color: '#38BDF8', angle: 45, intensity: 70, blur: 12 };
        const contact = imgLayer.contactShadow ?? { enabled: false, opacity: 55, blur: 22, offsetY: 6 };
        const cast = imgLayer.colorCast ?? { enabled: false, color: '#FF9900', intensity: 25 };
        const card = imgLayer.cardFrame ?? { enabled: false, cornerRadius: 16, borderColor: '#FFFFFF', borderWidth: 4, shadow: true };
        const vig = imgLayer.vignette ?? { enabled: false, intensity: 50 };
        const loupe = imgLayer.zoomCallout ?? {
          enabled: false,
          srcX: 0.5,
          srcY: 0.5,
          zoom: 2.5,
          radius: 75,
          destX: Math.round(imgLayer.transform.width * 0.78),
          destY: Math.round(imgLayer.transform.height * 0.35),
          borderColor: '#FFD600',
          borderWidth: 5,
        };

        return (
          <>
            <div className="properties-section">
              <h4 className="properties-section__title">Filters</h4>
              {(['brightness', 'contrast', 'saturation'] as const).map((key) => (
                <div className="properties-row" key={key}>
                  <span className="properties-label" style={{ textTransform: 'capitalize' }}>
                    {key}
                  </span>
                  <input
                    type="range"
                    min="0"
                    max="200"
                    value={filters[key]}
                    onChange={(e) =>
                      onUpdateLayer(imgLayer.id, {
                        filters: { ...filters, [key]: parseInt(e.target.value) },
                      } as Partial<ImageLayer>)
                    }
                    className="properties-slider"
                  />
                  <span className="properties-value">{filters[key]}%</span>
                </div>
              ))}
              <div className="properties-row">
                <span className="properties-label">Hue</span>
                <input
                  type="range"
                  min="0"
                  max="360"
                  value={filters.hue}
                  onChange={(e) =>
                    onUpdateLayer(imgLayer.id, {
                      filters: { ...filters, hue: parseInt(e.target.value) },
                    } as Partial<ImageLayer>)
                  }
                  className="properties-slider"
                />
                <span className="properties-value">{filters.hue}°</span>
              </div>
              <div className="properties-row">
                <span className="properties-label">Blur</span>
                <input
                  type="range"
                  min="0"
                  max="20"
                  value={filters.blur}
                  onChange={(e) =>
                    onUpdateLayer(imgLayer.id, {
                      filters: { ...filters, blur: parseInt(e.target.value) },
                    } as Partial<ImageLayer>)
                  }
                  className="properties-slider"
                />
                <span className="properties-value">{filters.blur}px</span>
              </div>
            </div>

            <div className="properties-section">
              <h4 className="properties-section__title">Cutout &amp; Depth</h4>
              {/* Sticker Outline */}
              <div className="properties-row">
                <span className="properties-label">Outline</span>
                <input
                  type="checkbox"
                  checked={outline.enabled}
                  onChange={(e) =>
                    onUpdateLayer(imgLayer.id, {
                      cutoutOutline: { ...outline, enabled: e.target.checked },
                    } as Partial<ImageLayer>)
                  }
                />
                {outline.enabled && (
                  <>
                    <input
                      type="color"
                      className="properties-color"
                      style={{ width: 24, height: 24 }}
                      value={outline.color}
                      onChange={(e) =>
                        onUpdateLayer(imgLayer.id, {
                          cutoutOutline: { ...outline, color: e.target.value },
                        } as Partial<ImageLayer>)
                      }
                    />
                    <input
                      type="range"
                      min="1"
                      max="30"
                      value={outline.width}
                      onChange={(e) =>
                        onUpdateLayer(imgLayer.id, {
                          cutoutOutline: { ...outline, width: parseInt(e.target.value) },
                        } as Partial<ImageLayer>)
                      }
                      className="properties-slider"
                    />
                    <span className="properties-value">{outline.width}</span>
                  </>
                )}
              </div>

              {/* Outer Glow */}
              <div className="properties-row">
                <span className="properties-label">Glow</span>
                <input
                  type="checkbox"
                  checked={glow.enabled}
                  onChange={(e) =>
                    onUpdateLayer(imgLayer.id, {
                      cutoutGlow: { ...glow, enabled: e.target.checked },
                    } as Partial<ImageLayer>)
                  }
                />
                {glow.enabled && (
                  <>
                    <input
                      type="color"
                      className="properties-color"
                      style={{ width: 24, height: 24 }}
                      value={glow.color}
                      onChange={(e) =>
                        onUpdateLayer(imgLayer.id, {
                          cutoutGlow: { ...glow, color: e.target.value },
                        } as Partial<ImageLayer>)
                      }
                    />
                    <input
                      type="range"
                      min="4"
                      max="60"
                      value={glow.blur}
                      onChange={(e) =>
                        onUpdateLayer(imgLayer.id, {
                          cutoutGlow: { ...glow, blur: parseInt(e.target.value) },
                        } as Partial<ImageLayer>)
                      }
                      className="properties-slider"
                    />
                  </>
                )}
              </div>

              {/* Rim Light */}
              <div className="properties-row">
                <span className="properties-label">Rim Light</span>
                <input
                  type="checkbox"
                  checked={rim.enabled}
                  onChange={(e) =>
                    onUpdateLayer(imgLayer.id, {
                      rimLight: { ...rim, enabled: e.target.checked },
                    } as Partial<ImageLayer>)
                  }
                />
                {rim.enabled && (
                  <>
                    <input
                      type="color"
                      className="properties-color"
                      style={{ width: 24, height: 24 }}
                      value={rim.color}
                      onChange={(e) =>
                        onUpdateLayer(imgLayer.id, {
                          rimLight: { ...rim, color: e.target.value },
                        } as Partial<ImageLayer>)
                      }
                    />
                    <input
                      type="range"
                      min="0"
                      max="360"
                      value={rim.angle}
                      onChange={(e) =>
                        onUpdateLayer(imgLayer.id, {
                          rimLight: { ...rim, angle: parseInt(e.target.value) },
                        } as Partial<ImageLayer>)
                      }
                      className="properties-slider"
                      title="Rim light angle"
                    />
                  </>
                )}
              </div>

              {/* Contact Shadow */}
              <div className="properties-row">
                <span className="properties-label">Contact</span>
                <input
                  type="checkbox"
                  checked={contact.enabled}
                  onChange={(e) =>
                    onUpdateLayer(imgLayer.id, {
                      contactShadow: { ...contact, enabled: e.target.checked },
                    } as Partial<ImageLayer>)
                  }
                />
                {contact.enabled && (
                  <input
                    type="range"
                    min="10"
                    max="100"
                    value={contact.opacity}
                    onChange={(e) =>
                      onUpdateLayer(imgLayer.id, {
                        contactShadow: { ...contact, opacity: parseInt(e.target.value) },
                      } as Partial<ImageLayer>)
                    }
                    className="properties-slider"
                  />
                )}
              </div>

              {/* Color Cast */}
              <div className="properties-row">
                <span className="properties-label">Color Cast</span>
                <input
                  type="checkbox"
                  checked={cast.enabled}
                  onChange={(e) =>
                    onUpdateLayer(imgLayer.id, {
                      colorCast: { ...cast, enabled: e.target.checked },
                    } as Partial<ImageLayer>)
                  }
                />
                {cast.enabled && (
                  <>
                    <input
                      type="color"
                      className="properties-color"
                      style={{ width: 24, height: 24 }}
                      value={cast.color}
                      onChange={(e) =>
                        onUpdateLayer(imgLayer.id, {
                          colorCast: { ...cast, color: e.target.value },
                        } as Partial<ImageLayer>)
                      }
                    />
                    <input
                      type="range"
                      min="0"
                      max="100"
                      value={cast.intensity}
                      onChange={(e) =>
                        onUpdateLayer(imgLayer.id, {
                          colorCast: { ...cast, intensity: parseInt(e.target.value) },
                        } as Partial<ImageLayer>)
                      }
                      className="properties-slider"
                    />
                  </>
                )}
              </div>

              {/* UI Screenshot Card Frame */}
              <div className="properties-row">
                <span className="properties-label">UI Card</span>
                <input
                  type="checkbox"
                  checked={card.enabled}
                  onChange={(e) =>
                    onUpdateLayer(imgLayer.id, {
                      cardFrame: { ...card, enabled: e.target.checked },
                    } as Partial<ImageLayer>)
                  }
                />
                {card.enabled && (
                  <>
                    <input
                      type="range"
                      min="0"
                      max="48"
                      value={card.cornerRadius}
                      onChange={(e) =>
                        onUpdateLayer(imgLayer.id, {
                          cardFrame: { ...card, cornerRadius: parseInt(e.target.value) },
                        } as Partial<ImageLayer>)
                      }
                      className="properties-slider"
                      title="Corner radius"
                    />
                    <input
                      type="color"
                      className="properties-color"
                      style={{ width: 24, height: 24 }}
                      value={card.borderColor}
                      onChange={(e) =>
                        onUpdateLayer(imgLayer.id, {
                          cardFrame: { ...card, borderColor: e.target.value },
                        } as Partial<ImageLayer>)
                      }
                    />
                  </>
                )}
              </div>

              {/* Zoom Callout Loupe */}
              <div className="properties-row">
                <span className="properties-label">Zoom Loupe</span>
                <input
                  type="checkbox"
                  checked={loupe.enabled}
                  onChange={(e) =>
                    onUpdateLayer(imgLayer.id, {
                      zoomCallout: { ...loupe, enabled: e.target.checked },
                    } as Partial<ImageLayer>)
                  }
                />
                {loupe.enabled && (
                  <input
                    type="range"
                    min="15"
                    max="45"
                    value={Math.round(loupe.zoom * 10)}
                    onChange={(e) =>
                      onUpdateLayer(imgLayer.id, {
                        zoomCallout: { ...loupe, zoom: parseInt(e.target.value) / 10 },
                      } as Partial<ImageLayer>)
                    }
                    className="properties-slider"
                    title="Zoom magnification"
                  />
                )}
              </div>

              {/* Vignette & Dark-Mode Edge Lift */}
              <div className="properties-row">
                <span className="properties-label">Vignette</span>
                <input
                  type="checkbox"
                  checked={vig.enabled}
                  onChange={(e) =>
                    onUpdateLayer(imgLayer.id, {
                      vignette: { ...vig, enabled: e.target.checked },
                    } as Partial<ImageLayer>)
                  }
                />
                {vig.enabled && (
                  <input
                    type="range"
                    min="10"
                    max="100"
                    value={vig.intensity}
                    onChange={(e) =>
                      onUpdateLayer(imgLayer.id, {
                        vignette: { ...vig, intensity: parseInt(e.target.value) },
                      } as Partial<ImageLayer>)
                    }
                    className="properties-slider"
                  />
                )}
              </div>
              <div className="properties-row">
                <span className="properties-label">Dark Lift</span>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={!!imgLayer.darkModeEdgeLift}
                    onChange={(e) =>
                      onUpdateLayer(imgLayer.id, {
                        darkModeEdgeLift: e.target.checked,
                      } as Partial<ImageLayer>)
                    }
                  />
                  <span style={{ fontSize: 11, color: '#9ca3af' }}>YT #0F0F0F edge</span>
                </label>
              </div>
            </div>
          </>
        );
      })()}

      {/* Per-layer YouTube Typography Controls */}
      {selectedLayers.length === 1 && selectedLayers[0].type === 'text' && (() => {
        const textLayer = selectedLayers[0] as TextLayer;
        const words = getWordRanges(
          textLayer.textTransform === 'uppercase'
            ? textLayer.content.toUpperCase()
            : textLayer.content
        );
        return (
          <div className="properties-section">
            <h4 className="properties-section__title">YouTube Typography</h4>

            <div className="properties-row">
              <span className="properties-label">Content</span>
              <input
                type="text"
                className="properties-input"
                value={textLayer.content}
                onChange={(e) =>
                  onUpdateLayer(textLayer.id, {
                    content: e.target.value,
                    styleRuns: undefined,
                  } as Partial<TextLayer>)
                }
              />
            </div>

            <div className="properties-row">
              <span className="properties-label">Font</span>
              <select
                className="properties-input"
                value={textLayer.fontFamily}
                onChange={(e) => {
                  const nextFont = e.target.value;
                  const matched = THUMBNAIL_FONTS.find((f) => f.value === nextFont);
                  onUpdateLayer(textLayer.id, {
                    fontFamily: nextFont,
                    ...(matched?.defaultWeight !== undefined
                      ? { fontWeight: matched.defaultWeight }
                      : {}),
                  } as Partial<TextLayer>);
                }}
              >
                {THUMBNAIL_FONTS.map((f) => (
                  <option key={f.value} value={f.value}>
                    {f.label}
                  </option>
                ))}
                {customFontsEnabled && customFonts.length > 0 && (
                  <optgroup label="My Fonts (Ultra Pro)">
                    {customFonts.map((f) => (
                      <option key={f.id} value={f.alias}>
                        {f.name}
                      </option>
                    ))}
                  </optgroup>
                )}
              </select>
            </div>

            {customFontsEnabled && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 8 }}>
                {!canUploadCustomFontTier ? (
                  <a
                    href="/dashboard/pricing"
                    className="properties-btn"
                    style={{
                      textAlign: 'center',
                      textDecoration: 'none',
                      fontSize: 11,
                      padding: '5px 8px',
                    }}
                  >
                    + Upload Font (.ttf/.otf) — Ultra Pro
                  </a>
                ) : (
                  <>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <button
                        type="button"
                        className="properties-btn"
                        disabled={isUploadingFont || (customFontLimit > 0 && customFonts.length >= customFontLimit)}
                        onClick={() => {
                          setFontError(null);
                          fontFileInputRef.current?.click();
                        }}
                        style={{ flex: 1, fontSize: 11, padding: '5px 8px' }}
                      >
                        {isUploadingFont ? 'Sanitizing...' : '+ Upload Font (.ttf/.otf)'}
                      </button>
                      <span style={{ fontSize: 10, opacity: 0.65 }}>
                        {customFonts.length}/{customFontLimit || 25}
                      </span>
                    </div>
                    <input
                      ref={fontFileInputRef}
                      type="file"
                      accept=".ttf,.otf"
                      style={{ display: 'none' }}
                      onChange={async (e) => {
                        const file = e.target.files?.[0];
                        e.target.value = '';
                        if (!file || !onUploadCustomFont) return;
                        const lower = file.name.toLowerCase();
                        if (!lower.endsWith('.ttf') && !lower.endsWith('.otf')) {
                          setFontError('Only static .ttf or .otf font files are supported.');
                          return;
                        }
                        if (file.size > 2 * 1024 * 1024) {
                          setFontError('Font file must be 2 MB or smaller.');
                          return;
                        }
                        const displayName = file.name.replace(/\.(ttf|otf)$/i, '').trim().slice(0, 40) || 'Custom Font';
                        setIsUploadingFont(true);
                        setFontError(null);
                        try {
                          const result = await onUploadCustomFont(displayName, file);
                          if (!result.ok) {
                            setFontError(result.error || 'Font upload failed.');
                          }
                        } finally {
                          setIsUploadingFont(false);
                        }
                      }}
                    />
                    {fontError && (
                      <div style={{ fontSize: 11, color: '#fca5a5', lineHeight: 1.3 }}>
                        {fontError}
                      </div>
                    )}
                    {customFonts.length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                        {customFonts.map((f) => (
                          <div
                            key={f.id}
                            className={`properties-chip ${textLayer.fontFamily === f.alias ? 'properties-chip--active' : ''}`}
                            style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 10 }}
                          >
                            <button
                              type="button"
                              onClick={() =>
                                onUpdateLayer(textLayer.id, {
                                  fontFamily: f.alias,
                                } as Partial<TextLayer>)
                              }
                              style={{
                                background: 'none',
                                border: 'none',
                                color: 'inherit',
                                cursor: 'pointer',
                                padding: 0,
                                fontSize: 'inherit',
                              }}
                              title={`Use ${f.name}`}
                            >
                              {f.name}
                            </button>
                            {onDeleteCustomFont && (
                              <button
                                type="button"
                                aria-label={`Delete custom font ${f.name}`}
                                onClick={async () => {
                                  const res = await onDeleteCustomFont(f.id);
                                  if (res && !res.ok) {
                                    setFontError(res.error || 'Could not delete font.');
                                  }
                                }}
                                style={{
                                  background: 'none',
                                  border: 'none',
                                  color: 'inherit',
                                  cursor: 'pointer',
                                  opacity: 0.7,
                                  padding: '0 2px',
                                  fontSize: 11,
                                  lineHeight: 1,
                                }}
                              >
                                ×
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            <div className="properties-row">
              <span className="properties-label">Size</span>
              <input
                type="number"
                className="properties-input"
                value={textLayer.fontSize}
                min="8"
                max="260"
                onChange={(e) =>
                  onUpdateLayer(textLayer.id, {
                    fontSize: parseInt(e.target.value) || 16,
                  } as Partial<TextLayer>)
                }
              />
            </div>

            <div className="properties-row">
              <span className="properties-label">Color</span>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: 1 }}>
                <input
                  type="color"
                  value={textLayer.fill}
                  onChange={(e) =>
                    onUpdateLayer(textLayer.id, {
                      fill: e.target.value,
                    } as Partial<TextLayer>)
                  }
                  className="properties-color"
                />
                <div className="properties-color-presets">
                  {TEXT_COLOR_PRESETS.map((c) => (
                    <button
                      key={c}
                      type="button"
                      className={`properties-color-swatch ${textLayer.fill === c ? 'properties-color-swatch--active' : ''}`}
                      style={{ background: c }}
                      onClick={() => onUpdateLayer(textLayer.id, { fill: c } as Partial<TextLayer>)}
                    />
                  ))}
                </div>
              </div>
            </div>

            <div className="properties-row">
              <span className="properties-label">Align</span>
              <div className="properties-buttons">
                {(['left', 'center', 'right'] as const).map((align) => (
                  <button
                    key={align}
                    type="button"
                    className={`properties-btn ${textLayer.textAlign === align ? 'properties-btn--active' : ''}`}
                    onClick={() =>
                      onUpdateLayer(textLayer.id, { textAlign: align } as Partial<TextLayer>)
                    }
                  >
                    {align[0].toUpperCase()}
                  </button>
                ))}
              </div>
            </div>

            <div className="properties-row">
              <span className="properties-label">Case</span>
              <div className="properties-buttons">
                {([
                  ['none', 'Aa'],
                  ['uppercase', 'AA'],
                  ['capitalize', 'Ab'],
                ] as const).map(([val, lbl]) => (
                  <button
                    key={val}
                    type="button"
                    className={`properties-btn ${textLayer.textTransform === val ? 'properties-btn--active' : ''}`}
                    onClick={() =>
                      onUpdateLayer(textLayer.id, { textTransform: val } as Partial<TextLayer>)
                    }
                  >
                    {lbl}
                  </button>
                ))}
              </div>
            </div>

            <div className="properties-row">
              <span className="properties-label">Weight</span>
              <select
                className="properties-input"
                value={textLayer.fontWeight}
                onChange={(e) =>
                  onUpdateLayer(textLayer.id, {
                    fontWeight: parseInt(e.target.value),
                  } as Partial<TextLayer>)
                }
              >
                <option value="400">Normal</option>
                <option value="600">Semi Bold</option>
                <option value="700">Bold</option>
                <option value="800">Extra Bold</option>
                <option value="900">Black</option>
              </select>
            </div>

            <div className="properties-row">
              <span className="properties-label">Tracking</span>
              <input
                type="range"
                min="-8"
                max="24"
                value={textLayer.letterSpacing || 0}
                onChange={(e) =>
                  onUpdateLayer(textLayer.id, {
                    letterSpacing: parseInt(e.target.value),
                  } as Partial<TextLayer>)
                }
                className="properties-slider"
              />
              <span className="properties-value">{textLayer.letterSpacing || 0}px</span>
            </div>

            <div className="properties-row">
              <span className="properties-label">Line Ht</span>
              <input
                type="range"
                min="75"
                max="180"
                value={Math.round((textLayer.lineHeight || 1.1) * 100)}
                onChange={(e) =>
                  onUpdateLayer(textLayer.id, {
                    lineHeight: parseInt(e.target.value) / 100,
                  } as Partial<TextLayer>)
                }
                className="properties-slider"
              />
              <span className="properties-value">{(textLayer.lineHeight || 1.1).toFixed(2)}</span>
            </div>

            {/* Curve & Warp Bending */}
            <div style={{ borderTop: '1px solid rgba(255,255,255,0.08)', margin: '8px 0', paddingTop: 8 }}>
              <div className="properties-row">
                <span className="properties-label">Curve</span>
                <input
                  type="range"
                  min="-100"
                  max="100"
                  value={textLayer.curve ?? 0}
                  onChange={(e) =>
                    onUpdateLayer(textLayer.id, {
                      curve: parseInt(e.target.value),
                      warpType: 'none',
                    } as Partial<TextLayer>)
                  }
                  className="properties-slider"
                />
                <span className="properties-value">{textLayer.curve ?? 0}</span>
              </div>

              <div className="properties-row">
                <span className="properties-label">Warp</span>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {WARP_OPTIONS.map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      className={`properties-chip ${(textLayer.warpType ?? 'none') === opt.id ? 'properties-chip--active' : ''}`}
                      onClick={() =>
                        onUpdateLayer(textLayer.id, {
                          warpType: opt.id,
                          warpIntensity: opt.id === 'none' ? 0 : textLayer.warpIntensity || 50,
                          curve: opt.id === 'none' ? textLayer.curve : 0,
                        } as Partial<TextLayer>)
                      }
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {(textLayer.warpType ?? 'none') !== 'none' && (
                <div className="properties-row">
                  <span className="properties-label">Amount</span>
                  <input
                    type="range"
                    min="-100"
                    max="100"
                    value={textLayer.warpIntensity ?? 50}
                    onChange={(e) =>
                      onUpdateLayer(textLayer.id, {
                        warpIntensity: parseInt(e.target.value),
                      } as Partial<TextLayer>)
                    }
                    className="properties-slider"
                  />
                  <span className="properties-value">{textLayer.warpIntensity ?? 50}</span>
                </div>
              )}
            </div>

            {/* Outer Stroke */}
            <div className="properties-row">
              <span className="properties-label">Stroke</span>
              <div style={{ display: 'flex', gap: 6, flex: 1, alignItems: 'center' }}>
                <input
                  type="color"
                  value={textLayer.stroke || '#000000'}
                  onChange={(e) =>
                    onUpdateLayer(textLayer.id, {
                      stroke: e.target.value,
                      strokeWidth: textLayer.strokeWidth || 6,
                      outerStroke: true,
                    } as Partial<TextLayer>)
                  }
                  className="properties-color"
                  style={{ width: 28, height: 28 }}
                />
                <input
                  type="number"
                  className="properties-input"
                  value={textLayer.strokeWidth || 0}
                  min="0"
                  max="30"
                  step="1"
                  style={{ width: 60 }}
                  onChange={(e) =>
                    onUpdateLayer(textLayer.id, {
                      strokeWidth: parseInt(e.target.value) || 0,
                      outerStroke: true,
                    } as Partial<TextLayer>)
                  }
                />
                <span style={{ fontSize: 10, color: '#9ca3af' }}>px</span>
              </div>
            </div>

            {/* Wave 3C-2: Texture-Masked Text Fills */}
            {textureFillsEnabled && (
              <div
                data-testid="texture-fills-section"
                style={{
                  marginTop: 8,
                  marginBottom: 8,
                  padding: '8px',
                  borderRadius: 8,
                  border: '1px solid rgba(255,255,255,0.08)',
                  background: 'rgba(255,255,255,0.02)',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    marginBottom: 6,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span className="properties-label" style={{ margin: 0 }}>
                      Texture Fill
                    </span>
                    <span
                      style={{
                        fontSize: 9,
                        padding: '1px 5px',
                        borderRadius: 999,
                        background:
                          textureMode === 'preview'
                            ? 'rgba(245,158,11,0.18)'
                            : textureMode === 'custom'
                              ? 'rgba(168,85,247,0.22)'
                              : 'rgba(56,189,248,0.18)',
                        color:
                          textureMode === 'preview'
                            ? '#FCD34D'
                            : textureMode === 'custom'
                              ? '#E9D5FF'
                              : '#7DD3FC',
                        fontWeight: 700,
                      }}
                    >
                      {textureMode === 'preview'
                        ? 'PREVIEW'
                        : textureMode === 'custom'
                          ? `${customTextures.length}/${customTextureLimit || 20}`
                          : 'PRO'}
                    </span>
                  </div>
                  {onUploadTextTexture && (
                    <>
                      <input
                        ref={textureFileInputRef}
                        type="file"
                        accept="image/png,image/jpeg,image/webp"
                        style={{ display: 'none' }}
                        onChange={async (e) => {
                          const file = e.target.files?.[0];
                          e.target.value = '';
                          if (!file) return;
                          setTextureError(null);
                          setTextureUpsell(null);
                          setIsUploadingTexture(true);
                          try {
                            const label =
                              file.name.replace(/\.[^.]+$/, '').slice(0, 32) ||
                              'Custom Texture';
                            const res = await onUploadTextTexture(label, file);
                            if (!res.ok) {
                              if (res.requiredTier === 'ultra_pro') {
                                setTextureUpsell('ultra_pro');
                              } else {
                                setTextureError(res.error || 'Upload failed');
                              }
                            }
                          } finally {
                            setIsUploadingTexture(false);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="properties-chip"
                        disabled={isUploadingTexture}
                        style={{ padding: '2px 8px', fontSize: 10, minHeight: 22 }}
                        onClick={() => {
                          setTextureError(null);
                          if (textureMode !== 'custom') {
                            setTextureUpsell('ultra_pro');
                            return;
                          }
                          textureFileInputRef.current?.click();
                        }}
                      >
                        {isUploadingTexture ? 'Uploading...' : '+ Upload Texture'}
                      </button>
                    </>
                  )}
                </div>

                {textureUpsell && (
                  <div
                    role="status"
                    style={{
                      padding: '6px 8px',
                      marginBottom: 6,
                      borderRadius: 6,
                      border: '1px solid rgba(245,158,11,0.4)',
                      background: 'rgba(245,158,11,0.08)',
                      fontSize: 10,
                      color: '#FDE68A',
                    }}
                  >
                    {textureUpsell === 'ultra_pro'
                      ? 'Custom texture uploads require Ultra Pro. '
                      : 'Exporting texture fills requires Creator Pro. '}
                    <a
                      href="/dashboard/pricing"
                      style={{ color: '#38BDF8', textDecoration: 'underline', fontWeight: 600 }}
                    >
                      Upgrade Plan
                    </a>
                  </div>
                )}

                {textureError && (
                  <div style={{ color: '#FCA5A5', fontSize: 10, marginBottom: 6 }}>
                    {textureError}
                  </div>
                )}

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginBottom: 6 }}>
                  <button
                    type="button"
                    className={`properties-chip ${!textLayer.fillTexture ? 'properties-chip--active' : ''}`}
                    style={{ fontSize: 10, padding: '3px 7px' }}
                    onClick={() =>
                      onUpdateLayer(textLayer.id, {
                        fillTexture: null,
                      } as Partial<TextLayer>)
                    }
                  >
                    None
                  </button>
                  {BUILTIN_TEXTURE_PRESETS.map((preset) => {
                    const isActive =
                      textLayer.fillTexture?.kind === 'builtin' &&
                      textLayer.fillTexture.presetId === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        className={`properties-chip ${isActive ? 'properties-chip--active' : ''}`}
                        style={{
                          fontSize: 10,
                          padding: '3px 7px',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                        }}
                        onClick={() => {
                          const next: Partial<TextLayer> = {
                            fillTexture: {
                              kind: 'builtin',
                              presetId: preset.id as BuiltinTexturePresetId,
                              scale: textLayer.fillTexture?.scale ?? 1,
                            },
                          };
                          if (
                            preset.darkBase &&
                            (!textLayer.strokeWidth || textLayer.strokeWidth === 0)
                          ) {
                            next.strokeWidth = 6;
                            next.stroke = preset.defaultStroke;
                            next.outerStroke = true;
                          }
                          onUpdateLayer(textLayer.id, next);
                        }}
                      >
                        <span
                          aria-hidden="true"
                          style={{
                            width: 10,
                            height: 10,
                            borderRadius: 3,
                            background: preset.swatchGradient,
                            border: '1px solid rgba(255,255,255,0.3)',
                            display: 'inline-block',
                          }}
                        />
                        {preset.label}
                      </button>
                    );
                  })}
                </div>

                {customTextures.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, marginBottom: 6 }}>
                    {customTextures.map((tex) => {
                      const isActive =
                        textLayer.fillTexture?.kind === 'custom' &&
                        textLayer.fillTexture.assetId === tex.id;
                      return (
                        <div key={tex.id} style={{ position: 'relative', display: 'inline-flex' }}>
                          <button
                            type="button"
                            className={`properties-chip ${isActive ? 'properties-chip--active' : ''}`}
                            style={{ fontSize: 10, padding: '3px 18px 3px 7px' }}
                            onClick={() =>
                              onUpdateLayer(textLayer.id, {
                                fillTexture: {
                                  kind: 'custom',
                                  assetId: tex.id,
                                  scale: textLayer.fillTexture?.scale ?? 1,
                                },
                              } as Partial<TextLayer>)
                            }
                            title={`Apply custom texture: ${tex.name}`}
                          >
                            {tex.name}
                          </button>
                          {onDeleteTextTexture && (
                            <button
                              type="button"
                              aria-label={`Delete texture ${tex.name}`}
                              onClick={async (e) => {
                                e.stopPropagation();
                                setTextureError(null);
                                const res = await onDeleteTextTexture(tex.id);
                                if (!res.ok) {
                                  setTextureError(res.error || 'Could not delete texture');
                                }
                              }}
                              style={{
                                position: 'absolute',
                                top: 2,
                                right: 3,
                                background: 'transparent',
                                border: 'none',
                                color: '#E5E7EB',
                                fontSize: 10,
                                cursor: 'pointer',
                                padding: 0,
                                lineHeight: 1,
                              }}
                            >
                              ×
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {textLayer.fillTexture && (
                  <div className="properties-row" style={{ marginTop: 4, marginBottom: 0 }}>
                    <span className="properties-label" style={{ fontSize: 10 }}>
                      Scale
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1 }}>
                      <input
                        type="range"
                        min={0.5}
                        max={2.5}
                        step={0.1}
                        value={textLayer.fillTexture.scale ?? 1}
                        onChange={(e) => {
                          const scale = Math.max(
                            0.5,
                            Math.min(2.5, parseFloat(e.target.value) || 1)
                          );
                          if (!textLayer.fillTexture) return;
                          onUpdateLayer(textLayer.id, {
                            fillTexture: { ...textLayer.fillTexture, scale },
                          } as Partial<TextLayer>);
                        }}
                        style={{ flex: 1 }}
                      />
                      <span style={{ fontSize: 10, color: '#9ca3af', minWidth: 28, textAlign: 'right' }}>
                        {(textLayer.fillTexture.scale ?? 1).toFixed(1)}×
                      </span>
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Lift & Hard Sticker Shadows */}
            <div className="properties-row">
              <span className="properties-label">Effects</span>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={`properties-chip ${textLayer.liftShadow ? 'properties-chip--active' : ''}`}
                  onClick={() =>
                    onUpdateLayer(textLayer.id, {
                      liftShadow: !textLayer.liftShadow,
                    } as Partial<TextLayer>)
                  }
                >
                  Lift Glow
                </button>
                <button
                  type="button"
                  className={`properties-chip ${textLayer.hardShadow ? 'properties-chip--active' : ''}`}
                  onClick={() =>
                    onUpdateLayer(textLayer.id, {
                      hardShadow: textLayer.hardShadow
                        ? null
                        : { offsetX: 8, offsetY: 8, color: '#000000' },
                    } as Partial<TextLayer>)
                  }
                >
                  Sticker Shadow
                </button>
                <button
                  type="button"
                  className={`properties-chip ${textLayer.backgroundColor ? 'properties-chip--active' : ''}`}
                  onClick={() =>
                    onUpdateLayer(textLayer.id, {
                      backgroundColor: textLayer.backgroundColor ? '' : 'rgba(0,0,0,0.68)',
                    } as Partial<TextLayer>)
                  }
                >
                  Banner
                </button>
                <button
                  type="button"
                  className={`properties-chip ${textLayer.accentDecoration === 'brush-underline' ? 'properties-chip--active' : ''}`}
                  onClick={() =>
                    onUpdateLayer(textLayer.id, {
                      accentDecoration:
                        textLayer.accentDecoration === 'brush-underline'
                          ? 'none'
                          : 'brush-underline',
                      accentDecorationColor:
                        textLayer.accentDecorationColor || '#10B981',
                    } as Partial<TextLayer>)
                  }
                  title="Add organic tapered brush underline swoop"
                >
                  Swoop
                </button>
                <button
                  type="button"
                  className={`properties-chip ${textLayer.backingCard ? 'properties-chip--active' : ''}`}
                  onClick={() =>
                    onUpdateLayer(textLayer.id, {
                      backingCard: textLayer.backingCard
                        ? null
                        : {
                            color: '#05070B',
                            opacity: 0.92,
                            radius: 24,
                            borderColor: 'rgba(255,255,255,0.14)',
                          },
                    } as Partial<TextLayer>)
                  }
                  title="Add dark rounded editorial backing card behind headline"
                >
                  Card
                </button>
                {onToggleTheme && (
                  <button
                    type="button"
                    className={`properties-chip ${textLayer.theme === 'light' ? 'properties-chip--active' : ''}`}
                    onClick={() => onToggleTheme(textLayer)}
                    title="Switch headline & scrim between dark obsidian and light-mode editorial"
                  >
                    Light Mode
                  </button>
                )}
                {onToggleBehindSubject && (
                  <button
                    type="button"
                    disabled={Boolean(isMattingSubject)}
                    className={`properties-chip ${textLayer.textDepth === 'behind-subject' ? 'properties-chip--active' : ''}`}
                    onClick={() => onToggleBehindSubject(textLayer)}
                    title="Tuck headline text behind the foreground subject cutout (0 extra credits, cached per plate)"
                  >
                    {isMattingSubject ? 'Matting...' : 'Behind Subject'}
                  </button>
                )}
              </div>
            </div>

            {/* 1-Click Adaptive 7:1 Contrast Scrim */}
            {onAddScrim && (
              <div style={{ margin: '6px 0' }}>
                <button
                  type="button"
                  className="properties-chip"
                  style={{ width: '100%', padding: '6px 10px' }}
                  onClick={() => onAddScrim(textLayer)}
                >
                  + Add Adaptive 7:1 Scrim Behind Text
                </button>
              </div>
            )}

            {/* Per-Word Highlight Chips (StyledRun[]) */}
            {words.length > 0 && (
              <div style={{ marginTop: 8 }}>
                <span className="properties-label" style={{ display: 'block', marginBottom: 4 }}>
                  Highlight Word
                </span>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {words.slice(0, 6).map((w) => (
                    <div
                      key={`${w.start}-${w.end}`}
                      style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 11 }}
                    >
                      <span style={{ flex: 1, color: '#e5e7eb', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {w.word}
                      </span>
                      <button
                        type="button"
                        className="properties-chip"
                        style={{ padding: '2px 7px', fontSize: 10, minHeight: 22, color: '#f87171' }}
                        onClick={() => toggleWordHighlight(textLayer, w.start, w.end, 'red')}
                        title="Alarm red"
                      >
                        R
                      </button>
                      <button
                        type="button"
                        className="properties-chip"
                        style={{ padding: '2px 7px', fontSize: 10, minHeight: 22, color: '#b4ff00' }}
                        onClick={() => toggleWordHighlight(textLayer, w.start, w.end, 'lime')}
                        title="Neon lime"
                      >
                        L
                      </button>
                      <button
                        type="button"
                        className="properties-chip"
                        style={{ padding: '2px 7px', fontSize: 10, minHeight: 22, color: '#facc15' }}
                        onClick={() => toggleWordHighlight(textLayer, w.start, w.end, 'yellow-pill')}
                        title="Yellow marker pill"
                      >
                        Box
                      </button>
                      <button
                        type="button"
                        className="properties-chip"
                        style={{ padding: '2px 7px', fontSize: 10, minHeight: 22 }}
                        onClick={() => toggleWordHighlight(textLayer, w.start, w.end, 'clear')}
                        title="Reset word"
                      >
                        ×
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Wave 3C-1: Saved Typography DNA Presets ("My Styles", feature-flagged) */}
            {savedStylesEnabled && (
              <div style={{ marginTop: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6, gap: 6 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span className="properties-label" style={{ margin: 0 }}>
                      My Styles
                    </span>
                    <span
                      style={{
                        fontSize: 9,
                        fontWeight: 700,
                        padding: '1px 6px',
                        borderRadius: 999,
                        background:
                          savedStylesLimit === 0
                            ? 'rgba(245, 158, 11, 0.2)'
                            : 'rgba(14, 165, 233, 0.2)',
                        color: savedStylesLimit === 0 ? '#FBBF24' : '#38BDF8',
                      }}
                    >
                      {savedStylesLimit === 0
                        ? 'PRO'
                        : savedStylesLimit === -1
                          ? '∞'
                          : `${savedTypographyStyles.length}/${savedStylesLimit}`}
                    </span>
                  </div>
                  {onSaveTypographyStyle && (
                    <button
                      type="button"
                      className="properties-chip"
                      style={{ padding: '2px 8px', fontSize: 10, minHeight: 22 }}
                      onClick={async () => {
                        setStyleError(null);
                        let effectiveLimit = savedStylesLimit;
                        let effectiveCount = savedTypographyStyles.length;
                        if (
                          onRefreshTypographyStyles &&
                          (effectiveLimit === 0 ||
                            (effectiveLimit > 0 && effectiveCount >= effectiveLimit))
                        ) {
                          const fresh = await onRefreshTypographyStyles();
                          if (fresh) {
                            effectiveLimit = fresh.limit;
                            effectiveCount = fresh.count;
                          }
                        }
                        if (effectiveLimit === 0) {
                          setUpsellTier('pro');
                          setIsSavingStyleOpen(false);
                          return;
                        }
                        if (effectiveLimit > 0 && effectiveCount >= effectiveLimit) {
                          setUpsellTier('ultra_pro');
                          setIsSavingStyleOpen(false);
                          return;
                        }
                        setUpsellTier(null);
                        setIsSavingStyleOpen((prev) => !prev);
                      }}
                    >
                      + Save Style
                    </button>
                  )}
                </div>

                {upsellTier && (
                  <div
                    role="status"
                    style={{
                      padding: '8px 10px',
                      marginBottom: 8,
                      borderRadius: 8,
                      border: '1px solid rgba(245, 158, 11, 0.4)',
                      background: 'rgba(245, 158, 11, 0.08)',
                      fontSize: 11,
                      color: '#FDE68A',
                      lineHeight: 1.4,
                    }}
                  >
                    <div style={{ fontWeight: 700, marginBottom: 4 }}>
                      {upsellTier === 'ultra_pro'
                        ? 'Upgrade to Ultra Pro for unlimited My Styles'
                        : 'Upgrade to Creator Pro to save up to 5 My Styles'}
                    </div>
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                      <a
                        href="/dashboard/pricing"
                        style={{
                          color: '#38BDF8',
                          fontWeight: 600,
                          textDecoration: 'underline',
                        }}
                      >
                        View plans ({savedStylesTier === 'pro' ? 'Ultra Pro' : 'Creator Pro'})
                      </a>
                      <button
                        type="button"
                        onClick={() => setUpsellTier(null)}
                        style={{
                          marginLeft: 'auto',
                          background: 'transparent',
                          border: 'none',
                          color: '#9CA3AF',
                          cursor: 'pointer',
                          fontSize: 11,
                        }}
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                )}

                {isSavingStyleOpen && onSaveTypographyStyle && (
                  <div style={{ display: 'flex', gap: 4, marginBottom: 8 }}>
                    <input
                      type="text"
                      className="properties-input"
                      placeholder="Style name..."
                      maxLength={40}
                      value={newStyleName}
                      onChange={(e) => setNewStyleName(e.target.value)}
                      style={{ flex: 1, fontSize: 11 }}
                    />
                    <button
                      type="button"
                      className="properties-chip"
                      disabled={isSubmittingStyle || !newStyleName.trim()}
                      onClick={async () => {
                        setIsSubmittingStyle(true);
                        setStyleError(null);
                        try {
                          const res = await onSaveTypographyStyle(
                            newStyleName.trim(),
                            textLayer
                          );
                          if (res.ok) {
                            setNewStyleName('');
                            setIsSavingStyleOpen(false);
                          } else if (
                            res.code === 'UPGRADE_REQUIRED' ||
                            res.code === 'STYLE_LIMIT_REACHED'
                          ) {
                            setUpsellTier(res.requiredTier || 'pro');
                            setIsSavingStyleOpen(false);
                          } else {
                            setStyleError(res.error || 'Could not save style');
                          }
                        } finally {
                          setIsSubmittingStyle(false);
                        }
                      }}
                    >
                      Save
                    </button>
                  </div>
                )}

                {styleError && (
                  <div style={{ color: '#FCA5A5', fontSize: 10, marginBottom: 6 }}>
                    {styleError}
                  </div>
                )}

                {savedTypographyStyles.length > 0 && (
                  <div className="style-presets-grid" style={{ marginBottom: 6 }}>
                    {savedTypographyStyles.map((item) => {
                      const d = item.typographyDna;
                      return (
                        <div key={item.id} style={{ position: 'relative' }}>
                          <button
                            type="button"
                            className="style-preset-card"
                            style={{ width: '100%' }}
                            onClick={() =>
                              onUpdateLayer(textLayer.id, {
                                fontFamily: d.fontFamily,
                                fontWeight: d.fontWeight ?? 900,
                                fontStyle: d.fontStyle ?? 'normal',
                                fill: d.fill,
                                fillGradient: d.fillGradient ?? undefined,
                                stroke: d.stroke,
                                strokeWidth: d.strokeWidth,
                                outerStroke: d.outerStroke ?? true,
                                textShadow: d.textShadow ?? '',
                                liftShadow: d.liftShadow ?? false,
                                hardShadow: d.hardShadow ?? null,
                                extrude3d: d.extrude3d ?? null,
                                backgroundColor: d.backgroundColor ?? '',
                                backgroundPadding: d.backgroundPadding ?? 10,
                                letterSpacing: d.letterSpacing ?? 0,
                                lineHeight: d.lineHeight ?? 0.95,
                                textTransform: d.textTransform ?? 'uppercase',
                                accentDecoration: d.accentDecoration ?? 'none',
                                accentDecorationColor:
                                  d.accentDecorationColor ?? '#10B981',
                                backingCard: d.backingCard ?? null,
                                curve: d.curve ?? 0,
                                warpType: d.warpType ?? 'none',
                                warpIntensity: d.warpIntensity ?? 50,
                                fillTexture: d.fillTexture ?? null,
                                theme: d.theme ?? 'dark',
                              } as Partial<TextLayer>)
                            }
                            title={`Apply saved style: ${item.name}`}
                          >
                            <span
                              className="style-preset-preview"
                              style={{
                                fontFamily: d.fontFamily,
                                color: d.fill,
                                WebkitTextStroke: d.strokeWidth
                                  ? `${Math.min(d.strokeWidth, 2)}px ${d.stroke}`
                                  : undefined,
                                textShadow: d.textShadow || undefined,
                                backgroundColor: d.backgroundColor || undefined,
                                padding: d.backgroundColor ? '2px 6px' : undefined,
                                borderRadius: d.backgroundColor ? 3 : undefined,
                              }}
                            >
                              Aa
                            </span>
                            <span className="style-preset-label">{item.name}</span>
                          </button>
                          {onDeleteTypographyStyle && (
                            <button
                              type="button"
                              aria-label={`Delete saved style ${item.name}`}
                              onClick={async (e) => {
                                e.stopPropagation();
                                setStyleError(null);
                                const result = await onDeleteTypographyStyle(item.id);
                                if (result && !result.ok) {
                                  setStyleError(result.error || 'Could not delete style');
                                }
                              }}
                              style={{
                                position: 'absolute',
                                top: 2,
                                right: 2,
                                width: 16,
                                height: 16,
                                borderRadius: '50%',
                                border: 'none',
                                background: 'rgba(0,0,0,0.65)',
                                color: '#E5E7EB',
                                fontSize: 10,
                                lineHeight: '16px',
                                cursor: 'pointer',
                                padding: 0,
                              }}
                            >
                              ×
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* 6 Modern YouTube Style Presets */}
            <div style={{ marginTop: 10 }}>
              <span className="properties-label" style={{ display: 'block', marginBottom: 6 }}>
                YouTube Presets
              </span>
              <div className="style-presets-grid">
                {TEXT_STYLE_PRESETS.map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className="style-preset-card"
                    onClick={() =>
                      onUpdateLayer(textLayer.id, {
                        fontFamily: preset.fontFamily,
                        fontWeight: preset.fontWeight ?? 900,
                        fill: preset.fill,
                        stroke: preset.stroke,
                        strokeWidth: preset.strokeWidth,
                        textShadow: preset.textShadow,
                        backgroundColor: preset.backgroundColor,
                        letterSpacing: preset.letterSpacing ?? 0,
                        lineHeight: preset.lineHeight ?? 0.95,
                        textTransform: preset.textTransform ?? 'uppercase',
                        liftShadow: preset.liftShadow ?? false,
                        hardShadow: preset.hardShadow ?? null,
                        outerStroke: preset.outerStroke ?? true,
                      } as Partial<TextLayer>)
                    }
                    title={preset.label}
                  >
                    <span
                      className="style-preset-preview"
                      style={{
                        fontFamily: preset.fontFamily,
                        color: preset.fill,
                        WebkitTextStroke: preset.strokeWidth
                          ? `${Math.min(preset.strokeWidth, 2)}px ${preset.stroke}`
                          : undefined,
                        textShadow: preset.textShadow || undefined,
                        backgroundColor: preset.backgroundColor || undefined,
                        padding: preset.backgroundColor ? '2px 6px' : undefined,
                        borderRadius: preset.backgroundColor ? 3 : undefined,
                      }}
                    >
                      Aa
                    </span>
                    <span className="style-preset-label">{preset.label}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>
        );
      })()}
    </div>
  );
};

export default PropertiesPanel;
