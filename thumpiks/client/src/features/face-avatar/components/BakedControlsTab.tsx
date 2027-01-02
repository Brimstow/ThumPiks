import React, { useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Eraser,
  Eye,
  EyeOff,
  RotateCcw,
  Sparkles,
  Trash2,
  Undo2,
  Wand2,
} from 'lucide-react';
import {
  resolveLookPreset,
  STUDIO_LOOK_ORDER,
  STUDIO_LOOK_PRESETS,
} from '../pure/presets';
import {
  DEFAULT_SPOT_RADIUS,
  MAX_SPOT_RADIUS,
  MAX_SPOTS_PER_PHOTO,
  MIN_SPOT_RADIUS,
} from '../pure/recipe';
import type {
  BakedBeautyEyesTeethControls,
  BakedBeautyRecipe,
  BakedBeautySculptControls,
  BakedBeautySkinControls,
  StudioLookId,
} from '../types';

export interface BakedControlsTabProps {
  recipe: BakedBeautyRecipe;
  activePhotoSpotCount: number;
  spotHealActive: boolean;
  showSpotPins?: boolean;
  spotBrushRadius: number;
  onSelectLook: (lookId: StudioLookId) => void;
  onMasterIntensityChange: (value: number) => void;
  onSkinChange: <K extends keyof BakedBeautySkinControls>(
    key: K,
    value: BakedBeautySkinControls[K]
  ) => void;
  onEyesTeethChange: <K extends keyof BakedBeautyEyesTeethControls>(
    key: K,
    value: BakedBeautyEyesTeethControls[K]
  ) => void;
  onSculptChange: <K extends keyof BakedBeautySculptControls>(
    key: K,
    value: BakedBeautySculptControls[K]
  ) => void;
  onToggleSpotHeal: () => void;
  onToggleShowSpotPins?: () => void;
  onSpotBrushRadiusChange: (radius: number) => void;
  onUndoSpotHeal: () => void;
  onClearSpotHeals: () => void;
  onResetAll: () => void;
  disabled?: boolean;
  /** Disable face-landmark-gated sliders/looks while keeping Tap-to-Heal usable (e.g. 0 faces on 16:9). */
  faceSlidersDisabled?: boolean;
  /** Disable Eyes & Teeth + Subtle Sculpt when no facial landmarks are detected, while keeping Skin & Polish YCbCr fallback enabled. */
  landmarkControlsDisabled?: boolean;
}

interface StudioSliderProps {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  defaultValue: number;
  onChange: (value: number) => void;
  disabled?: boolean;
  formatValue?: (val: number) => string;
}

