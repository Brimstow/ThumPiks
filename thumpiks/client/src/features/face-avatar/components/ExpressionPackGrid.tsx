import React, { useContext, useEffect, useMemo, useRef, useState } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import {
  QueryClient,
  QueryClientContext,
  QueryClientProvider,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  Loader2,
  Lock,
  MoreHorizontal,
  RefreshCw,
  Sparkles,
  Trash2,
  Wand2,
} from 'lucide-react';
import {
  EXPRESSION_LABELS,
  getPhotoExpressionLabel,
  getSafePhotoUrl,
  isReferencePoolPhoto,
} from '../pure/display';
import { getErrorMessage } from '../pure/intake';
import {
  FaceAvatarApiError,
  fetchExpressionPackPricing,
  getExpressionPackJob,
  regenerateExpressionSlot,
  startExpressionPack,
} from '../services/faceAvatarApi';
import {
  CUSTOM_EXPRESSION_MAX_LEN,
  CUSTOM_LABEL_MAX_LEN,
  EXPRESSION_PACK_REACTIONS,
  MAX_GALLERY_PHOTOS_PER_AVATAR,
  type ExpressionPackJobRecord,
  type ExpressionPackReaction,
  type ExpressionPackTier,
  type FaceAvatarPhotoRecord,
} from '../types';

export interface ExpressionJobProgressState {
  running: boolean;
  completed: number;
  total: number;
}

export interface ExpressionPackGridProps {
  avatarId: string;
  photos: ReadonlyArray<FaceAvatarPhotoRecord>;
  hasSourcePhotos: boolean;
  activeReferenceCount?: number;
  onPhotosRefresh: () => void;
  onInspectPhoto?: (photoId: string) => void;
  onOpenBeautyStudio?: (photoId: string) => void;
  onCreateVariant?: (photoId: string) => void;
  onMoveToReference?: (photoId: string) => void;
  onDeletePhoto?: (photoId: string) => void;
  onJobStateChange?: (state: ExpressionJobProgressState) => void;
}

type StudioMode = 'core' | 'custom';
type GalleryFilter = 'all' | ExpressionPackReaction | 'custom';

const POLL_INTERVAL_MS = 1800;

const QUICK_CUSTOM_EXPRESSIONS: ReadonlyArray<{
  label: string;
  prompt: string;
}> = [
  {
    label: 'Mind Blown',
    prompt: 'jaw dropped in amazement, wide bright eyes, hands raised beside head',
  },
  {
    label: 'Side-Eye',
    prompt: 'deadpan sideways glance, slightly narrowed eyes, subtle skeptical smirk',
  },
  {
    label: 'Evil Smirk',
    prompt: 'mischievous knowing grin, raised eyebrow, confident playful gaze',
  },
  {
    label: 'Cringe',
    prompt: 'grimacing wince, squinted eyes, tense raised shoulders reacting awkwardly',
  },
  {
    label: 'Facepalm',
    prompt: 'exasperated disbelief, one hand lightly touching forehead, closed eyes',
  },
  {
    label: 'Pointing',
    prompt: 'excited open smile pointing casually to the side of the frame',
  },
  {
    label: 'Whispering',
    prompt: 'leaning slightly closer, hand cupped near mouth sharing a secret',
  },
];

