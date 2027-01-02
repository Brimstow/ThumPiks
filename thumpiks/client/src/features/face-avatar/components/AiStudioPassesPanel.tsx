import React, { useMemo } from 'react';
import {
  AlertTriangle,
  Glasses,
  Loader2,
  RotateCcw,
  SmilePlus,
  Sparkles,
  Sun,
  Wand2,
  X,
} from 'lucide-react';
import { getPhotoExpressionLabel, getSafePhotoUrl } from '../pure/display';
import type {
  ExpressionPackTier,
  FaceAvatarPhotoRecord,
  FaceAvatarRecord,
  PostGenPassType,
  PostGenPolishJobRecord,
} from '../types';

export interface AiStudioPassesPanelProps {
  tier: ExpressionPackTier;
  onTierChange: (tier: ExpressionPackTier) => void;
  hasFaceDetected: boolean;
  needsSingleFaceSelection?: boolean;
  disabled: boolean;
  activeJob: PostGenPolishJobRecord | null;
  isPolling?: boolean;
  resumableJobId?: string | null;
  isStarting?: boolean;
  preserveAlpha?: boolean;
  elapsedSeconds: number;
  hasAiResult: boolean;
  avatars: FaceAvatarRecord[];
  selectedAvatarId: string;
  onSelectAvatarId: (id: string) => void;
  selectedExpressionPhotoId: string | null;
  onSelectExpressionPhotoId: (photoId: string) => void;
  onRunPass: (passType: PostGenPassType) => void;
  onResumePolling?: (jobId: string) => void;
  onCancelPolling: () => void;
  onRevertAiResult: () => void;
}

interface PassCardMeta {
  id: PostGenPassType;
  title: string;
  description: string;
  requiresFace: boolean;
  note?: string;
  icon: React.FC<{ className?: string; 'aria-hidden'?: boolean }>;
}

const PASS_CARDS: ReadonlyArray<PassCardMeta> = [
  {
    id: 'pore_restore',
    title: 'Natural Skin Texture',
    description: 'Restores pores, micro-texture, and crisp hair detail without waxy AI gloss.',
    requiresFace: true,
    icon: Sparkles,
  },
  {
    id: 'relight',
    title: 'Match Scene Lighting',
    description: 'Harmonizes key light, rim glow, and bounce color to the background.',
    requiresFace: false,
    note: 'Relights the full frame — best on text-free plates.',
    icon: Sun,
  },
  {
    id: 'glare_fix',
    title: 'Fix Glasses Glare',
    description: 'Clears harsh monitor and ring-light reflections to reveal natural eyes.',
    requiresFace: true,
    icon: Glasses,
  },
  {
    id: 'expression_swap',
    title: 'Swap Expression',
    description: 'Transfers an expression from your Avatar gallery while keeping scene lighting.',
    requiresFace: true,
    icon: SmilePlus,
  },
];

const TIER_META: Record<
  ExpressionPackTier,
  { label: string; model: string; credits: number }
> = {
  standard: { label: 'Standard', model: 'Seedream 5.5', credits: 10 },
  pro: { label: 'Pro', model: 'Nano Banana 3', credits: 20 },
};