const StudioSlider: React.FC<StudioSliderProps> = ({
  id,
  label,
  value,
  min,
  max,
  defaultValue,
  onChange,
  disabled = false,
  formatValue,
}) => {
  const range = Math.max(max - min, 1);
  const clampedValue = Math.min(Math.max(value, min), max);
  const valuePercent = ((clampedValue - min) / range) * 100;
  const tickPercent = ((defaultValue - min) / range) * 100;
  const isBidirectional = min < 0 && max > 0;
  const fillLeft = isBidirectional ? Math.min(50, valuePercent) : 0;
  const fillWidth = isBidirectional
    ? Math.abs(valuePercent - 50)
    : valuePercent;
  const display = formatValue
    ? formatValue(value)
    : isBidirectional && value > 0
      ? `+${Math.round(value)}`
      : `${Math.round(value)}`;

  return (
    <div className="space-y-1 group">
      <div className="flex items-center justify-between gap-2 text-xs">
        <label
          htmlFor={id}
          title="Double-click slider to reset to preset default"
          className="text-slate-200 font-medium cursor-default"
        >
          {label}
        </label>
        <span className="font-mono text-[11px] text-slate-200 bg-slate-800/90 border border-slate-700/80 px-1.5 py-0.5 rounded tabular-nums min-w-[2.5rem] text-right">
          {display}
        </span>
      </div>
      <div className="relative flex items-center h-6">
        {/* Visible full rail */}
        <div
          aria-hidden="true"
          data-testid="studio-slider-rail"
          className="pointer-events-none relative w-full h-1.5 rounded-full bg-slate-700 border border-slate-600/80 overflow-hidden"
        >
          <div
            data-testid="studio-slider-fill"
            className="absolute top-0 bottom-0 bg-indigo-500 rounded-full"
            style={{
              left: `${fillLeft}%`,
              width: `${fillWidth}%`,
            }}
          />
        </div>

        {/* Center zero detent marker for bidirectional sliders */}
        {isBidirectional && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 -translate-y-1/2 w-0.5 h-3.5 bg-slate-300/80 rounded-full"
            style={{ left: 'calc(50% - 1px)' }}
          />
        )}

        {/* Preset default tick marker */}
        <span
          aria-hidden="true"
          title={`Preset default: ${defaultValue}`}
          className="pointer-events-none absolute top-1/2 -translate-y-1/2 w-0.5 h-2.5 bg-indigo-300/90 rounded-full"
          style={{ left: `calc(${tickPercent}% - 1px)` }}
        />

        {/* Compact studio thumb knob (12px) */}
        <span
          aria-hidden="true"
          data-testid="studio-slider-thumb"
          className={`pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2 w-3 h-3 rounded-full bg-white border-2 border-indigo-400 shadow-sm transition-transform group-hover:scale-125 ${
            disabled ? 'opacity-50' : ''
          }`}
          style={{ left: `${valuePercent}%` }}
        />

        {/* Accessible native range input overlay (full hit area) */}
        <input
          id={id}
          type="range"
          min={min}
          max={max}
          step={1}
          value={value}
          disabled={disabled}
          onDoubleClick={() => onChange(defaultValue)}
          onChange={event => onChange(Number(event.target.value))}
          className="absolute inset-0 w-full h-full opacity-0 cursor-pointer disabled:cursor-not-allowed m-0"
        />
      </div>
    </div>
  );
};

interface CollapsibleGroupProps {
  title: string;
  icon: React.FC<{ className?: string }>;
  defaultOpen?: boolean;
  children: React.ReactNode;
}

const CollapsibleGroup: React.FC<CollapsibleGroupProps> = ({
  title,
  icon: Icon,
  defaultOpen = false,
  children,
}) => {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="rounded-xl border border-slate-800 bg-slate-900/60 overflow-hidden">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(prev => !prev)}
        className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-semibold uppercase tracking-wider text-slate-200 hover:bg-slate-800/70 transition-colors"
      >
        <span className="inline-flex items-center gap-2">
          <Icon className="w-3.5 h-3.5 text-indigo-400" aria-hidden="true" />
          {title}
        </span>
        {open ? (
          <ChevronDown className="w-4 h-4 text-slate-400" aria-hidden="true" />
        ) : (
          <ChevronRight className="w-4 h-4 text-slate-400" aria-hidden="true" />
        )}
      </button>
      {open && (
        <div className="px-3.5 pb-3.5 pt-2 space-y-3 border-t border-slate-800/80">
          {children}
        </div>
      )}
    </div>
  );
};

const BRUSH_PRESETS: ReadonlyArray<{ label: string; radius: number }> = [
  { label: 'Micro', radius: Math.max(MIN_SPOT_RADIUS, 0.007) },
  { label: 'Fine', radius: Math.max(MIN_SPOT_RADIUS, 0.014) },
  { label: 'Med', radius: DEFAULT_SPOT_RADIUS },
  { label: 'Wide', radius: Math.min(MAX_SPOT_RADIUS, 0.04) },
];