const ExpressionPackGridInner: React.FC<ExpressionPackGridProps> = ({
  avatarId,
  photos,
  hasSourcePhotos,
  activeReferenceCount,
  onPhotosRefresh,
  onInspectPhoto,
  onOpenBeautyStudio,
  onCreateVariant,
  onMoveToReference,
  onDeletePhoto,
  onJobStateChange,
}) => {
  const queryClient = useQueryClient();
  const [tier, setTier] = useState<ExpressionPackTier>('pro');
  const [mode, setMode] = useState<StudioMode>('core');
  const [selectedReactions, setSelectedReactions] = useState<
    ExpressionPackReaction[]
  >([...EXPRESSION_PACK_REACTIONS]);
  const [customPrompt, setCustomPrompt] = useState('');
  const [customLabel, setCustomLabel] = useState('');
  const [galleryFilter, setGalleryFilter] = useState<GalleryFilter>('all');

  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [isStarting, setIsStarting] = useState(false);
  const [retryingPhotoId, setRetryingPhotoId] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [upgradeRequired, setUpgradeRequired] = useState(false);
  const [isTabHidden, setIsTabHidden] = useState(
    typeof document !== 'undefined' ? document.hidden : false
  );

  const openingDialogRef = useRef(false);

  const canUseRefs =
    activeReferenceCount !== undefined
      ? activeReferenceCount > 0
      : hasSourcePhotos;

  const galleryPhotos = useMemo(() => {
    const filtered = photos.filter(p => !isReferencePoolPhoto(p));
    return [...filtered].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }, [photos]);

  const visibleGalleryPhotos = useMemo(() => {
    if (galleryFilter === 'all') return galleryPhotos;
    return galleryPhotos.filter(p => p.expression === galleryFilter);
  }, [galleryFilter, galleryPhotos]);

  const countByExpression = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of galleryPhotos) {
      map.set(p.expression, (map.get(p.expression) ?? 0) + 1);
    }
    return map;
  }, [galleryPhotos]);

  const pricingQuery = useQuery({
    queryKey: ['face-avatar', 'expression-pack-pricing'],
    queryFn: ({ signal }) => fetchExpressionPackPricing({ signal }),
    staleTime: 5 * 60 * 1000,
  });

  const selectedPricing =
    pricingQuery.data?.find(p => p.tier === tier) ?? null;

  useEffect(() => {
    const handleVisibility = () => {
      const hidden = document.hidden;
      setIsTabHidden(hidden);
      if (!hidden && activeJobId) {
        void queryClient.invalidateQueries({
          queryKey: ['face-avatar', 'expression-job', avatarId, activeJobId],
        });
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [activeJobId, avatarId, queryClient]);

  useEffect(() => {
    setActiveJobId(null);
    setErrorMessage(null);
    setGalleryFilter('all');
  }, [avatarId]);

  const jobQuery = useQuery<ExpressionPackJobRecord>({
    queryKey: ['face-avatar', 'expression-job', avatarId, activeJobId],
    queryFn: ({ signal }) =>
      getExpressionPackJob(avatarId, activeJobId!, { signal }),
    enabled: Boolean(activeJobId),
    refetchInterval: query => {
      if (isTabHidden) return false;
      const status = query.state.data?.status;
      if (!status || status === 'queued' || status === 'processing') {
        return POLL_INTERVAL_MS;
      }
      return false;
    },
  });

  const activeJob = jobQuery.data ?? null;
  const isJobRunning =
    activeJob?.status === 'queued' || activeJob?.status === 'processing';

  useEffect(() => {
    if (!onJobStateChange) return;
    if (!activeJob) {
      onJobStateChange({ running: false, completed: 0, total: 0 });
      return;
    }
    const completed = activeJob.slots.filter(
      s => s.status === 'completed'
    ).length;
    onJobStateChange({
      running: isJobRunning,
      completed,
      total: activeJob.slots.length,
    });
  }, [activeJob, isJobRunning, onJobStateChange]);

  useEffect(() => {
    if (!activeJob) return;
    if (
      activeJob.status === 'completed' ||
      activeJob.status === 'partial' ||
      activeJob.status === 'failed'
    ) {
      onPhotosRefresh();
      void queryClient.invalidateQueries({ queryKey: ['credits'] });
    }
  }, [activeJob?.id, activeJob?.status]);

  const toggleReaction = (reaction: ExpressionPackReaction) => {
    setSelectedReactions(prev =>
      prev.includes(reaction)
        ? prev.filter(r => r !== reaction)
        : [...prev, reaction]
    );
  };

  const slotCount = mode === 'custom' ? 1 : selectedReactions.length;
  const estimatedCredits = selectedPricing
    ? selectedPricing.creditsPerReaction * slotCount
    : null;
  const isAtGalleryCap =
    galleryPhotos.length + Math.max(1, slotCount) >
    MAX_GALLERY_PHOTOS_PER_AVATAR;

  const canGenerate =
    !isStarting &&
    !isJobRunning &&
    canUseRefs &&
    !isAtGalleryCap &&
    (mode === 'custom'
      ? customPrompt.trim().length > 0
      : selectedReactions.length > 0);

  const handleGenerate = async () => {
    if (!canGenerate) return;
    setIsStarting(true);
    setErrorMessage(null);
    setUpgradeRequired(false);
    try {
      const key = `expr-${avatarId}-${Date.now()}`;
      const job =
        mode === 'custom'
          ? await startExpressionPack(
              avatarId,
              {
                tier,
                customPrompt: customPrompt.trim(),
                ...(customLabel.trim().length > 0
                  ? { customLabel: customLabel.trim() }
                  : {}),
              },
              key
            )
          : await startExpressionPack(
              avatarId,
              {
                tier,
                reactions: selectedReactions,
              },
              key
            );
      setActiveJobId(job.id);
      void queryClient.invalidateQueries({ queryKey: ['credits'] });
    } catch (err) {
      if (
        err instanceof FaceAvatarApiError &&
        err.code === 'EXPRESSION_PACK_UPGRADE_REQUIRED'
      ) {
        setUpgradeRequired(true);
      }
      setErrorMessage(
        getErrorMessage(err, 'Failed to start expression generation.')
      );
    } finally {
      setIsStarting(false);
    }
  };

  const handleRegeneratePhoto = async (photo: FaceAvatarPhotoRecord) => {
    if (retryingPhotoId || isJobRunning || !canUseRefs) return;
    setRetryingPhotoId(photo.id);
    setErrorMessage(null);
    setUpgradeRequired(false);
    try {
      const key = `regen-${photo.id}-${Date.now()}`;
      const job = await regenerateExpressionSlot(avatarId, photo.id, tier, key);
      setActiveJobId(job.id);
      void queryClient.invalidateQueries({ queryKey: ['credits'] });
    } catch (err) {
      if (
        err instanceof FaceAvatarApiError &&
        err.code === 'EXPRESSION_PACK_UPGRADE_REQUIRED'
      ) {
        setUpgradeRequired(true);
      }
      setErrorMessage(
        getErrorMessage(
          err,
          `Failed to regenerate ${getPhotoExpressionLabel(photo)}.`
        )
      );
    } finally {
      setRetryingPhotoId(null);
    }
  };

  const ctaLabel = (() => {
    if (isJobRunning) return 'Generating…';
    if (mode === 'custom') {
      return estimatedCredits !== null
        ? `Generate Custom Expression (${estimatedCredits} cr)`
        : 'Generate Custom Expression';
    }
    if (selectedReactions.length === 0) return 'Select at least 1 reaction';
    const noun = selectedReactions.length === 1 ? 'Reaction' : 'Reactions';
    return estimatedCredits !== null
      ? `Generate ${selectedReactions.length} ${noun} (${estimatedCredits} cr)`
      : `Generate ${selectedReactions.length} ${noun}`;
  })();

  return (
    <div className="space-y-4">
      {/* Compact Generator Bar */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-900/60 p-3.5 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div
            role="group"
            aria-label="Expression generation mode"
            className="inline-flex rounded-lg bg-white dark:bg-slate-950/80 border border-slate-300 dark:border-slate-700 p-0.5"
          >
            <button
              type="button"
              aria-pressed={mode === 'core'}
              onClick={() => setMode('core')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors ${
                mode === 'core'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              Core Reactions
            </button>
            <button
              type="button"
              aria-pressed={mode === 'custom'}
              onClick={() => setMode('custom')}
              className={`px-3 py-1.5 rounded-md text-xs font-medium transition-colors inline-flex items-center gap-1.5 ${
                mode === 'custom'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Wand2 className="w-3.5 h-3.5" aria-hidden="true" />
              Custom Expression
            </button>
          </div>

          <div
            role="group"
            aria-label="Expression pack quality tier"
            className="inline-flex rounded-lg bg-white dark:bg-slate-950/80 border border-slate-300 dark:border-slate-700 p-0.5"
          >
            {(['standard', 'pro'] as const).map(option => {
              const info = pricingQuery.data?.find(p => p.tier === option);
              const isSelected = tier === option;
              return (
                <button
                  key={option}
                  type="button"
                  aria-pressed={isSelected}
                  onClick={() => setTier(option)}
                  disabled={isStarting || isJobRunning}
                  className={`px-2.5 py-1.5 rounded-md text-xs font-medium transition-colors disabled:opacity-50 ${
                    isSelected
                      ? 'bg-indigo-600 text-white shadow-sm'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  {option === 'pro' ? 'Pro' : 'Standard'}
                  {info ? ` · ${info.modelLabel}` : ''}
                </button>
              );
            })}
          </div>
        </div>

        {mode === 'core' ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap gap-1.5">
              {EXPRESSION_PACK_REACTIONS.map(reaction => {
                const selected = selectedReactions.includes(reaction);
                return (
                  <button
                    key={reaction}
                    type="button"
                    aria-pressed={selected}
                    disabled={isStarting || isJobRunning}
                    onClick={() => toggleReaction(reaction)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors disabled:opacity-50 ${
                      selected
                        ? 'bg-indigo-600/15 border-indigo-500 text-indigo-700 dark:text-indigo-200'
                        : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:border-slate-400'
                    }`}
                  >
                    {EXPRESSION_LABELS[reaction]}
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-2 text-xs">
              <button
                type="button"
                onClick={() =>
                  setSelectedReactions([...EXPRESSION_PACK_REACTIONS])
                }
                className="text-indigo-600 dark:text-indigo-400 hover:underline font-medium"
              >
                Select All 6
              </button>
              <span className="text-slate-400" aria-hidden="true">
                ·
              </span>
              <button
                type="button"
                onClick={() => setSelectedReactions([])}
                className="text-slate-500 dark:text-slate-400 hover:underline"
              >
                Clear
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-2.5">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <input
                type="text"
                aria-label="Custom expression prompt"
                value={customPrompt}
                onChange={e => setCustomPrompt(e.target.value)}
                maxLength={CUSTOM_EXPRESSION_MAX_LEN}
                placeholder="Describe expression cue (e.g. raised eyebrow, cheeky smirk)"
                className="sm:col-span-2 px-3 py-2 rounded-lg text-xs bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
              <input
                type="text"
                aria-label="Custom expression label"
                value={customLabel}
                onChange={e => setCustomLabel(e.target.value)}
                maxLength={CUSTOM_LABEL_MAX_LEN}
                placeholder="Short badge label (optional)"
                className="px-3 py-2 rounded-lg text-xs bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>

            <div className="flex flex-wrap gap-1.5">
              {QUICK_CUSTOM_EXPRESSIONS.map(chip => (
                <button
                  key={chip.label}
                  type="button"
                  onClick={() => {
                    setCustomPrompt(chip.prompt);
                    setCustomLabel(chip.label);
                  }}
                  className="px-2.5 py-1 rounded-full text-xs font-medium bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-indigo-400 hover:text-indigo-600 dark:hover:text-indigo-300 transition-colors"
                >
                  + {chip.label}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <div className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
            {!canUseRefs
              ? 'Enable at least one active photo in your Reference Pool to generate.'
              : isAtGalleryCap
                ? `Gallery limit reached (${MAX_GALLERY_PHOTOS_PER_AVATAR}). Delete old takes to generate more.`
                : `${galleryPhotos.length} / ${MAX_GALLERY_PHOTOS_PER_AVATAR} saved · New takes append without overwriting.`}
          </div>

          <button
            type="button"
            disabled={!canGenerate}
            onClick={() => {
              void handleGenerate();
            }}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors disabled:opacity-50"
          >
            {isStarting || isJobRunning ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
            )}
            {ctaLabel}
          </button>
        </div>
      </div>

      {upgradeRequired && (
        <div className="flex items-start justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-800 dark:text-amber-200">
          <div className="flex items-start gap-2">
            <Lock className="w-4 h-4 flex-shrink-0 mt-0.5" aria-hidden="true" />
            <span>
              The Expression Studio is available on Starter, Creator Pro, and Ultra Pro plans.
            </span>
          </div>
          <a
            href="/dashboard/pricing"
            className="px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-400 text-slate-950 font-semibold flex-shrink-0"
          >
            Upgrade Plan
          </a>
        </div>
      )}

      {errorMessage && !upgradeRequired && (
        <div
          role="alert"
          className="flex items-center gap-2 rounded-xl border border-red-500/40 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-700 dark:text-red-200"
        >
          <AlertCircle className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
          <span>{errorMessage}</span>
        </div>
      )}

      {activeJob && (
        <div className="space-y-2 rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-3.5 py-2.5 text-xs text-indigo-800 dark:text-indigo-200">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              Status: <strong className="capitalize">{activeJob.status}</strong>
              {activeJob.creditsRefunded > 0
                ? ` · Refunded ${activeJob.creditsRefunded} cr for failed slots`
                : ''}
            </span>
            {activeJob.status === 'completed' && (
              <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-300 font-medium">
                <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                Saved to gallery
              </span>
            )}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {activeJob.slots.map((slot, idx) => (
              <span
                key={`${slot.expression}-${idx}`}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium ${
                  slot.status === 'completed'
                    ? 'bg-emerald-500/20 text-emerald-700 dark:text-emerald-200'
                    : slot.status === 'failed'
                      ? 'bg-red-500/20 text-red-700 dark:text-red-200'
                      : 'bg-indigo-500/20 text-indigo-700 dark:text-indigo-200'
                }`}
              >
                {(slot.status === 'pending' ||
                  slot.status === 'processing') && (
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                )}
                {slot.expression === 'custom'
                  ? slot.customLabel || 'Custom'
                  : EXPRESSION_LABELS[slot.expression]}
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Gallery Filter Bar */}
      {galleryPhotos.length > 0 && (
        <div
          role="group"
          aria-label="Filter expression gallery"
          className="flex items-center gap-1.5 overflow-x-auto pb-0.5 whitespace-nowrap"
        >
          <button
            type="button"
            aria-pressed={galleryFilter === 'all'}
            onClick={() => setGalleryFilter('all')}
            className={`px-3 py-1 rounded-full text-xs font-medium border transition-colors ${
              galleryFilter === 'all'
                ? 'bg-indigo-600 border-indigo-600 text-white'
                : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-slate-400'
            }`}
          >
            All ({galleryPhotos.length})
          </button>
          {[...EXPRESSION_PACK_REACTIONS, 'custom' as const].map(key => {
            const count = countByExpression.get(key) ?? 0;
            if (count === 0) return null;
            return (
              <button
                key={key}
                type="button"
                aria-pressed={galleryFilter === key}
                onClick={() => setGalleryFilter(key)}
                className={`px-3 py-1 rounded-full text-xs font-medium border transition-colors ${
                  galleryFilter === key
                    ? 'bg-indigo-600 border-indigo-600 text-white'
                    : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-600 dark:text-slate-300 hover:border-slate-400'
                }`}
              >
                {EXPRESSION_LABELS[key]} ({count})
              </button>
            );
          })}
        </div>
      )}

      {/* Photo-First Multi-Model Expression Gallery Grid */}
      {visibleGalleryPhotos.length === 0 ? (
        <div className="py-12 text-center rounded-xl border border-dashed border-slate-300 dark:border-slate-700 text-xs text-slate-500 dark:text-slate-400">
          {galleryPhotos.length === 0
            ? 'No generated expressions yet. Pick 1–6 reactions above or prompt a custom expression.'
            : 'No gallery items match the selected filter.'}
        </div>
      ) : (
        <div className="@container/gallery">
          <div className="grid grid-cols-2 @xl/gallery:grid-cols-3 @3xl/gallery:grid-cols-4 @5xl/gallery:grid-cols-5 gap-3 @md/gallery:gap-4">
            {visibleGalleryPhotos.map(photo => {
              const safeUrl = getSafePhotoUrl(photo);
              const label = getPhotoExpressionLabel(photo);
              const isRetrying = retryingPhotoId === photo.id;

              return (
                <div
                  key={photo.id}
                  data-testid="gallery-photo-card"
                  data-photo-id={photo.id}
                  className="relative aspect-square rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-200 dark:bg-slate-900 overflow-hidden group"
                >
                  {/* Full-bleed inspect trigger (sibling to top-right controls) */}
                  <button
                    type="button"
                    aria-label={`Inspect ${label} expression`}
                    onClick={() => onInspectPhoto?.(photo.id)}
                    className="w-full h-full block relative focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-500 cursor-zoom-in"
                  >
                    {safeUrl ? (
                      <img
                        src={safeUrl}
                        alt={`${label} expression`}
                        draggable={false}
                        className="w-full h-full object-cover object-top transition-transform duration-200 group-hover:scale-[1.02]"
                        loading="lazy"
                      />
                    ) : (
                      <span className="text-xs text-slate-500 dark:text-slate-400">
                        Unavailable
                      </span>
                    )}
                    <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/30 to-transparent px-2.5 pb-2 pt-8 text-left">
                      <div className="text-xs font-semibold text-white truncate">
                        {label}
                      </div>
                      {photo.modelLabel && (
                        <div className="text-[11px] text-white/75 truncate">
                          {photo.modelLabel}
                        </div>
                      )}
                    </div>
                  </button>
                  {photo.sourceType === 'photo_variant' && (
                    <span className="pointer-events-none absolute top-2 left-2 px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-600/90 text-white shadow">
                      Variant
                    </span>
                  )}

                  {/* Top-right sibling actions: Hover ✨ Beauty + always-accessible ⋯ menu */}
                  <div className="absolute top-2 right-2 flex items-center gap-1">
                    {onOpenBeautyStudio && (
                      <button
                        type="button"
                        aria-label={`Polish ${label} in Beauty Studio`}
                        title="Open in Beauty Studio"
                        onClick={() => onOpenBeautyStudio(photo.id)}
                        className="min-w-8 min-h-8 [@media(pointer:coarse)]:min-w-11 [@media(pointer:coarse)]:min-h-11 rounded-full bg-black/65 hover:bg-indigo-600 text-white border border-white/15 inline-flex items-center justify-center transition-all opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                      >
                        <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
                      </button>
                    )}

                    <DropdownMenu.Root>
                      <DropdownMenu.Trigger asChild>
                        <button
                          type="button"
                          aria-label={`Actions for ${label}`}
                          className="min-w-8 min-h-8 [@media(pointer:coarse)]:min-w-11 [@media(pointer:coarse)]:min-h-11 rounded-full bg-black/65 hover:bg-black/85 text-white border border-white/15 inline-flex items-center justify-center transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400"
                        >
                          <MoreHorizontal className="w-4 h-4" aria-hidden="true" />
                        </button>
                      </DropdownMenu.Trigger>
                      <DropdownMenu.Portal>
                        <DropdownMenu.Content
                          align="end"
                          sideOffset={6}
                          onCloseAutoFocus={event => {
                            if (openingDialogRef.current) {
                              event.preventDefault();
                              openingDialogRef.current = false;
                            }
                          }}
                          className="z-[60] min-w-[196px] rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-1 shadow-xl text-xs text-slate-800 dark:text-slate-100"
                        >
                          {onMoveToReference && (
                            <DropdownMenu.Item
                              onSelect={() => onMoveToReference(photo.id)}
                              className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer outline-none data-[highlighted]:bg-slate-100 dark:data-[highlighted]:bg-slate-800 text-emerald-700 dark:text-emerald-300 font-medium"
                            >
                              <ArrowUpRight className="w-3.5 h-3.5" aria-hidden="true" />
                              Move to Reference Pool
                            </DropdownMenu.Item>
                          )}

                          {onOpenBeautyStudio && (
                            <DropdownMenu.Item
                              onSelect={() => {
                                openingDialogRef.current = true;
                                onOpenBeautyStudio(photo.id);
                              }}
                              className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer outline-none data-[highlighted]:bg-slate-100 dark:data-[highlighted]:bg-slate-800"
                            >
                              <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
                              Polish in Beauty Studio
                            </DropdownMenu.Item>
                          )}

                          {onCreateVariant && (
                            <DropdownMenu.Item
                              onSelect={() => onCreateVariant(photo.id)}
                              className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer outline-none data-[highlighted]:bg-slate-100 dark:data-[highlighted]:bg-slate-800"
                            >
                              <Wand2 className="w-3.5 h-3.5" aria-hidden="true" />
                              Create Variant…
                            </DropdownMenu.Item>
                          )}

                          {photo.sourceType !== 'photo_variant' && (
                            <DropdownMenu.Item
                              disabled={isJobRunning || isRetrying || !canUseRefs}
                              onSelect={() => {
                                void handleRegeneratePhoto(photo);
                              }}
                              className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer outline-none data-[highlighted]:bg-slate-100 dark:data-[highlighted]:bg-slate-800 data-[disabled]:opacity-40 data-[disabled]:pointer-events-none"
                            >
                              <RefreshCw
                                className={`w-3.5 h-3.5 ${isRetrying ? 'animate-spin' : ''}`}
                                aria-hidden="true"
                              />
                              {selectedPricing
                                ? `Retry take (${selectedPricing.creditsPerReaction} cr)`
                                : 'Retry take'}
                            </DropdownMenu.Item>
                          )}

                          {onDeletePhoto && (
                            <>
                              <DropdownMenu.Separator className="my-1 h-px bg-slate-200 dark:bg-slate-800" />
                              <DropdownMenu.Item
                                onSelect={() => onDeletePhoto(photo.id)}
                                className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer outline-none text-red-600 dark:text-red-400 data-[highlighted]:bg-red-500/10"
                              >
                                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                                Delete take
                              </DropdownMenu.Item>
                            </>
                          )}
                        </DropdownMenu.Content>
                      </DropdownMenu.Portal>
                    </DropdownMenu.Root>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

export const ExpressionPackGrid: React.FC<ExpressionPackGridProps> = props => {
  const existingClient = useContext(QueryClientContext);
  const fallbackClient = useMemo(
    () =>
      existingClient
        ? null
        : new QueryClient({
            defaultOptions: { queries: { retry: false } },
          }),
    [existingClient]
  );

  if (existingClient) {
    return <ExpressionPackGridInner {...props} />;
  }

  return (
    <QueryClientProvider client={fallbackClient!}>
      <ExpressionPackGridInner {...props} />
    </QueryClientProvider>
  );
};
