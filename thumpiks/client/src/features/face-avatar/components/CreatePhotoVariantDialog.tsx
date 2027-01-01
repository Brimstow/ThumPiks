import React, { useEffect, useId, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  Loader2,
  Sparkles,
  Wand2,
  X,
} from 'lucide-react';
import { getSafePhotoUrl } from '../pure/display';
import { getErrorMessage } from '../pure/intake';
import {
  createPhotoVariant,
  fetchExpressionPackPricing,
} from '../services/faceAvatarApi';
import type {
  CreatePhotoVariantInput,
  ExpressionPackJobRecord,
  ExpressionPackTier,
  ExpressionPackTierPricing,
  FaceAvatarPhotoRecord,
  HairColorSwatch,
  PhotoPool,
  PhotoVariantPreset,
} from '../types';

export interface CreatePhotoVariantDialogProps {
  open: boolean;
  avatarId: string;
  photo: FaceAvatarPhotoRecord | null;
  onOpenChange: (open: boolean) => void;
  onVariantJobStarted: (job: ExpressionPackJobRecord, label: string) => void;
}

type VariantGroup =
  | 'facial_hair'
  | 'hair_color'
  | 'eyewear'
  | 'remove_piercings'
  | 'custom';

const FACIAL_HAIR_OPTIONS: ReadonlyArray<{
  preset: Extract<
    PhotoVariantPreset,
    'clean_shaven' | 'light_stubble' | 'goatee' | 'full_beard'
  >;
  label: string;
}> = [
  { preset: 'clean_shaven', label: 'Clean-Shaven' },
  { preset: 'light_stubble', label: 'Light Stubble' },
  { preset: 'goatee', label: 'Goatee' },
  { preset: 'full_beard', label: 'Full Beard' },
];

const HAIR_SWATCH_OPTIONS: ReadonlyArray<{
  swatch: HairColorSwatch;
  label: string;
  hex: string;
}> = [
  { swatch: 'blonde', label: 'Blonde', hex: '#d8b46a' },
  { swatch: 'jet_black', label: 'Jet Black', hex: '#1e1f24' },
  { swatch: 'chestnut', label: 'Chestnut', hex: '#6d402a' },
  { swatch: 'copper_red', label: 'Copper', hex: '#b6542d' },
  { swatch: 'silver_gray', label: 'Silver', hex: '#a4aab6' },
  { swatch: 'vivid_blue', label: 'Blue', hex: '#2f6fe8' },
];

const EYEWEAR_OPTIONS: ReadonlyArray<{
  preset: Extract<PhotoVariantPreset, 'remove_glasses' | 'add_glasses'>;
  label: string;
}> = [
  { preset: 'remove_glasses', label: 'Remove Glasses' },
  { preset: 'add_glasses', label: 'Add Glasses' },
];

const MAX_CUSTOM_LEN = 120;

export const CreatePhotoVariantDialog: React.FC<
  CreatePhotoVariantDialogProps
