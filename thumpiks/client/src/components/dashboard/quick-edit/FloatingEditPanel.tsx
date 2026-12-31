import React, { useState, useRef, useEffect } from 'react';
import { X, ChevronRight } from 'lucide-react';
import Tooltip from '../../ui/Tooltip';
import { THUMBNAIL_FONTS, TEXT_COLOR_PRESETS, TEXT_STYLE_PRESETS } from '../../../constants/text-styles';
import type { TextOverlay } from './types';

interface FloatingEditPanelProps {
  overlay: TextOverlay;
  anchorRef: React.RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onUpdate: (updates: Partial<TextOverlay>) => void;
  onToggleBehindSubject?: () => void;
  isMattingSubject?: boolean;
  savedPosRef: React.MutableRefObject<{ x: number; y: number } | null>;
}

const FloatingEditPanel: React.FC<FloatingEditPanelProps> = ({
  overlay,
  anchorRef: _anchorRef,
  onClose,
  onUpdate,
  onToggleBehindSubject,
  isMattingSubject,
  savedPosRef,
}) => {
  const panelRef = useRef<HTMLDivElement>(null);
  const [isDocked, setIsDocked] = useState(!savedPosRef.current);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(savedPosRef.current);
  const draggingPanel = useRef(false);
  const dragStart = useRef({ mx: 0, my: 0, px: 0, py: 0 });

  // Sync docked state when overlay changes
  useEffect(() => {
    if (savedPosRef.current) {
      setPos(savedPosRef.current);
      setIsDocked(false);
    } else {
      setIsDocked(true);
    }
  }, [overlay.id, savedPosRef]);

  const onMouseDownHeader = (e: React.MouseEvent) => {
    // When docked, compute initial fixed position from the panel element
    if (isDocked && panelRef.current) {
      const rect = panelRef.current.getBoundingClientRect();
      const startPos = { x: rect.left, y: rect.top };
      setPos(startPos);
      setIsDocked(false);
      draggingPanel.current = true;
      dragStart.current = { mx: e.clientX, my: e.clientY, px: startPos.x, py: startPos.y };
      e.preventDefault();
      return;
    }
    if (!pos) return;
    draggingPanel.current = true;
    dragStart.current = { mx: e.clientX, my: e.clientY, px: pos.x, py: pos.y };
    e.preventDefault();
  };

  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      if (!draggingPanel.current) return;
      const dx = e.clientX - dragStart.current.mx;
      const dy = e.clientY - dragStart.current.my;
      const newPos = { x: dragStart.current.px + dx, y: dragStart.current.py + dy };
      setPos(newPos);
    };
    const onUp = () => {
      if (draggingPanel.current && pos) {
        savedPosRef.current = pos;
      }
      draggingPanel.current = false;
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [pos, savedPosRef]);

  const handleDock = () => {
    savedPosRef.current = null;
    setIsDocked(true);
    setPos(null);
  };

  return (
    <div
      ref={panelRef}
      style={isDocked ? {
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        zIndex: 20,
      } : {
        position: 'fixed',
        left: pos?.x ?? 0,
        top: pos?.y ?? 0,
        zIndex: 9999,
        width: 284,
      }}
      className="smart-text-edit-popover bg-gray-800 rounded-xl border border-purple-500/30 shadow-2xl"
    >
      {/* Drag handle header */}
      <div
        onMouseDown={onMouseDownHeader}
        className="flex items-center justify-between px-3 py-2.5 border-b border-gray-700/60
                   cursor-grab active:cursor-grabbing select-none rounded-t-xl
                   bg-gray-750 hover:bg-gray-700/50 transition-colors"
      >
        <div className="flex items-center gap-1.5">
          <span className="text-[10px] text-gray-500">{'\u2807'}</span>
          <span className="text-xs font-medium text-purple-300 uppercase tracking-wider">
            Edit Text
          </span>
        </div>
        <div className="flex items-center gap-1">
          {!isDocked && (
            <Tooltip content="Dock to sidebar">
            <button
              onMouseDown={e => e.stopPropagation()}
              onClick={handleDock}
              className="text-gray-500 hover:text-gray-300 transition-colors p-1 rounded hover:bg-gray-700"
              aria-label="Dock panel to sidebar"
            >
              <ChevronRight className="w-3.5 h-3.5" />
            </button>
            </Tooltip>
          )}
          <Tooltip content="Close panel">
          <button
            onMouseDown={e => e.stopPropagation()}
            onClick={onClose}
            className="text-gray-500 hover:text-gray-300 transition-colors p-1 rounded hover:bg-gray-700"
            aria-label="Close edit panel"
          >
            <X className="w-3.5 h-3.5" />
          </button>
          </Tooltip>
        </div>
      </div>

      <div className="p-3 space-y-2.5">
        {/* Text input */}
        <input
          type="text"
          value={overlay.text}
          onChange={e => onUpdate({ text: e.target.value })}
          className="w-full px-2.5 py-1.5 rounded-lg bg-gray-900 border border-gray-700
                     text-white text-sm focus:outline-none focus:border-purple-500"
        />

        {/* Font picker */}
        <div>
          <span className="text-[10px] text-gray-500 uppercase tracking-wider block mb-1">
            Font
          </span>
          <div className="grid grid-cols-2 gap-1">
            {THUMBNAIL_FONTS.map(f => (
              <button
                key={f.label}
                onClick={() => onUpdate({ fontFamily: f.value })}
                className={`px-2 py-1.5 rounded text-xs text-left truncate transition-all
                  ${
                    overlay.fontFamily === f.value
                      ? 'bg-purple-600 text-white'
                      : 'bg-gray-900 text-gray-400 hover:bg-gray-700 hover:text-white'
                  }`}
                style={{ fontFamily: f.value }}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        {/* Color picker */}
        <div>
          <span className="text-[10px] text-gray-500 uppercase tracking-wider block mb-1">
            Color
          </span>
          <div className="flex items-center gap-1.5 flex-wrap">
            {TEXT_COLOR_PRESETS.map(c => (
              <button
                key={c}
                onClick={() => onUpdate({ color: c })}
                className={`w-6 h-6 rounded-full border-2 transition-all ${
                  overlay.color === c
                    ? 'border-purple-400 scale-110'
                    : 'border-gray-600 hover:border-gray-400'
                }`}
                style={{ backgroundColor: c }}
                aria-label={`Set text color to ${c}`}
                title={c}
              />
            ))}
            <label
              className="relative w-6 h-6 rounded-full border-2 border-dashed border-gray-500 hover:border-gray-300 cursor-pointer flex items-center justify-center transition-colors"
              title="Custom color"
            >
              <span className="text-gray-400 text-[10px] leading-none">+</span>
              <input
                type="color"
                value={overlay.color}
                onChange={e => onUpdate({ color: e.target.value })}
                className="absolute inset-0 opacity-0 cursor-pointer"
                aria-label="Custom text color"
                title="Pick custom color"
              />
            </label>
          </div>
        </div>

        {/* Size slider */}
        <div className="flex items-center gap-2">
          <span className="text-[10px] text-gray-500 w-6">Size</span>
          <input
            type="range"
            min={30}
            max={120}
            value={overlay.fontSize}
            onChange={e => onUpdate({ fontSize: Number(e.target.value) })}
            className="flex-1 accent-purple-500"
            aria-label="Text size"
            title="Text size"
          />
          <span className="text-gray-400 text-[10px] w-6">
            {overlay.fontSize}
          </span>
        </div>

        {/* YouTube Style Presets */}
        <div>
          <span className="text-[10px] text-gray-500 uppercase tracking-wider block mb-1">
            YouTube Presets
          </span>
          <div className="grid grid-cols-3 gap-1">
            {TEXT_STYLE_PRESETS.map(preset => (
              <button
                key={preset.id}
                onClick={() =>
                  onUpdate({
                    fontFamily: preset.fontFamily,
                    fontWeight: String(preset.fontWeight ?? 900),
                    color: preset.fill,
                    textStroke: preset.strokeWidth ? `${preset.strokeWidth}px ${preset.stroke}` : '',
                    textShadow: preset.textShadow,
                    backgroundColor: preset.backgroundColor,
                    letterSpacing: preset.letterSpacing ? `${preset.letterSpacing}px` : '0px',
                    liftShadow: preset.liftShadow ?? false,
                    hardShadow: preset.hardShadow ?? null,
                    outerStroke: preset.outerStroke ?? true,
                  })
                }
                className="px-1.5 py-1 rounded text-[10px] font-bold bg-gray-900 text-gray-200 hover:bg-gray-700 truncate border border-gray-700/60"
                title={preset.label}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>

        {/* Curve & Warp Bending */}
        <div className="space-y-1.5 pt-1 border-t border-gray-700/60">
          <div className="flex items-center gap-2">
            <span className="text-[10px] text-gray-500 w-9">Curve</span>
            <input
              type="range"
              min={-100}
              max={100}
              value={overlay.curve ?? 0}
              onChange={e => onUpdate({ curve: Number(e.target.value), warpType: 'none' })}
              className="flex-1 accent-purple-500"
              aria-label="Text curve"
            />
            <span className="text-gray-400 text-[10px] w-7 text-right">{overlay.curve ?? 0}</span>
          </div>
          <div className="flex items-center gap-1 flex-wrap">
            <span className="text-[10px] text-gray-500 mr-1">Warp:</span>
            {(['none', 'arch', 'wave', 'bulge', 'perspective'] as const).map(w => (
              <button
                key={w}
                onClick={() =>
                  onUpdate({
                    warpType: w,
                    warpIntensity: w === 'none' ? 0 : overlay.warpIntensity || 50,
                    curve: w === 'none' ? overlay.curve : 0,
                  })
                }
                className={`px-1.5 py-0.5 rounded text-[10px] capitalize ${
                  (overlay.warpType ?? 'none') === w
                    ? 'bg-purple-600 text-white'
                    : 'bg-gray-900 text-gray-400 hover:bg-gray-700'
                }`}
              >
                {w === 'perspective' ? 'tilt' : w}
              </button>
            ))}
          </div>
        </div>

        {/* Tilt, Italic, Lift Shadow & Per-Word Accent DNA */}
        <div className="space-y-1.5 pt-1 border-t border-gray-700/60">
          <div className="flex items-center gap-2">
            <span className="text-[10px] text-gray-500 w-9">Tilt</span>
            <input
              type="range"
              min={-15}
              max={15}
              value={overlay.rotation ?? 0}
              onChange={e => onUpdate({ rotation: Number(e.target.value) })}
              className="flex-1 accent-purple-500"
              aria-label="Text tilt angle"
            />
            <span className="text-gray-400 text-[10px] w-7 text-right">
              {overlay.rotation ?? 0}°
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              onClick={() =>
                onUpdate({
                  fontStyle: overlay.fontStyle === 'italic' ? 'normal' : 'italic',
                })
              }
              className={`flex-1 px-2 py-1 rounded text-[10px] font-bold italic transition-colors ${
                overlay.fontStyle === 'italic'
                  ? 'bg-purple-600 text-white'
                  : 'bg-gray-900 text-gray-400 hover:bg-gray-700 hover:text-white'
              }`}
              aria-pressed={overlay.fontStyle === 'italic'}
            >
              Italic
            </button>
            <button
              onClick={() => onUpdate({ liftShadow: !overlay.liftShadow })}
              className={`flex-1 px-2 py-1 rounded text-[10px] font-bold transition-colors ${
                overlay.liftShadow
                  ? 'bg-purple-600 text-white'
                  : 'bg-gray-900 text-gray-400 hover:bg-gray-700 hover:text-white'
              }`}
              aria-pressed={Boolean(overlay.liftShadow)}
            >
              Lift Shadow
            </button>
            <button
              onClick={() => {
                const goldGrad = { top: '#FFF380', bottom: '#F59E0B' };
                const activeRun = overlay.styleRuns?.[0];
                if (activeRun) {
                  const hasGrad = Boolean(activeRun.fillGradient);
                  onUpdate({
                    styleRuns: [
                      {
                        ...activeRun,
                        fillGradient: hasGrad ? undefined : goldGrad,
                        fill: hasGrad ? '#FACC15' : '#FFF380',
                      },
                    ],
                  });
                } else {
                  onUpdate({
                    fillGradient: overlay.fillGradient ? null : goldGrad,
                  });
                }
              }}
              className={`flex-1 px-2 py-1 rounded text-[10px] font-bold transition-colors ${
                overlay.styleRuns?.[0]?.fillGradient || overlay.fillGradient
                  ? 'bg-amber-400 text-gray-950'
                  : 'bg-gray-900 text-amber-300 hover:bg-gray-700 hover:text-amber-200'
              }`}
              aria-pressed={Boolean(
                overlay.styleRuns?.[0]?.fillGradient || overlay.fillGradient
              )}
            >
              Gold Grad
            </button>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              onClick={() =>
                onUpdate({
                  extrude3d: overlay.extrude3d
                    ? null
                    : { depth: 18, dx: 0.55, dy: 0.85 },
                })
              }
              className={`flex-1 px-2 py-1 rounded text-[10px] font-bold transition-colors ${
                overlay.extrude3d
                  ? 'bg-purple-600 text-white'
                  : 'bg-gray-900 text-gray-400 hover:bg-gray-700 hover:text-white'
              }`}
              aria-pressed={Boolean(overlay.extrude3d)}
            >
              3D
            </button>
            <button
              onClick={() =>
                onUpdate({
                  textTransform:
                    overlay.textTransform === 'none' ? 'uppercase' : 'none',
                })
              }
              className={`flex-1 px-2 py-1 rounded text-[10px] font-bold transition-colors ${
                overlay.textTransform === 'none'
                  ? 'bg-purple-600 text-white'
                  : 'bg-gray-900 text-gray-400 hover:bg-gray-700 hover:text-white'
              }`}
              aria-pressed={overlay.textTransform === 'none'}
            >
              Aa
            </button>
            {onToggleBehindSubject && (
              <button
                onClick={onToggleBehindSubject}
                disabled={Boolean(isMattingSubject)}
                className={`flex-1 px-2 py-1 rounded text-[10px] font-bold transition-colors disabled:opacity-50 ${
                  overlay.behindSubject
                    ? 'bg-purple-600 text-white'
                    : 'bg-gray-900 text-gray-400 hover:bg-gray-700 hover:text-white'
                }`}
                aria-pressed={Boolean(overlay.behindSubject)}
                title="Place text behind the foreground subject (0 extra credits)"
              >
                {isMattingSubject ? '...' : 'Behind'}
              </button>
            )}
            <button
              onClick={() =>
                onUpdate({
                  accentDecoration:
                    overlay.accentDecoration === 'brush-underline'
                      ? 'none'
                      : 'brush-underline',
                  accentDecorationColor:
                    overlay.accentDecorationColor || '#10B981',
                })
              }
              className={`flex-1 px-2 py-1 rounded text-[10px] font-bold transition-colors ${
                overlay.accentDecoration === 'brush-underline'
                  ? 'bg-emerald-500 text-gray-950'
                  : 'bg-gray-900 text-emerald-300 hover:bg-gray-700 hover:text-emerald-200'
              }`}
              aria-pressed={overlay.accentDecoration === 'brush-underline'}
              title="Toggle tapered brush underline swoop"
            >
              Swoop
            </button>
            <button
              onClick={() => {
                const isLight = overlay.color.toUpperCase() === '#0A0A0A';
                onUpdate(
                  isLight
                    ? { color: '#FFFFFF', liftShadow: true }
                    : {
                        color: '#0A0A0A',
                        textStroke: '',
                        liftShadow: false,
                        hardShadow: null,
                      }
                );
              }}
              className={`flex-1 px-2 py-1 rounded text-[10px] font-bold transition-colors ${
                overlay.color.toUpperCase() === '#0A0A0A'
                  ? 'bg-slate-100 text-slate-900'
                  : 'bg-gray-900 text-slate-300 hover:bg-gray-700 hover:text-white'
              }`}
              aria-pressed={overlay.color.toUpperCase() === '#0A0A0A'}
              title="Toggle dark ink for light-mode editorial backgrounds"
            >
              Light
            </button>
          </div>
          {(() => {
            const rawText = overlay.text.toUpperCase();
            const wordTokens: Array<{ word: string; start: number; end: number }> = [];
            const re = /\S+/g;
            let match: RegExpExecArray | null = re.exec(rawText);
            while (match !== null) {
              wordTokens.push({
                word: match[0],
                start: match.index,
                end: match.index + match[0].length,
              });
              match = re.exec(rawText);
            }
            if (wordTokens.length === 0) return null;
            const activeRun = overlay.styleRuns?.[0];
            const accentSwatch = activeRun?.fill ?? '#FACC15';
            const hasPill = Boolean(activeRun?.highlightBg);
            return (
              <div className="space-y-1">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] text-gray-500 uppercase tracking-wider">
                    Accent Word
                  </span>
                  {activeRun && (
                    <button
                      onClick={() => onUpdate({ styleRuns: [] })}
                      className="text-[10px] text-gray-400 hover:text-white"
                    >
                      Clear
                    </button>
                  )}
                </div>
                <div className="flex items-center gap-1 flex-wrap">
                  {wordTokens.map(tok => {
                    const isSelected =
                      activeRun &&
                      activeRun.start === tok.start &&
                      activeRun.end === tok.end;
                    return (
                      <button
                        key={`${tok.start}-${tok.end}`}
                        onClick={() =>
                          onUpdate({
                            styleRuns: isSelected
                              ? []
                              : [
                                  {
                                    start: tok.start,
                                    end: tok.end,
                                    fill: hasPill ? '#FFFFFF' : accentSwatch,
                                    ...(hasPill
                                      ? {
                                          highlightBg: '#E11D48',
                                          highlightPadX: 12,
                                          highlightPadY: 6,
                                          highlightRadius: 10,
                                        }
                                      : { fontScale: 1.15 }),
                                  },
                                ],
                          })
                        }
                        className={`px-1.5 py-0.5 rounded text-[10px] font-bold transition-colors ${
                          isSelected
                            ? 'bg-amber-400 text-gray-950'
                            : 'bg-gray-900 text-gray-300 hover:bg-gray-700'
                        }`}
                      >
                        {tok.word}
                      </button>
                    );
                  })}
                  {activeRun && (
                    <button
                      onClick={() =>
                        onUpdate({
                          styleRuns: [
                            {
                              ...activeRun,
                              ...(hasPill
                                ? {
                                    highlightBg: undefined,
                                    highlightPadX: undefined,
                                    highlightPadY: undefined,
                                    highlightRadius: undefined,
                                    fill: '#FACC15',
                                    fontScale: 1.15,
                                  }
                                : {
                                    fill: '#FFFFFF',
                                    strokeColor: '#0A0A0A',
                                    highlightBg: '#E11D48',
                                    highlightPadX: 12,
                                    highlightPadY: 6,
                                    highlightRadius: 10,
                                  }),
                            },
                          ],
                        })
                      }
                      className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                        hasPill
                          ? 'bg-rose-600 text-white'
                          : 'bg-gray-900 text-rose-300 border border-rose-500/40 hover:bg-gray-700'
                      }`}
                    >
                      Pill
                    </button>
                  )}
                </div>
              </div>
            );
          })()}
        </div>

        {/* Banner toggle */}
        <div className="flex items-center justify-between">
          <span className="text-[10px] text-gray-500 uppercase">
            Background banner
          </span>
          <button
            onClick={() =>
              onUpdate({
                backgroundColor: overlay.backgroundColor
                  ? ''
                  : 'rgba(0,0,0,0.6)',
              })
            }
            aria-label="Toggle background banner"
            title="Toggle background banner"
            className={`w-9 h-5 rounded-full transition-colors relative
              ${overlay.backgroundColor ? 'bg-purple-600' : 'bg-gray-700'}`}
          >
            <span
              className={`absolute top-0.5 w-4 h-4 rounded-full bg-white transition-transform
                ${overlay.backgroundColor ? 'left-[18px]' : 'left-0.5'}`}
            />
          </button>
        </div>
      </div>
    </div>
  );
};

export default FloatingEditPanel;