export const BakedControlsTab: React.FC<BakedControlsTabProps> = ({
  recipe,
  activePhotoSpotCount,
  spotHealActive,
  showSpotPins = false,
  spotBrushRadius,
  onSelectLook,
  onMasterIntensityChange,
  onSkinChange,
  onEyesTeethChange,
  onSculptChange,
  onToggleSpotHeal,
  onToggleShowSpotPins,
  onSpotBrushRadiusChange,
  onUndoSpotHeal,
  onClearSpotHeals,
  onResetAll,
  disabled = false,
  faceSlidersDisabled = false,
  landmarkControlsDisabled = false,
}) => {
  const preset = resolveLookPreset(recipe.lookId);
  const slidersDisabled = disabled || faceSlidersDisabled;
  const landmarkSlidersDisabled = slidersDisabled || landmarkControlsDisabled;

  return (
    <div className="space-y-4">
      {/* Studio Look Presets */}
      <div className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs font-semibold uppercase tracking-wider text-slate-300">
            Studio Looks
          </span>
          <button
            type="button"
            disabled={disabled}
            onClick={onResetAll}
            className="inline-flex items-center gap-1 text-xs font-medium text-slate-400 hover:text-white transition-colors disabled:opacity-50"
          >
            <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
            Reset All
          </button>
        </div>

        <div
          role="group"
          aria-label="Studio look presets"
          className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-2 xl:grid-cols-3 gap-2"
        >
          {STUDIO_LOOK_ORDER.map(lookId => {
            const look = STUDIO_LOOK_PRESETS[lookId];
            const isActive = recipe.lookId === lookId;
            return (
              <button
                key={lookId}
                type="button"
                disabled={slidersDisabled}
                aria-pressed={isActive}
                title={look.description}
                onClick={() => onSelectLook(lookId)}
                className={`px-2.5 py-2 rounded-xl border text-left transition-all disabled:opacity-50 ${
                  isActive
                    ? 'bg-indigo-600/25 border-indigo-400 text-white shadow-sm'
                    : 'bg-slate-900/70 border-slate-700/80 text-slate-300 hover:border-slate-500 hover:text-white'
                }`}
              >
                <div className="text-xs font-semibold leading-tight">
                  {look.label}
                </div>
              </button>
            );
          })}
        </div>

        <p className="text-[11px] text-slate-400">{preset.description}</p>

        <StudioSlider
          id="beauty-master-intensity"
          label="Master Intensity"
          value={recipe.masterIntensity}
          min={0}
          max={100}
          defaultValue={100}
          onChange={onMasterIntensityChange}
          disabled={slidersDisabled}
          formatValue={v => `${Math.round(v)}%`}
        />
      </div>

      {/* Group 1: Skin & Polish + Tap-to-Heal */}
      <CollapsibleGroup title="Skin & Polish" icon={Sparkles} defaultOpen>
        <StudioSlider
          id="beauty-skin-smooth"
          label="Pore-Safe Smooth"
          value={recipe.skin.smooth}
          min={0}
          max={100}
          defaultValue={preset.defaults.skin.smooth}
          onChange={v => onSkinChange('smooth', v)}
          disabled={slidersDisabled}
        />
        <StudioSlider
          id="beauty-skin-clarity"
          label="Skin Texture / Clarity"
          value={recipe.skin.textureClarity}
          min={0}
          max={100}
          defaultValue={preset.defaults.skin.textureClarity}
          onChange={v => onSkinChange('textureClarity', v)}
          disabled={slidersDisabled}
        />
        <StudioSlider
          id="beauty-skin-deshine"
          label="De-Shine / Oil Control"
          value={recipe.skin.deShine}
          min={0}
          max={100}
          defaultValue={preset.defaults.skin.deShine}
          onChange={v => onSkinChange('deShine', v)}
          disabled={slidersDisabled}
        />
        <StudioSlider
          id="beauty-skin-redness"
          label="Redness & Blemish Soften"
          value={recipe.skin.rednessBlemish}
          min={0}
          max={100}
          defaultValue={preset.defaults.skin.rednessBlemish}
          onChange={v => onSkinChange('rednessBlemish', v)}
          disabled={slidersDisabled}
        />
        <StudioSlider
          id="beauty-skin-dark-circles"
          label="Dark Circles"
          value={recipe.skin.darkCircles}
          min={0}
          max={100}
          defaultValue={preset.defaults.skin.darkCircles}
          onChange={v => onSkinChange('darkCircles', v)}
          disabled={landmarkSlidersDisabled}
        />
        <StudioSlider
          id="beauty-skin-nasolabial"
          label="Nasolabial Folds"
          value={recipe.skin.nasolabial}
          min={0}
          max={100}
          defaultValue={preset.defaults.skin.nasolabial}
          onChange={v => onSkinChange('nasolabial', v)}
          disabled={landmarkSlidersDisabled}
        />
        <StudioSlider
          id="beauty-skin-warmth"
          label="Skin Warmth"
          value={recipe.skin.warmth}
          min={-50}
          max={50}
          defaultValue={preset.defaults.skin.warmth}
          onChange={v => onSkinChange('warmth', v)}
          disabled={slidersDisabled}
        />
        <StudioSlider
          id="beauty-skin-radiance"
          label="Radiance"
          value={recipe.skin.radiance}
          min={0}
          max={100}
          defaultValue={preset.defaults.skin.radiance}
          onChange={v => onSkinChange('radiance', v)}
          disabled={slidersDisabled}
        />

        {/* Tap-to-Heal Spot Remover */}
        <div className="pt-2.5 border-t border-slate-800 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              disabled={disabled}
              aria-pressed={spotHealActive}
              onClick={onToggleSpotHeal}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors disabled:opacity-50 ${
                spotHealActive
                  ? 'bg-emerald-500/20 border-emerald-400 text-emerald-200'
                  : 'bg-slate-800 border-slate-700 text-slate-200 hover:bg-slate-700'
              }`}
            >
              <Eraser className="w-3.5 h-3.5" aria-hidden="true" />
              {spotHealActive ? 'Tap-to-Heal ON' : 'Tap-to-Heal Spot'}
            </button>
            <span className="text-[11px] font-mono text-slate-400">
              {activePhotoSpotCount} / {MAX_SPOTS_PER_PHOTO}
            </span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div
              role="group"
              aria-label="Spot heal brush size"
              className="inline-flex rounded-lg border border-slate-700 bg-slate-950/60 p-0.5"
            >
              {BRUSH_PRESETS.map(size => {
                const isSelected =
                  Math.abs(spotBrushRadius - size.radius) < 0.002;
                return (
                  <button
                    key={size.label}
                    type="button"
                    disabled={disabled}
                    aria-pressed={isSelected}
                    onClick={() => onSpotBrushRadiusChange(size.radius)}
                    className={`px-2 py-1 rounded-md text-[11px] font-medium transition-colors ${
                      isSelected
                        ? 'bg-indigo-600 text-white'
                        : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    {size.label}
                  </button>
                );
              })}
            </div>

            <div className="inline-flex items-center gap-1.5">
              {onToggleShowSpotPins && (
                <button
                  type="button"
                  disabled={disabled || activePhotoSpotCount === 0}
                  aria-pressed={showSpotPins}
                  onClick={onToggleShowSpotPins}
                  aria-label="Toggle spot heal pin markers"
                  className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium transition-colors disabled:opacity-40 ${
                    showSpotPins
                      ? 'bg-emerald-600/30 border border-emerald-400/60 text-emerald-200'
                      : 'bg-slate-800 hover:bg-slate-700 text-slate-200'
                  }`}
                >
                  {showSpotPins ? (
                    <Eye className="w-3 h-3" aria-hidden="true" />
                  ) : (
                    <EyeOff className="w-3 h-3" aria-hidden="true" />
                  )}
                  Pins
                </button>
              )}
              <button
                type="button"
                disabled={disabled || activePhotoSpotCount === 0}
                onClick={onUndoSpotHeal}
                aria-label="Undo last spot heal"
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 disabled:opacity-40"
              >
                <Undo2 className="w-3 h-3" aria-hidden="true" />
                Undo
              </button>
              <button
                type="button"
                disabled={disabled || activePhotoSpotCount === 0}
                onClick={onClearSpotHeals}
                aria-label="Clear spot heals for this photo"
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg text-[11px] font-medium bg-slate-800 hover:bg-red-600/80 text-slate-200 disabled:opacity-40"
              >
                <Trash2 className="w-3 h-3" aria-hidden="true" />
                Clear
              </button>
            </div>
          </div>

          {spotHealActive && (
            <p className="text-[11px] text-emerald-300/90">
              Zoom in (2×–4×) above, then click directly on a blemish in the Polished preview to blend it away. Pins fade automatically so you see clean skin; toggle <strong>Pins</strong> to inspect marks.
            </p>
          )}
        </div>
      </CollapsibleGroup>

      {/* Group 2: Eyes & Teeth (no flyawayCleanup, no duplicate highCrown) */}
      <CollapsibleGroup title="Eyes & Teeth" icon={Eye}>
        <StudioSlider
          id="beauty-eye-sparkle"
          label="Eye Sparkle / Catchlight"
          value={recipe.eyesAndTeeth.eyeSparkle}
          min={0}
          max={100}
          defaultValue={preset.defaults.eyesAndTeeth.eyeSparkle}
          onChange={v => onEyesTeethChange('eyeSparkle', v)}
          disabled={landmarkSlidersDisabled}
        />
        <StudioSlider
          id="beauty-eye-brighten"
          label="Eye Brighten"
          value={recipe.eyesAndTeeth.eyeBrighten}
          min={0}
          max={100}
          defaultValue={preset.defaults.eyesAndTeeth.eyeBrighten}
          onChange={v => onEyesTeethChange('eyeBrighten', v)}
          disabled={landmarkSlidersDisabled}
        />
        <StudioSlider
          id="beauty-teeth-whiten"
          label="Teeth Whiten"
          value={recipe.eyesAndTeeth.teethWhiten}
          min={0}
          max={100}
          defaultValue={preset.defaults.eyesAndTeeth.teethWhiten}
          onChange={v => onEyesTeethChange('teethWhiten', v)}
          disabled={landmarkSlidersDisabled}
        />
      </CollapsibleGroup>

      {/* Group 3: Subtle Sculpt (4 background-safe fold-free radial handles) */}
      <CollapsibleGroup title="Subtle Sculpt" icon={Wand2}>
        <p className="text-[11px] text-slate-400">
          Localized radial warps leave studio backgrounds straight. Double-click any slider to reset to 0.
        </p>
        <StudioSlider
          id="beauty-sculpt-jaw"
          label="Jawline Slim"
          value={recipe.sculpt.jawlineSlim}
          min={-50}
          max={50}
          defaultValue={0}
          onChange={v => onSculptChange('jawlineSlim', v)}
          disabled={landmarkSlidersDisabled}
        />
        <StudioSlider
          id="beauty-sculpt-eye"
          label="Eye Alert / Enlarge"
          value={recipe.sculpt.eyeEnlarge}
          min={-50}
          max={50}
          defaultValue={0}
          onChange={v => onSculptChange('eyeEnlarge', v)}
          disabled={landmarkSlidersDisabled}
        />
        <StudioSlider
          id="beauty-sculpt-smile"
          label="Smile Lift"
          value={recipe.sculpt.smileLift}
          min={-50}
          max={50}
          defaultValue={0}
          onChange={v => onSculptChange('smileLift', v)}
          disabled={landmarkSlidersDisabled}
        />
        <StudioSlider
          id="beauty-sculpt-crown"
          label="High Crown"
          value={recipe.sculpt.highCrown}
          min={-50}
          max={50}
          defaultValue={0}
          onChange={v => onSculptChange('highCrown', v)}
          disabled={landmarkSlidersDisabled}
        />
      </CollapsibleGroup>
    </div>
  );
};