export const AiStudioPassesPanel: React.FC<AiStudioPassesPanelProps> = ({
  tier,
  onTierChange,
  hasFaceDetected,
  needsSingleFaceSelection = false,
  disabled,
  activeJob,
  isPolling = false,
  resumableJobId = null,
  isStarting = false,
  preserveAlpha = false,
  elapsedSeconds,
  hasAiResult,
  avatars,
  selectedAvatarId,
  onSelectAvatarId,
  selectedExpressionPhotoId,
  onSelectExpressionPhotoId,
  onRunPass,
  onResumePolling,
  onCancelPolling,
  onRevertAiResult,
}) => {
  const isRunning =
    isStarting ||
    (isPolling &&
      activeJob !== null &&
      (activeJob.status === 'queued' || activeJob.status === 'processing'));
  const creditCost = TIER_META[tier].credits;

  const selectedAvatar = useMemo(
    () => avatars.find(a => a.id === selectedAvatarId) ?? null,
    [avatars, selectedAvatarId]
  );

  const expressionPhotos: FaceAvatarPhotoRecord[] = useMemo(() => {
    if (!selectedAvatar?.photos) return [];
    const gallery = selectedAvatar.photos.filter(p => p.pool === 'gallery');
    const refs = selectedAvatar.photos.filter(p => p.pool !== 'gallery');
    return [...gallery, ...refs];
  }, [selectedAvatar]);

  return (
    <div className="space-y-4">
      {/* Tier toggle (Standard / Pro, defaults to Pro) */}
      <div className="space-y-1.5">
        <span className="block text-[11px] font-semibold uppercase tracking-wider text-slate-400">
          AI Quality Tier
        </span>
        <div
          role="group"
          aria-label="AI Studio Pass quality tier"
          className="grid grid-cols-2 gap-1.5 p-1 rounded-xl bg-slate-950 border border-slate-800"
        >
          {(['standard', 'pro'] as const).map(option => {
            const meta = TIER_META[option];
            const selected = tier === option;
            return (
              <button
                key={option}
                type="button"
                aria-pressed={selected}
                disabled={isRunning}
                onClick={() => onTierChange(option)}
                className={`px-2.5 py-1.5 rounded-lg text-left transition-colors border disabled:opacity-50 ${
                  selected
                    ? 'bg-indigo-600/25 border-indigo-400/60 text-white'
                    : 'bg-transparent border-transparent text-slate-400 hover:text-slate-200'
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="text-xs font-semibold">{meta.label}</span>
                  <span className="text-[10px] font-semibold text-indigo-300">
                    {meta.credits} cr
                  </span>
                </div>
                <div className="text-[10px] text-slate-400 truncate">
                  {meta.model}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Active job banner */}
      {isRunning && activeJob && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded-xl border border-indigo-500/40 bg-indigo-500/10 px-3 py-2.5 text-xs text-indigo-100"
        >
          <div className="flex items-center gap-2 min-w-0">
            <Loader2
              className="w-4 h-4 animate-spin text-indigo-300 flex-shrink-0"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <div className="font-medium truncate">
                {activeJob.status === 'queued' ? 'Queued…' : 'Refining…'}{' '}
                ({elapsedSeconds}s)
              </div>
              <div className="text-[10px] text-indigo-200/80">
                Credits refund automatically if a pass fails.
              </div>
            </div>
          </div>
          {isPolling && (
            <button
              type="button"
              onClick={onCancelPolling}
              aria-label="Stop waiting for AI pass"
              className="shrink-0 p-1 rounded-lg text-indigo-200 hover:bg-indigo-500/20"
            >
              <X className="w-3.5 h-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      )}

      {/* Revert button when an AI pass output is currently loaded */}
      {hasAiResult && !isRunning && (
        <button
          type="button"
          onClick={onRevertAiResult}
          className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium bg-amber-500/15 hover:bg-amber-500/25 border border-amber-400/40 text-amber-200 transition-colors"
        >
          <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
          Revert AI Pass
        </button>
      )}

      {/* Resume check banner if user stopped waiting or transient poll error paused polling */}
      {!isRunning && resumableJobId && onResumePolling && (
        <div
          role="status"
          className="flex items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-100"
        >
          <span className="truncate">Pass still running on server.</span>
          <button
            type="button"
            onClick={() => onResumePolling(resumableJobId)}
            className="shrink-0 px-2.5 py-1 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-[11px] font-semibold text-amber-100"
          >
            Check Status
          </button>
        </div>
      )}

      {/* 0-face or multi-face target guidance */}
      {!hasFaceDetected ? (
        <div
          role="status"
          className="flex items-start gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200"
        >
          <AlertTriangle
            className="w-3.5 h-3.5 flex-shrink-0 mt-0.5"
            aria-hidden="true"
          />
          <span>
            No face detected — face-crop passes are disabled. Match Scene Lighting still works on the full frame.
          </span>
        </div>
      ) : needsSingleFaceSelection ? (
        <div
          role="status"
          className="flex items-start gap-2 rounded-xl border border-amber-500/35 bg-amber-500/10 px-3 py-2 text-[11px] text-amber-200"
        >
          <AlertTriangle
            className="w-3.5 h-3.5 flex-shrink-0 mt-0.5"
            aria-hidden="true"
          />
          <span>
            Multiple faces detected — select a single face (Face 1, Face 2…) above to target face-crop AI passes.
          </span>
        </div>
      ) : null}

      {/* 4 1-Click Pass Cards */}
      <div className="space-y-2">
        {PASS_CARDS.map(card => {
          const Icon = card.icon;
          const isSwap = card.id === 'expression_swap';
          const needsFaceDisabled =
            card.requiresFace && (!hasFaceDetected || needsSingleFaceSelection);
          const alphaBlocked = card.id === 'relight' && preserveAlpha;
          const missingExprRef = isSwap && !selectedExpressionPhotoId;
          const cardDisabled =
            disabled ||
            isRunning ||
            needsFaceDisabled ||
            alphaBlocked ||
            missingExprRef;

          return (
            <div
              key={card.id}
              className="rounded-xl border border-slate-800 bg-slate-950/70 p-3 space-y-2.5"
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex items-start gap-2 min-w-0">
                  <div className="p-1.5 rounded-lg bg-indigo-500/15 text-indigo-300 flex-shrink-0">
                    <Icon className="w-3.5 h-3.5" aria-hidden={true} />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-100">
                      {card.title}
                    </div>
                    <p className="text-[11px] text-slate-400 leading-snug mt-0.5">
                      {card.description}
                    </p>
                    {card.note && (
                      <p className="text-[10px] text-amber-300/90 mt-1">
                        {alphaBlocked
                          ? 'Unavailable on transparent cutout layers — use on an opaque base plate.'
                          : card.note}
                      </p>
                    )}
                  </div>
                </div>
                <span className="shrink-0 px-1.5 py-0.5 rounded-md text-[10px] font-semibold bg-slate-800 text-slate-300 border border-slate-700">
                  {creditCost} cr
                </span>
              </div>

              {/* Inline expression picker for Swap Expression */}
              {isSwap && (
                <div className="space-y-2 pt-1 border-t border-slate-800/80">
                  {avatars.length === 0 ? (
                    <p className="text-[11px] text-slate-400">
                      Create an avatar in Face Avatars to pick an expression reference.
                    </p>
                  ) : (
                    <>
                      <select
                        aria-label="Avatar for expression swap"
                        value={selectedAvatarId}
                        onChange={e => onSelectAvatarId(e.target.value)}
                        className="w-full px-2 py-1.5 rounded-lg text-[11px] bg-slate-900 border border-slate-700 text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      >
                        {avatars.map(av => (
                          <option key={av.id} value={av.id}>
                            {av.name}
                          </option>
                        ))}
                      </select>
                      {expressionPhotos.length === 0 ? (
                        <p className="text-[11px] text-slate-400">
                          No expression or reference photos saved on this avatar yet.
                        </p>
                      ) : (
                        <div
                          className="grid grid-cols-4 gap-1.5 max-h-36 overflow-y-auto pr-0.5"
                          role="group"
                          aria-label="Expression reference photos"
                        >
                          {expressionPhotos.map(photo => {
                            const url = getSafePhotoUrl(photo);
                            const isSelected =
                              selectedExpressionPhotoId === photo.id;
                            const exprLabel = getPhotoExpressionLabel(photo);
                            return (
                              <button
                                key={photo.id}
                                type="button"
                                aria-pressed={isSelected}
                                title={exprLabel}
                                onClick={() =>
                                  onSelectExpressionPhotoId(photo.id)
                                }
                                className={`relative aspect-square rounded-lg overflow-hidden border transition-all ${
                                  isSelected
                                    ? 'border-indigo-400 ring-2 ring-indigo-500/60'
                                    : 'border-slate-700 hover:border-slate-500'
                                }`}
                              >
                                {url ? (
                                  <img
                                    src={url}
                                    alt={exprLabel}
                                    className="w-full h-full object-cover"
                                  />
                                ) : (
                                  <div className="w-full h-full bg-slate-800 flex items-center justify-center text-[9px] text-slate-400">
                                    {exprLabel}
                                  </div>
                                )}
                                <span className="absolute inset-x-0 bottom-0 bg-black/70 px-0.5 py-0.5 text-[9px] leading-none text-slate-100 truncate">
                                  {exprLabel}
                                </span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              <button
                type="button"
                disabled={cardDisabled}
                onClick={() => onRunPass(card.id)}
                className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-semibold bg-indigo-600/90 hover:bg-indigo-500 text-white transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                <Wand2 className="w-3.5 h-3.5" aria-hidden="true" />
                Run {card.title}
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
};

export default AiStudioPassesPanel;