> = ({ open, avatarId, photo, onOpenChange, onVariantJobStarted }) => {
  const [group, setGroup] = useState<VariantGroup>('facial_hair');
  const [facialHairPreset, setFacialHairPreset] = useState<
    'clean_shaven' | 'light_stubble' | 'goatee' | 'full_beard'
  >('clean_shaven');
  const [hairColor, setHairColor] = useState<HairColorSwatch>('copper_red');
  const [eyewearPreset, setEyewearPreset] = useState<
    'remove_glasses' | 'add_glasses'
  >('remove_glasses');
  const [customPrompt, setCustomPrompt] = useState('');
  const [tier, setTier] = useState<ExpressionPackTier>('pro');
  const [targetPool, setTargetPool] = useState<PhotoPool>('gallery');
  const [pricing, setPricing] = useState<ExpressionPackTierPricing[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const customInputId = useId();
  const pendingKeyRef = useRef<{ sig: string; key: string } | null>(null);

  useEffect(() => {
    if (!open) {
      pendingKeyRef.current = null;
      return;
    }
    setError(null);
    setIsSubmitting(false);
    const controller = new AbortController();
    void fetchExpressionPackPricing({ signal: controller.signal })
      .then(list => {
        if (Array.isArray(list) && list.length > 0) {
          setPricing(list);
        }
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [open, photo?.id]);

  if (!photo) return null;

  const previewUrl = getSafePhotoUrl(photo);
  const isAiDerived =
    photo.sourceType === 'expression_pack' ||
    photo.sourceType === 'photo_variant';

  const selectedTierPrice = pricing.find(p => p.tier === tier);
  const creditCost =
    selectedTierPrice && selectedTierPrice.creditsPerReaction > 0
      ? selectedTierPrice.creditsPerReaction
      : tier === 'pro'
        ? 20
        : 10;

  const resolveInput = (): {
    input: CreatePhotoVariantInput;
    label: string;
  } | null => {
    if (group === 'facial_hair') {
      const opt = FACIAL_HAIR_OPTIONS.find(o => o.preset === facialHairPreset);
      return {
        input: { preset: facialHairPreset, tier, targetPool },
        label: opt?.label ?? 'Facial Hair',
      };
    }
    if (group === 'hair_color') {
      const swatch = HAIR_SWATCH_OPTIONS.find(s => s.swatch === hairColor);
      return {
        input: { preset: 'hair_color', hairColor, tier, targetPool },
        label: `${swatch?.label ?? 'Hair'} Hair`,
      };
    }
    if (group === 'eyewear') {
      const opt = EYEWEAR_OPTIONS.find(o => o.preset === eyewearPreset);
      return {
        input: { preset: eyewearPreset, tier, targetPool },
        label: opt?.label ?? 'Eyewear',
      };
    }
    if (group === 'remove_piercings') {
      return {
        input: { preset: 'remove_piercings', tier, targetPool },
        label: 'No Piercings',
      };
    }
    const trimmed = customPrompt.trim();
    if (trimmed.length === 0) return null;
    return {
      input: {
        preset: 'custom',
        customPrompt: trimmed,
        tier,
        targetPool,
      },
      label: trimmed.slice(0, 28),
    };
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    const resolved = resolveInput();
    if (!resolved) {
      setError('Describe the appearance tweak you want to apply.');
      return;
    }

    setIsSubmitting(true);
    setError(null);
    try {
      const sig = JSON.stringify({
        avatarId,
        photoId: photo.id,
        input: resolved.input,
      });
      if (!pendingKeyRef.current || pendingKeyRef.current.sig !== sig) {
        const key =
          typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `var-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        pendingKeyRef.current = { sig, key };
      }
      const idempotencyKey = pendingKeyRef.current.key;
      const job = await createPhotoVariant(
        avatarId,
        photo.id,
        resolved.input,
        idempotencyKey
      );
      pendingKeyRef.current = null;
      onVariantJobStarted(job, resolved.label);
      setCustomPrompt('');
      onOpenChange(false);
    } catch (err) {
      setError(
        getErrorMessage(err, 'Could not start photo variant. Please try again.')
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  const groupChipClass = (active: boolean) =>
    `px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
      active
        ? 'bg-indigo-600 text-white border-indigo-500 shadow-sm'
        : 'bg-slate-900 text-slate-300 border-slate-700 hover:border-slate-500 hover:text-white'
    }`;

  const subChipClass = (active: boolean) =>
    `px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
      active
        ? 'bg-indigo-500/20 text-indigo-100 border-indigo-400'
        : 'bg-slate-900/70 text-slate-300 border-slate-700/80 hover:border-slate-500 hover:text-white'
    }`;

  const canSubmit = group !== 'custom' || customPrompt.trim().length > 0;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[160] bg-black/75 backdrop-blur-sm" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-[160] w-[calc(100vw-2rem)] max-w-lg max-h-[90dvh] flex flex-col -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-slate-700 bg-slate-950 text-slate-100 shadow-2xl overflow-hidden focus:outline-none">
          <form onSubmit={e => void handleSubmit(e)} className="flex flex-col flex-1 min-h-0">
            {/* Header */}
            <div className="shrink-0 flex items-start gap-3 px-5 py-4 border-b border-slate-800 bg-slate-900/80">
              {previewUrl && (
                <img
                  src={previewUrl}
                  alt="Source avatar thumbnail"
                  className="w-12 h-12 rounded-xl object-cover border border-slate-700 flex-shrink-0"
                />
              )}
              <div className="min-w-0 flex-1">
                <Dialog.Title className="flex items-center gap-1.5 text-base font-semibold text-white">
                  <Wand2 className="w-4 h-4 text-indigo-400" aria-hidden="true" />
                  Create Photo Variant
                </Dialog.Title>
                <Dialog.Description className="text-xs text-slate-400 mt-0.5">
                  Non-destructive copy — your original photo stays untouched.
                </Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="Close variant dialog"
                  className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>

            {/* Body */}
            <div className="flex-1 min-h-0 overflow-y-auto p-5 space-y-4">
              {isAiDerived && (
                <p className="text-[11px] text-amber-200/90 bg-amber-500/10 border border-amber-500/25 rounded-lg px-3 py-1.5">
                  Tip: branching from an original uploaded photo keeps identity sharpest.
                </p>
              )}

              {/* 5 Top-level chips */}
              <div className="space-y-2">
                <p className="text-xs font-medium text-slate-300">
                  Choose one focused change
                </p>
                <div className="flex flex-wrap gap-2" role="group" aria-label="Variant category">
                  <button
                    type="button"
                    aria-pressed={group === 'facial_hair'}
                    onClick={() => setGroup('facial_hair')}
                    className={groupChipClass(group === 'facial_hair')}
                  >
                    Facial Hair
                  </button>
                  <button
                    type="button"
                    aria-pressed={group === 'hair_color'}
                    onClick={() => setGroup('hair_color')}
                    className={groupChipClass(group === 'hair_color')}
                  >
                    Hair Color
                  </button>
                  <button
                    type="button"
                    aria-pressed={group === 'eyewear'}
                    onClick={() => setGroup('eyewear')}
                    className={groupChipClass(group === 'eyewear')}
                  >
                    Eyewear
                  </button>
                  <button
                    type="button"
                    aria-pressed={group === 'remove_piercings'}
                    onClick={() => setGroup('remove_piercings')}
                    className={groupChipClass(group === 'remove_piercings')}
                  >
                    Remove Piercings
                  </button>
                  <button
                    type="button"
                    aria-pressed={group === 'custom'}
                    onClick={() => setGroup('custom')}
                    className={groupChipClass(group === 'custom')}
                  >
                    Custom Edit
                  </button>
                </div>
              </div>

              {/* Progressive disclosure sub-controls */}
              {group === 'facial_hair' && (
                <div
                  className="flex flex-wrap gap-2 p-3 rounded-xl bg-slate-900/60 border border-slate-800"
                  role="group"
                  aria-label="Facial hair options"
                >
                  {FACIAL_HAIR_OPTIONS.map(opt => (
                    <button
                      key={opt.preset}
                      type="button"
                      aria-pressed={facialHairPreset === opt.preset}
                      onClick={() => setFacialHairPreset(opt.preset)}
                      className={subChipClass(facialHairPreset === opt.preset)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}

              {group === 'hair_color' && (
                <div
                  className="grid grid-cols-3 gap-2 p-3 rounded-xl bg-slate-900/60 border border-slate-800"
                  role="group"
                  aria-label="Hair color swatches"
                >
                  {HAIR_SWATCH_OPTIONS.map(opt => (
                    <button
                      key={opt.swatch}
                      type="button"
                      aria-pressed={hairColor === opt.swatch}
                      onClick={() => setHairColor(opt.swatch)}
                      className={`inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                        hairColor === opt.swatch
                          ? 'bg-indigo-500/20 text-indigo-100 border-indigo-400'
                          : 'bg-slate-900 text-slate-300 border-slate-700 hover:border-slate-500'
                      }`}
                    >
                      <span
                        aria-hidden="true"
                        className="w-3.5 h-3.5 rounded-full border border-white/25 flex-shrink-0"
                        style={{ backgroundColor: opt.hex }}
                      />
                      <span className="truncate">{opt.label}</span>
                    </button>
                  ))}
                </div>
              )}

              {group === 'eyewear' && (
                <div
                  className="flex flex-wrap gap-2 p-3 rounded-xl bg-slate-900/60 border border-slate-800"
                  role="group"
                  aria-label="Eyewear options"
                >
                  {EYEWEAR_OPTIONS.map(opt => (
                    <button
                      key={opt.preset}
                      type="button"
                      aria-pressed={eyewearPreset === opt.preset}
                      onClick={() => setEyewearPreset(opt.preset)}
                      className={subChipClass(eyewearPreset === opt.preset)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}

              {group === 'custom' && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <label
                      htmlFor={customInputId}
                      className="text-xs font-medium text-slate-300"
                    >
                      Appearance tweak
                    </label>
                    <span className="text-[11px] text-slate-500">
                      {customPrompt.length}/{MAX_CUSTOM_LEN}
                    </span>
                  </div>
                  <input
                    id={customInputId}
                    type="text"
                    value={customPrompt}
                    maxLength={MAX_CUSTOM_LEN}
                    onChange={e => setCustomPrompt(e.target.value)}
                    placeholder="e.g. remove baseball cap, add hoop earrings"
                    className="w-full px-3 py-2 rounded-lg text-xs bg-slate-900 border border-slate-700 text-white placeholder-slate-500 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
              )}

              {/* Destination & Model Tier */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                <div className="space-y-1.5">
                  <p className="text-[11px] font-medium text-slate-400">
                    Save destination
                  </p>
                  <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-slate-900 border border-slate-800">
                    <button
                      type="button"
                      aria-pressed={targetPool === 'gallery'}
                      onClick={() => setTargetPool('gallery')}
                      className={`px-2 py-1.5 rounded-md text-[11px] font-medium transition-colors ${
                        targetPool === 'gallery'
                          ? 'bg-indigo-600 text-white'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      Gallery
                    </button>
                    <button
                      type="button"
                      aria-pressed={targetPool === 'reference'}
                      onClick={() => setTargetPool('reference')}
                      className={`px-2 py-1.5 rounded-md text-[11px] font-medium transition-colors ${
                        targetPool === 'reference'
                          ? 'bg-indigo-600 text-white'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      References
                    </button>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <p className="text-[11px] font-medium text-slate-400">
                    Model quality
                  </p>
                  <div className="grid grid-cols-2 gap-1 p-0.5 rounded-lg bg-slate-900 border border-slate-800">
                    <button
                      type="button"
                      aria-pressed={tier === 'pro'}
                      onClick={() => setTier('pro')}
                      className={`px-2 py-1.5 rounded-md text-[11px] font-medium transition-colors ${
                        tier === 'pro'
                          ? 'bg-indigo-600 text-white'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      Pro · NB3
                    </button>
                    <button
                      type="button"
                      aria-pressed={tier === 'standard'}
                      onClick={() => setTier('standard')}
                      className={`px-2 py-1.5 rounded-md text-[11px] font-medium transition-colors ${
                        tier === 'standard'
                          ? 'bg-indigo-600 text-white'
                          : 'text-slate-400 hover:text-white'
                      }`}
                    >
                      Seedream
                    </button>
                  </div>
                </div>
              </div>

              {error && (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200"
                >
                  <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
                  <span>{error}</span>
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="shrink-0 flex items-center justify-end gap-2 px-5 py-3.5 border-t border-slate-800 bg-slate-900/60">
              <Dialog.Close asChild>
                <button
                  type="button"
                  disabled={isSubmitting}
                  className="px-3.5 py-2 rounded-xl text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 transition-colors"
                >
                  Cancel
                </button>
              </Dialog.Close>
              <button
                type="submit"
                disabled={isSubmitting || !canSubmit}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors disabled:opacity-50"
              >
                {isSubmitting ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                Create Variant · {creditCost} cr
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

export default CreatePhotoVariantDialog;
