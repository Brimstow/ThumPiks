import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import * as Popover from '@radix-ui/react-popover';
import * as Tabs from '@radix-ui/react-tabs';
import { DragDropProvider } from '@dnd-kit/react';
import { isSortable, useSortable } from '@dnd-kit/react/sortable';
import {
  AlertCircle,
  ArrowLeftRight,
  ChevronDown,
  Eye,
  EyeOff,
  GripVertical,
  Loader2,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  Star,
  Trash2,
  UserCircle,
  Wand2,
  X,
} from 'lucide-react';
import {
  AVATAR_ANGLE_LABELS,
  EXPRESSION_LABELS,
  formatPhotoCount,
  FRAMING_PRESET_LABELS,
  getSafeAvatarPreviewUrl,
  getSafePhotoUrl,
  isPhotoActiveForGeneration,
  isReferencePoolPhoto,
  normalizeTraitMode,
} from '../pure/display';
import { getErrorMessage, isAbortError } from '../pure/intake';
import {
  createFaceAvatar,
  deleteAvatarPhoto,
  deleteFaceAvatar,
  FaceAvatarApiError,
  getExpressionPackJob,
  listFaceAvatars,
  reorderAvatarPhotos,
  updateAvatarPhoto,
  updateFaceAvatar,
} from '../services/faceAvatarApi';
import {
  FRAMING_PRESETS,
  TRAIT_MODES,
  type FaceAvatarPhotoRecord,
  type FaceAvatarRecord,
  type FramingPreset,
  type PreserveTraits,
  type TraitMode,
  type UpdateAvatarPhotoInput,
  type UpdateFaceAvatarInput,
} from '../types';
import { AvatarIntakePanel } from './AvatarIntakePanel';
import { AvatarAngleGuide } from './AvatarAngleGuide';
import { AvatarEditorModal } from './AvatarEditorModal';
import { AvatarPhotoLightbox } from './AvatarPhotoLightbox';
import { CreatePhotoVariantDialog } from './CreatePhotoVariantDialog';
import {
  ExpressionPackGrid,
  type ExpressionJobProgressState,
} from './ExpressionPackGrid';

const MAX_AVATAR_NAME_LENGTH = 60;
const GENEROUS_PHOTO_CAP = 20;

const PRESERVE_TRAIT_OPTIONS: ReadonlyArray<{
  key: keyof PreserveTraits;
  label: string;
}> = [
  { key: 'keepFacialHair', label: 'Facial hair' },
  { key: 'keepGlasses', label: 'Glasses' },
  { key: 'keepPiercings', label: 'Piercings' },
  { key: 'keepFreckles', label: 'Freckles' },
  { key: 'keepTattoos', label: 'Tattoos' },
  { key: 'keepNaturalAge', label: 'Natural age' },
];

const TRAIT_MODE_LABELS: Readonly<Record<TraitMode, string>> = {
  auto: 'Auto',
  keep: 'Keep',
  remove: 'Remove',
};

interface SortableAvatarPhotoCardProps {
  avatarId: string;
  avatarName: string;
  photo: FaceAvatarPhotoRecord;
  index: number;
  totalPhotos: number;
  isPhotoBusy: boolean;
  onInspect: (photoId: string) => void;
  onBeautyStudio: (photoId: string) => void;
  onCreateVariant: (photoId: string) => void;
  onRegisterInspectTrigger: (
    photoId: string,
    node: HTMLButtonElement | null
  ) => void;
  onUpdatePhoto: (
    avatarId: string,
    photoId: string,
    patch: UpdateAvatarPhotoInput
  ) => void;
  onDeletePhoto: (avatarId: string, photoId: string) => void;
}

const SortableAvatarPhotoCard: React.FC<SortableAvatarPhotoCardProps> = ({
  avatarId,
  avatarName,
  photo,
  index,
  totalPhotos,
  isPhotoBusy,
  onInspect,
  onBeautyStudio,
  onCreateVariant,
  onRegisterInspectTrigger,
  onUpdatePhoto,
  onDeletePhoto,
}) => {
  const isDragDisabled = isPhotoBusy || totalPhotos <= 1;
  const { ref, handleRef, isDragSource } = useSortable({
    id: photo.id,
    index,
    disabled: isDragDisabled,
  });
  const openingDialogRef = useRef(false);
  const safeUrl = getSafePhotoUrl(photo);
  const isActive = isPhotoActiveForGeneration(photo);

  return (
    <div
      ref={ref}
      data-testid="avatar-photo-card"
      data-photo-id={photo.id}
      data-active-ref={isActive ? 'true' : 'false'}
      className={`relative aspect-square rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-200 dark:bg-slate-900 overflow-hidden group transition-shadow ${
        isDragSource ? 'opacity-60 ring-2 ring-indigo-500 shadow-lg' : ''
      }`}
    >
      {/* Full-bleed inspect trigger (sibling to corner controls — never nested) */}
      <button
        ref={node => onRegisterInspectTrigger(photo.id, node)}
        type="button"
        aria-label={`Inspect ${avatarName} photo (${AVATAR_ANGLE_LABELS[photo.angle]})`}
        onClick={() => onInspect(photo.id)}
        className={`w-full h-full block relative focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-500 cursor-zoom-in transition-all ${
          !isActive ? 'opacity-50 grayscale-[35%]' : ''
        }`}
      >
        {safeUrl ? (
          <img
            src={safeUrl}
            alt={`${avatarName} (${AVATAR_ANGLE_LABELS[photo.angle]})`}
            draggable={false}
            className="w-full h-full object-cover object-top transition-transform duration-200 group-hover:scale-[1.02]"
            loading="lazy"
          />
        ) : (
          <span className="w-full h-full flex items-center justify-center">
            <UserCircle
              className="w-12 h-12 text-slate-400 dark:text-slate-600"
              aria-hidden="true"
            />
          </span>
        )}
        <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/30 to-transparent px-2.5 pb-2 pt-8 text-left">
          <span className="text-xs font-medium text-white truncate block">
            {`${AVATAR_ANGLE_LABELS[photo.angle]} · ${EXPRESSION_LABELS[photo.expression]}`}
          </span>
        </div>
      </button>

      {/* Top-left sibling controls: drag grip + compact Primary / Active / Muted pill + AI tag */}
      <div className="pointer-events-none absolute top-2 left-2 right-20 flex flex-wrap items-center gap-1">
        <button
          ref={handleRef}
          type="button"
          disabled={isDragDisabled}
          aria-label={`Drag to reorder ${avatarName} photo ${index + 1}`}
          title={
            totalPhotos <= 1
              ? 'Add another photo to reorder'
              : 'Drag to reorder'
          }
          className="pointer-events-auto min-w-7 min-h-7 [@media(pointer:coarse)]:min-w-9 [@media(pointer:coarse)]:min-h-9 rounded-full bg-black/60 hover:bg-indigo-600 text-white inline-flex items-center justify-center cursor-grab active:cursor-grabbing transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
        >
          <GripVertical className="w-3.5 h-3.5" aria-hidden="true" />
        </button>

        {photo.isPrimary ? (
          <span className="px-2 py-0.5 rounded-full text-xs font-semibold bg-indigo-600 text-white shadow">
            Primary
          </span>
        ) : (
          <button
            type="button"
            disabled={isPhotoBusy}
            aria-pressed={isActive}
            onClick={() =>
              onUpdatePhoto(avatarId, photo.id, {
                isActiveReference: !isActive,
              })
            }
            className={`pointer-events-auto inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium border backdrop-blur-sm transition-colors disabled:opacity-50 ${
              isActive
                ? 'bg-black/65 border-emerald-400/50 text-emerald-200 hover:bg-black/80'
                : 'bg-black/75 border-amber-300/50 text-amber-200 hover:bg-black/90'
            }`}
          >
            {isActive ? (
              <Eye className="w-3 h-3" aria-hidden="true" />
            ) : (
              <EyeOff className="w-3 h-3" aria-hidden="true" />
            )}
            <span>{isActive ? 'Active' : 'Muted'}</span>
          </button>
        )}

        {photo.sourceType === 'expression_pack' && (
          <span className="px-1.5 py-0.5 rounded-full text-[11px] font-semibold bg-violet-600/90 text-white shadow">
            AI
          </span>
        )}
      </div>

      {/* Top-right sibling actions: Hover ✨ Beauty + always-visible ⋯ menu */}
      <div className="absolute top-2 right-2 flex items-center gap-1">
        <button
          type="button"
          disabled={isPhotoBusy}
          aria-label="Polish in Beauty Studio"
          title="Open in Beauty Studio"
          onClick={() => onBeautyStudio(photo.id)}
          className="min-w-8 min-h-8 [@media(pointer:coarse)]:min-w-11 [@media(pointer:coarse)]:min-h-11 rounded-full bg-black/65 hover:bg-indigo-600 text-white border border-white/15 inline-flex items-center justify-center transition-all opacity-100 [@media(hover:hover)]:opacity-0 [@media(hover:hover)]:group-hover:opacity-100 [@media(hover:hover)]:group-focus-within:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:opacity-40"
        >
          <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
        </button>

        <DropdownMenu.Root>
          <DropdownMenu.Trigger asChild>
            <button
              type="button"
              disabled={isPhotoBusy}
              aria-label="Photo actions"
              className="min-w-8 min-h-8 [@media(pointer:coarse)]:min-w-11 [@media(pointer:coarse)]:min-h-11 rounded-full bg-black/65 hover:bg-black/85 text-white border border-white/15 inline-flex items-center justify-center transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:opacity-40"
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
              className="z-[60] min-w-[208px] rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-1 shadow-xl text-xs text-slate-800 dark:text-slate-100"
            >
              {!photo.isPrimary && (
                <DropdownMenu.Item
                  onSelect={() =>
                    onUpdatePhoto(avatarId, photo.id, { isPrimary: true })
                  }
                  className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer outline-none data-[highlighted]:bg-slate-100 dark:data-[highlighted]:bg-slate-800"
                >
                  <Star className="w-3.5 h-3.5 text-amber-500" aria-hidden="true" />
                  Set as Primary
                </DropdownMenu.Item>
              )}

              <DropdownMenu.Item
                onSelect={() =>
                  onUpdatePhoto(avatarId, photo.id, {
                    isActiveReference: !isActive,
                  })
                }
                className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer outline-none data-[highlighted]:bg-slate-100 dark:data-[highlighted]:bg-slate-800"
              >
                {isActive ? (
                  <EyeOff className="w-3.5 h-3.5" aria-hidden="true" />
                ) : (
                  <Eye className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                {isActive ? 'Mute in generation' : 'Activate in generation'}
              </DropdownMenu.Item>

              <DropdownMenu.Item
                onSelect={() => {
                  openingDialogRef.current = true;
                  onBeautyStudio(photo.id);
                }}
                className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer outline-none data-[highlighted]:bg-slate-100 dark:data-[highlighted]:bg-slate-800"
              >
                <Sparkles className="w-3.5 h-3.5" aria-hidden="true" />
                Polish in Beauty Studio
              </DropdownMenu.Item>

              <DropdownMenu.Item
                onSelect={() => {
                  openingDialogRef.current = true;
                  onCreateVariant(photo.id);
                }}
                className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer outline-none data-[highlighted]:bg-slate-100 dark:data-[highlighted]:bg-slate-800"
              >
                <Wand2 className="w-3.5 h-3.5" aria-hidden="true" />
                Create Variant…
              </DropdownMenu.Item>

              <DropdownMenu.Item
                onSelect={() =>
                  onUpdatePhoto(avatarId, photo.id, { pool: 'gallery' })
                }
                className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer outline-none data-[highlighted]:bg-slate-100 dark:data-[highlighted]:bg-slate-800"
              >
                <ArrowLeftRight className="w-3.5 h-3.5" aria-hidden="true" />
                Move to Expression Gallery
              </DropdownMenu.Item>

              <DropdownMenu.Item
                onSelect={() => {
                  openingDialogRef.current = true;
                  onInspect(photo.id);
                }}
                className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer outline-none data-[highlighted]:bg-slate-100 dark:data-[highlighted]:bg-slate-800"
              >
                <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                Edit angle &amp; expression
              </DropdownMenu.Item>

              <DropdownMenu.Separator className="my-1 h-px bg-slate-200 dark:bg-slate-800" />

              <DropdownMenu.Item
                onSelect={() => onDeletePhoto(avatarId, photo.id)}
                className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer outline-none text-red-600 dark:text-red-400 data-[highlighted]:bg-red-500/10"
              >
                <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                Delete photo
              </DropdownMenu.Item>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      </div>
    </div>
  );
};

export const AvatarsPage: React.FC = () => {
  const [avatars, setAvatars] = useState<FaceAvatarRecord[]>([]);
  const [selectedAvatarId, setSelectedAvatarId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<'references' | 'expressions'>(
    'references'
  );
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [newAvatarName, setNewAvatarName] = useState('');
  const [isCreating, setIsCreating] = useState(false);
  const [createDialogOpen, setCreateDialogOpen] = useState(false);

  const [editName, setEditName] = useState('');
  const [renameDialogOpen, setRenameDialogOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [addPhotosDialogOpen, setAddPhotosDialogOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);

  const [, setSavingSettingsCount] = useState(0);
  const [isDeletingAvatar, setIsDeletingAvatar] = useState(false);
  const [busyPhotoIds, setBusyPhotoIds] = useState<Record<string, boolean>>({});
  const [lightboxPhotoId, setLightboxPhotoId] = useState<string | null>(null);
  const [beautyStudioPhotoId, setBeautyStudioPhotoId] = useState<string | null>(
    null
  );
  const [variantSourcePhotoId, setVariantSourcePhotoId] = useState<
    string | null
  >(null);
  const [activeVariantJob, setActiveVariantJob] = useState<{
    jobId: string;
    avatarId: string;
    label: string;
  } | null>(null);
  const [variantStatusNotice, setVariantStatusNotice] = useState<string | null>(
    null
  );
  const [isSortingPhotos, setIsSortingPhotos] = useState(false);
  const [exprJobState, setExprJobState] = useState<ExpressionJobProgressState>({
    running: false,
    completed: 0,
    total: 0,
  });

  const newAvatarInputId = useId();
  const editNameInputId = useId();
  const framingSelectId = useId();

  const mountedRef = useRef(true);
  const openingAvatarDialogRef = useRef(false);
  const fetchSeqRef = useRef(0);
  const fetchAbortRef = useRef<AbortController | null>(null);
  const settingsSeqByAvatarRef = useRef<Map<string, number>>(new Map());
  const reorderChainByAvatarRef = useRef<Map<string, Promise<void>>>(new Map());
  const reorderSeqByAvatarRef = useRef<Map<string, number>>(new Map());
  const busyPhotoIdsRef = useRef<Set<string>>(new Set());
  const avatarsRef = useRef<FaceAvatarRecord[]>(avatars);
  avatarsRef.current = avatars;
  const photoTriggerRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const invalidatePendingFetch = useCallback(() => {
    fetchSeqRef.current += 1;
    if (fetchAbortRef.current) {
      fetchAbortRef.current.abort();
      fetchAbortRef.current = null;
      if (mountedRef.current) {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    }
  }, []);

  const loadAvatars = useCallback(
    async (opts?: { isRefresh?: boolean; preserveError?: boolean }) => {
      if (fetchAbortRef.current) {
        fetchAbortRef.current.abort();
        fetchAbortRef.current = null;
      }

      const controller = new AbortController();
      fetchAbortRef.current = controller;
      const seq = fetchSeqRef.current + 1;
      fetchSeqRef.current = seq;

      if (opts?.isRefresh) {
        setIsRefreshing(true);
      } else {
        setIsLoading(true);
      }
      if (!opts?.preserveError) {
        setErrorMessage(null);
      }

      try {
        const list = await listFaceAvatars({ signal: controller.signal });
        if (!mountedRef.current || seq !== fetchSeqRef.current) {
          return;
        }
        if (!Array.isArray(list)) {
          return;
        }

        setAvatars(list);
      } catch (err) {
        if (
          isAbortError(err) ||
          !mountedRef.current ||
          seq !== fetchSeqRef.current
        ) {
          return;
        }
        setErrorMessage(
          getErrorMessage(err, 'Failed to load face avatars. Please try again.')
        );
      } finally {
        if (fetchAbortRef.current === controller) {
          fetchAbortRef.current = null;
        }
        if (mountedRef.current && seq === fetchSeqRef.current) {
          setIsLoading(false);
          setIsRefreshing(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    mountedRef.current = true;
    void loadAvatars();
    return () => {
      mountedRef.current = false;
      fetchSeqRef.current += 1;
      if (fetchAbortRef.current) {
        fetchAbortRef.current.abort();
        fetchAbortRef.current = null;
      }
    };
  }, [loadAvatars]);

  const selectedAvatar = useMemo(() => {
    if (avatars.length === 0) return null;
    if (selectedAvatarId) {
      const exact = avatars.find(avatar => avatar.id === selectedAvatarId);
      if (exact) return exact;
    }
    return avatars.find(avatar => avatar.isDefault) ?? avatars[0];
  }, [avatars, selectedAvatarId]);

  useEffect(() => {
    const resolvedId = selectedAvatar?.id ?? null;
    if (resolvedId !== selectedAvatarId) {
      setSelectedAvatarId(resolvedId);
    }
  }, [selectedAvatar?.id, selectedAvatarId]);

  useEffect(() => {
    if (!activeVariantJob) return;
    let cancelled = false;
    const controller = new AbortController();

    const poll = async () => {
      try {
        const job = await getExpressionPackJob(
          activeVariantJob.avatarId,
          activeVariantJob.jobId,
          { signal: controller.signal }
        );
        if (cancelled) return;
        if (
          job.status === 'completed' ||
          job.status === 'partial' ||
          job.status === 'failed'
        ) {
          setActiveVariantJob(null);
          if (job.status === 'failed') {
            const firstErr =
              job.slots[0]?.error ||
              'Variant generation failed — credits refunded.';
            setVariantStatusNotice(firstErr);
          } else {
            setVariantStatusNotice(
              `Variant "${activeVariantJob.label}" is ready!`
            );
            void loadAvatars({ isRefresh: true, preserveError: true });
          }
        }
      } catch {
        // Ignore transient poll errors; retry on next tick
      }
    };

    const timer = window.setInterval(() => {
      void poll();
    }, 1800);
    return () => {
      cancelled = true;
      controller.abort();
      window.clearInterval(timer);
    };
  }, [activeVariantJob, loadAvatars]);

  const variantSourcePhoto = useMemo(
    () =>
      variantSourcePhotoId && selectedAvatar
        ? (selectedAvatar.photos.find(p => p.id === variantSourcePhotoId) ??
          null)
        : null,
    [variantSourcePhotoId, selectedAvatar]
  );

  const handleOpenVariantDialog = useCallback((photoId: string) => {
    setVariantStatusNotice(null);
    setVariantSourcePhotoId(photoId);
  }, []);

  useEffect(() => {
    setEditName(selectedAvatar?.name ?? '');
    setDeleteDialogOpen(false);
  }, [selectedAvatar?.id, selectedAvatar?.name]);

  useEffect(() => {
    setLightboxPhotoId(null);
    setBeautyStudioPhotoId(null);
    setIsSortingPhotos(false);
    setAppearanceOpen(false);
  }, [selectedAvatar?.id]);

  const registerInspectTrigger = useCallback(
    (photoId: string, node: HTMLButtonElement | null) => {
      if (node) {
        photoTriggerRefs.current.set(photoId, node);
      } else {
        photoTriggerRefs.current.delete(photoId);
      }
    },
    []
  );

  const referencePhotos = useMemo(
    () =>
      selectedAvatar ? selectedAvatar.photos.filter(isReferencePoolPhoto) : [],
    [selectedAvatar]
  );

  const galleryPhotos = useMemo(
    () =>
      selectedAvatar
        ? selectedAvatar.photos.filter(p => !isReferencePoolPhoto(p))
        : [],
    [selectedAvatar]
  );

  const activeReferenceCount = useMemo(
    () => referencePhotos.filter(isPhotoActiveForGeneration).length,
    [referencePhotos]
  );

  const remainingRefSlots = Math.max(
    0,
    GENEROUS_PHOTO_CAP - referencePhotos.length
  );

  const activeTraitOverrides = useMemo(() => {
    if (!selectedAvatar) return [];
    return PRESERVE_TRAIT_OPTIONS.map(opt => ({
      ...opt,
      mode: normalizeTraitMode(selectedAvatar.preserveTraitsJson?.[opt.key]),
    })).filter(item => item.mode !== 'auto');
  }, [selectedAvatar]);

  const lightboxPhotos = useMemo(() => {
    if (!lightboxPhotoId || !selectedAvatar) return [];
    const target = selectedAvatar.photos.find(p => p.id === lightboxPhotoId);
    if (!target) return [];
    return isReferencePoolPhoto(target) ? referencePhotos : galleryPhotos;
  }, [lightboxPhotoId, selectedAvatar, referencePhotos, galleryPhotos]);

  const lightboxIndex = useMemo(() => {
    if (!lightboxPhotoId || lightboxPhotos.length === 0) return -1;
    return lightboxPhotos.findIndex(photo => photo.id === lightboxPhotoId);
  }, [lightboxPhotoId, lightboxPhotos]);

  useEffect(() => {
    if (lightboxPhotoId !== null && lightboxIndex === -1) {
      setLightboxPhotoId(null);
    }
  }, [lightboxPhotoId, lightboxIndex]);

  const handleLightboxCloseRestoreFocus = useCallback(
    (photoId: string | null) => {
      if (!photoId) return;
      const trigger = photoTriggerRefs.current.get(photoId);
      if (trigger?.isConnected) {
        trigger.focus();
      }
    },
    []
  );

  const applyUpdatedAvatarSettings = useCallback(
    (updated: FaceAvatarRecord) => {
      invalidatePendingFetch();
      setAvatars(prev =>
        prev.map(item => {
          if (item.id === updated.id) {
            return {
              ...item,
              name: updated.name,
              isDefault: updated.isDefault,
              framingPreset: updated.framingPreset,
              preserveTraitsJson: updated.preserveTraitsJson,
              bakedRecipeJson: updated.bakedRecipeJson,
              updatedAt: updated.updatedAt,
            };
          }
          if (updated.isDefault && item.isDefault) {
            return { ...item, isDefault: false };
          }
          return item;
        })
      );
    },
    [invalidatePendingFetch]
  );

  const handleCreateAvatar = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = newAvatarName.trim();
    if (!trimmed || trimmed.length > MAX_AVATAR_NAME_LENGTH || isCreating) {
      return;
    }

    invalidatePendingFetch();
    setIsCreating(true);
    setErrorMessage(null);
    try {
      const created = await createFaceAvatar({ name: trimmed });
      if (!mountedRef.current) return;
      invalidatePendingFetch();
      setAvatars(prev => {
        const normalizedPrev = created.isDefault
          ? prev.map(item =>
              item.isDefault ? { ...item, isDefault: false } : item
            )
          : prev;
        return [...normalizedPrev, created];
      });
      setSelectedAvatarId(created.id);
      setNewAvatarName('');
      setCreateDialogOpen(false);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMessage(getErrorMessage(err, 'Failed to create face avatar.'));
    } finally {
      if (mountedRef.current) {
        setIsCreating(false);
      }
    }
  };

  const handlePatchSelectedAvatar = async (patch: UpdateFaceAvatarInput) => {
    if (!selectedAvatar) return;

    const targetId = selectedAvatar.id;
    const previousFields = {
      name: selectedAvatar.name,
      isDefault: selectedAvatar.isDefault,
      framingPreset: selectedAvatar.framingPreset,
      preserveTraitsJson: selectedAvatar.preserveTraitsJson,
    };
    const previousDefaultAvatarId =
      patch.isDefault === true
        ? (avatars.find(item => item.isDefault && item.id !== targetId)?.id ??
          null)
        : null;

    invalidatePendingFetch();
    const seq = (settingsSeqByAvatarRef.current.get(targetId) ?? 0) + 1;
    settingsSeqByAvatarRef.current.set(targetId, seq);
    setSavingSettingsCount(prev => prev + 1);
    setErrorMessage(null);

    setAvatars(prev =>
      prev.map(item => {
        if (item.id === targetId) {
          return {
            ...item,
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(patch.isDefault !== undefined
              ? { isDefault: patch.isDefault }
              : {}),
            ...(patch.framingPreset !== undefined
              ? { framingPreset: patch.framingPreset }
              : {}),
            ...(patch.preserveTraitsJson !== undefined
              ? { preserveTraitsJson: patch.preserveTraitsJson }
              : {}),
          };
        }
        if (patch.isDefault === true && item.isDefault) {
          return { ...item, isDefault: false };
        }
        return item;
      })
    );

    try {
      const updated = await updateFaceAvatar(targetId, patch);
      if (!mountedRef.current) return;
      if (seq !== settingsSeqByAvatarRef.current.get(targetId)) return;
      applyUpdatedAvatarSettings(updated);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMessage(getErrorMessage(err, 'Failed to update face avatar.'));

      const isLatestForAvatar =
        seq === settingsSeqByAvatarRef.current.get(targetId);
      if (isLatestForAvatar) {
        setAvatars(prev =>
          prev.map(item => {
            if (item.id === targetId) {
              return {
                ...item,
                ...(patch.name !== undefined
                  ? { name: previousFields.name }
                  : {}),
                ...(patch.isDefault !== undefined
                  ? { isDefault: previousFields.isDefault }
                  : {}),
                ...(patch.framingPreset !== undefined
                  ? { framingPreset: previousFields.framingPreset }
                  : {}),
                ...(patch.preserveTraitsJson !== undefined
                  ? { preserveTraitsJson: previousFields.preserveTraitsJson }
                  : {}),
              };
            }
            if (
              previousDefaultAvatarId !== null &&
              item.id === previousDefaultAvatarId
            ) {
              return { ...item, isDefault: true };
            }
            return item;
          })
        );
      } else {
        void loadAvatars({ isRefresh: true, preserveError: true });
      }
    } finally {
      if (mountedRef.current) {
        setSavingSettingsCount(prev => Math.max(0, prev - 1));
      }
    }
  };

  const handleRenameSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!selectedAvatar) return;
    const trimmed = editName.trim();
    if (!trimmed || trimmed.length > MAX_AVATAR_NAME_LENGTH) return;
    if (trimmed === selectedAvatar.name) {
      setRenameDialogOpen(false);
      return;
    }
    setRenameDialogOpen(false);
    await handlePatchSelectedAvatar({ name: trimmed });
  };

  const handleDeleteSelectedAvatar = async () => {
    if (!selectedAvatar || isDeletingAvatar) return;

    const targetId = selectedAvatar.id;
    invalidatePendingFetch();
    settingsSeqByAvatarRef.current.set(
      targetId,
      (settingsSeqByAvatarRef.current.get(targetId) ?? 0) + 1
    );
    reorderSeqByAvatarRef.current.set(
      targetId,
      (reorderSeqByAvatarRef.current.get(targetId) ?? 0) + 1
    );
    setIsDeletingAvatar(true);
    setErrorMessage(null);
    try {
      await deleteFaceAvatar(targetId);
      if (!mountedRef.current) return;
      invalidatePendingFetch();
      setAvatars(prev => prev.filter(item => item.id !== targetId));
      setDeleteDialogOpen(false);
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMessage(getErrorMessage(err, 'Failed to delete face avatar.'));
    } finally {
      if (mountedRef.current) {
        setIsDeletingAvatar(false);
      }
    }
  };

  const setPhotoBusy = (photoId: string, busy: boolean) => {
    if (busy) {
      busyPhotoIdsRef.current.add(photoId);
    } else {
      busyPhotoIdsRef.current.delete(photoId);
    }
    setBusyPhotoIds(prev => {
      if (busy) {
        return { ...prev, [photoId]: true };
      }
      const next = { ...prev };
      delete next[photoId];
      return next;
    });
  };

  const handleUpdatePhoto = async (
    avatarId: string,
    photoId: string,
    patch: UpdateAvatarPhotoInput
  ) => {
    if (busyPhotoIdsRef.current.has(photoId)) return;

    invalidatePendingFetch();
    setPhotoBusy(photoId, true);
    setErrorMessage(null);

    const needsServerSync =
      patch.pool !== undefined ||
      patch.isPrimary === true ||
      patch.isActiveReference !== undefined;

    if (patch.isPrimary === true) {
      reorderSeqByAvatarRef.current.set(
        avatarId,
        (reorderSeqByAvatarRef.current.get(avatarId) ?? 0) + 1
      );
      setAvatars(prev =>
        prev.map(avatar => {
          if (avatar.id !== avatarId) return avatar;
          const refs = avatar.photos.filter(isReferencePoolPhoto);
          const gallery = avatar.photos.filter(p => !isReferencePoolPhoto(p));
          const idx = refs.findIndex(p => p.id === photoId);
          if (idx === -1) return avatar;
          const reordered = [...refs];
          const [promoted] = reordered.splice(idx, 1);
          reordered.unshift(promoted);
          return {
            ...avatar,
            photos: [
              ...reordered.map((photo, slotIdx) => ({
                ...photo,
                sortOrder: slotIdx,
                isPrimary: slotIdx === 0,
                isActiveReference:
                  slotIdx === 0 ? true : photo.isActiveReference,
              })),
              ...gallery,
            ],
          };
        })
      );
    }

    try {
      const updatedPhoto = await updateAvatarPhoto(avatarId, photoId, patch);
      if (!mountedRef.current) return;
      invalidatePendingFetch();
      setAvatars(prev =>
        prev.map(avatar => {
          if (avatar.id !== avatarId) return avatar;
          return {
            ...avatar,
            photos: avatar.photos.map(photo =>
              photo.id === updatedPhoto.id ? updatedPhoto : photo
            ),
          };
        })
      );
      if (needsServerSync) {
        void loadAvatars({ isRefresh: true, preserveError: true });
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMessage(getErrorMessage(err, 'Failed to update avatar photo.'));
      if (needsServerSync) {
        void loadAvatars({ isRefresh: true, preserveError: true });
      }
    } finally {
      if (mountedRef.current) {
        setPhotoBusy(photoId, false);
      }
    }
  };

  const handlePhotoDragEnd: NonNullable<
    React.ComponentProps<typeof DragDropProvider>['onDragEnd']
  > = event => {
    setIsSortingPhotos(false);
    if (event.canceled) return;

    const source = event.operation.source;
    if (!source || !isSortable(source) || !('initialIndex' in source)) return;

    const avatarId = selectedAvatar?.id;
    if (!avatarId) return;

    const currentAvatar = avatarsRef.current.find(a => a.id === avatarId);
    const currentRefPhotos = (currentAvatar?.photos ?? []).filter(
      isReferencePoolPhoto
    );
    const currentGalleryPhotos = (currentAvatar?.photos ?? []).filter(
      p => !isReferencePoolPhoto(p)
    );
    const initialIndex = source.initialIndex;
    const nextIndex = source.index;

    if (
      typeof initialIndex !== 'number' ||
      typeof nextIndex !== 'number' ||
      initialIndex === nextIndex ||
      initialIndex < 0 ||
      nextIndex < 0 ||
      initialIndex >= currentRefPhotos.length ||
      nextIndex >= currentRefPhotos.length
    ) {
      return;
    }

    const reordered = [...currentRefPhotos];
    const [moved] = reordered.splice(initialIndex, 1);
    reordered.splice(nextIndex, 0, moved);
    const normalizedReordered = reordered.map((photo, idx) => ({
      ...photo,
      sortOrder: idx,
      isPrimary: idx === 0,
    }));
    const photoIds = normalizedReordered.map(photo => photo.id);

    invalidatePendingFetch();
    setErrorMessage(null);
    setAvatars(prev =>
      prev.map(avatar =>
        avatar.id === avatarId
          ? {
              ...avatar,
              photos: [...normalizedReordered, ...currentGalleryPhotos],
            }
          : avatar
      )
    );

    const seq = (reorderSeqByAvatarRef.current.get(avatarId) ?? 0) + 1;
    reorderSeqByAvatarRef.current.set(avatarId, seq);

    const prevChain =
      reorderChainByAvatarRef.current.get(avatarId) ?? Promise.resolve();
    const nextChain = prevChain
      .catch(() => undefined)
      .then(async () => {
        try {
          const canonicalPhotos = await reorderAvatarPhotos(avatarId, photoIds);
          if (!mountedRef.current) return;
          if (seq !== reorderSeqByAvatarRef.current.get(avatarId)) return;
          invalidatePendingFetch();
          setAvatars(prev =>
            prev.map(avatar =>
              avatar.id === avatarId
                ? { ...avatar, photos: canonicalPhotos }
                : avatar
            )
          );
        } catch (err) {
          if (!mountedRef.current) return;
          if (seq !== reorderSeqByAvatarRef.current.get(avatarId)) return;
          setErrorMessage(
            getErrorMessage(err, 'Failed to reorder avatar photos.')
          );
          if (
            err instanceof FaceAvatarApiError &&
            err.status === 409 &&
            Array.isArray(err.canonicalPhotos)
          ) {
            const canonical = err.canonicalPhotos;
            invalidatePendingFetch();
            setAvatars(prev =>
              prev.map(avatar =>
                avatar.id === avatarId
                  ? { ...avatar, photos: canonical }
                  : avatar
              )
            );
          } else {
            void loadAvatars({ isRefresh: true, preserveError: true });
          }
        }
      });

    reorderChainByAvatarRef.current.set(avatarId, nextChain);
  };

  const handleDeletePhoto = async (avatarId: string, photoId: string) => {
    if (busyPhotoIdsRef.current.has(photoId)) return;

    invalidatePendingFetch();
    reorderSeqByAvatarRef.current.set(
      avatarId,
      (reorderSeqByAvatarRef.current.get(avatarId) ?? 0) + 1
    );
    setPhotoBusy(photoId, true);
    setErrorMessage(null);
    try {
      const { promotedPrimaryPhotoId } = await deleteAvatarPhoto(
        avatarId,
        photoId
      );
      if (!mountedRef.current) return;
      invalidatePendingFetch();

      const targetAvatar = avatarsRef.current.find(a => a.id === avatarId);
      const currentPhotos = targetAvatar?.photos ?? [];
      const deletedIdx = currentPhotos.findIndex(p => p.id === photoId);
      const remainingPhotos = currentPhotos.filter(p => p.id !== photoId);
      const nextLightboxPhotoId =
        remainingPhotos.length > 0 && deletedIdx >= 0
          ? remainingPhotos[Math.min(deletedIdx, remainingPhotos.length - 1)].id
          : null;

      setAvatars(prev =>
        prev.map(avatar => {
          if (avatar.id !== avatarId) return avatar;
          return {
            ...avatar,
            photos: avatar.photos
              .filter(photo => photo.id !== photoId)
              .map(photo =>
                promotedPrimaryPhotoId !== null &&
                photo.id === promotedPrimaryPhotoId
                  ? { ...photo, isPrimary: true }
                  : photo
              ),
          };
        })
      );
      setLightboxPhotoId(prev =>
        prev === photoId ? nextLightboxPhotoId : prev
      );
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMessage(getErrorMessage(err, 'Failed to delete avatar photo.'));
    } finally {
      if (mountedRef.current) {
        setPhotoBusy(photoId, false);
      }
    }
  };

  const handlePhotoAdded = useCallback(
    (photo: FaceAvatarPhotoRecord) => {
      invalidatePendingFetch();
      reorderSeqByAvatarRef.current.set(
        photo.avatarId,
        (reorderSeqByAvatarRef.current.get(photo.avatarId) ?? 0) + 1
      );
      setAvatars(prev =>
        prev.map(avatar => {
          if (avatar.id !== photo.avatarId) return avatar;
          const existingIdx = avatar.photos.findIndex(p => p.id === photo.id);
          const normalizedPhotos = photo.isPrimary
            ? avatar.photos.map(p =>
                p.isPrimary ? { ...p, isPrimary: false } : p
              )
            : avatar.photos;
          if (existingIdx >= 0) {
            return {
              ...avatar,
              photos: normalizedPhotos.map(p =>
                p.id === photo.id ? photo : p
              ),
            };
          }
          return {
            ...avatar,
            photos: [...normalizedPhotos, photo],
          };
        })
      );
    },
    [invalidatePendingFetch]
  );

  const openBeautyForSelected = () => {
    if (!selectedAvatar) return;
    const target =
      referencePhotos.find(p => p.isPrimary && isPhotoActiveForGeneration(p)) ??
      referencePhotos.find(isPhotoActiveForGeneration) ??
      referencePhotos[0] ??
      galleryPhotos[0];
    if (target) {
      setBeautyStudioPhotoId(target.id);
    }
  };

  return (
    <div className="w-full space-y-5 text-slate-900 dark:text-slate-100">
      {/* Compact Page Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-slate-50">
            Face Avatars
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">
            Manage reference anchors, appearance traits, and multi-model expression galleries.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            void loadAvatars({ isRefresh: true });
          }}
          disabled={isRefreshing}
          aria-label="Refresh avatars"
          className="inline-flex items-center gap-2 px-3 py-2 rounded-lg text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-700/80 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200 transition-colors disabled:opacity-50"
        >
          <RefreshCw
            className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          Refresh
        </button>
      </div>

      {/* Error Banner */}
      {errorMessage && (
        <div
          role="alert"
          className="flex items-start justify-between gap-3 rounded-xl border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-700 dark:text-red-200"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <AlertCircle
              className="w-4 h-4 flex-shrink-0 mt-0.5 text-red-500 dark:text-red-400"
              aria-hidden="true"
            />
            <span>{errorMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            aria-label="Dismiss error"
            className="p-1 rounded-md hover:bg-red-500/20 text-red-600 dark:text-red-300"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>
      )}

      {/* Horizontal Avatar Switcher Strip + Primary Controls */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-200 dark:border-slate-800">
        <div className="flex items-center gap-2 overflow-x-auto py-0.5 min-w-0 max-w-full">
          {isLoading && avatars.length === 0 ? (
            <div className="inline-flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400 py-1.5">
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              Loading avatars…
            </div>
          ) : (
            <>
              {avatars.length > 0 && (
                <ul
                  aria-label="Face avatars list"
                  className="flex items-center gap-2"
                >
                  {avatars.map(avatar => {
                    const isSelected = selectedAvatar?.id === avatar.id;
                    const previewUrl = getSafeAvatarPreviewUrl(avatar);
                    const refCount = avatar.photos.filter(
                      isReferencePoolPhoto
                    ).length;
                    const galCount = avatar.photos.length - refCount;

                    return (
                      <li key={avatar.id} className="flex-shrink-0">
                        <button
                          type="button"
                          aria-pressed={isSelected}
                          onClick={() => setSelectedAvatarId(avatar.id)}
                          className={`inline-flex items-center gap-2.5 pl-2 pr-3.5 py-1.5 rounded-xl border text-left transition-colors ${
                            isSelected
                              ? 'bg-indigo-600/15 border-indigo-500 text-slate-900 dark:text-white shadow-sm'
                              : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:border-slate-400 dark:hover:border-slate-600'
                          }`}
                        >
                          <span
                            className={`w-11 h-11 rounded-lg overflow-hidden bg-slate-200 dark:bg-slate-800 border flex items-center justify-center flex-shrink-0 ${
                              isSelected
                                ? 'border-indigo-400/70 ring-1 ring-indigo-500/40'
                                : 'border-slate-300 dark:border-slate-700'
                            }`}
                          >
                            {previewUrl ? (
                              <img
                                src={previewUrl}
                                alt=""
                                className="w-full h-full object-cover object-top"
                              />
                            ) : (
                              <UserCircle
                                className="w-6 h-6 text-slate-400"
                                aria-hidden="true"
                              />
                            )}
                          </span>
                          <span className="min-w-0 flex flex-col">
                            <span className="flex items-center gap-1">
                              <span className="max-w-[140px] truncate text-sm font-semibold leading-tight">
                                {avatar.name}
                              </span>
                              {avatar.isDefault && (
                                <span
                                  title="Default avatar"
                                  className="inline-flex items-center text-amber-600 dark:text-amber-300 flex-shrink-0"
                                >
                                  <Star
                                    className="w-3.5 h-3.5 fill-current"
                                    aria-hidden="true"
                                  />
                                  <span className="sr-only">Default</span>
                                </span>
                              )}
                            </span>
                            <span className="text-xs text-slate-500 dark:text-slate-400 tabular-nums leading-tight mt-0.5 whitespace-nowrap">
                              {`${refCount} ${refCount === 1 ? 'ref' : 'refs'}${galCount > 0 ? ` · ${galCount} expr` : ''}`}
                            </span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}

              <button
                type="button"
                onClick={() => setCreateDialogOpen(true)}
                className="inline-flex items-center gap-1.5 h-[58px] px-3.5 rounded-xl border border-dashed border-slate-300 dark:border-slate-600 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white hover:border-indigo-500 transition-colors flex-shrink-0"
              >
                <Plus className="w-4 h-4" aria-hidden="true" />
                New Avatar
              </button>
            </>
          )}
        </div>

        {/* Right Actions for Selected Avatar (Q3: Inline Default Pill + Avatar ⋯ Menu) */}
        {selectedAvatar && (
          <div className="flex flex-wrap items-center gap-2 flex-shrink-0">
            <button
              type="button"
              onClick={() => {
                void handlePatchSelectedAvatar({
                  isDefault: !selectedAvatar.isDefault,
                });
              }}
              aria-pressed={selectedAvatar.isDefault}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                selectedAvatar.isDefault
                  ? 'bg-amber-500/15 border-amber-500/45 text-amber-700 dark:text-amber-200 hover:bg-amber-500/25'
                  : 'bg-white dark:bg-slate-900 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Star
                className={`w-3.5 h-3.5 ${selectedAvatar.isDefault ? 'fill-current' : ''}`}
                aria-hidden="true"
              />
              {selectedAvatar.isDefault ? 'Default' : 'Set Default'}
            </button>

            {selectedAvatar.photos.length > 0 && (
              <button
                type="button"
                onClick={openBeautyForSelected}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-100 transition-colors"
              >
                <Sparkles className="w-3.5 h-3.5 text-indigo-500" aria-hidden="true" />
                Beauty Studio
              </button>
            )}

            <button
              type="button"
              disabled={remainingRefSlots === 0 || isDeletingAvatar}
              onClick={() => setAddPhotosDialogOpen(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors disabled:opacity-50"
            >
              <Plus className="w-3.5 h-3.5" aria-hidden="true" />
              Add Photos
            </button>

            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <button
                  type="button"
                  aria-label="Avatar options"
                  className="min-w-8 min-h-8 [@media(pointer:coarse)]:min-w-10 [@media(pointer:coarse)]:min-h-10 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 inline-flex items-center justify-center transition-colors"
                >
                  <MoreHorizontal className="w-4 h-4" aria-hidden="true" />
                </button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content
                  align="end"
                  sideOffset={6}
                  onCloseAutoFocus={event => {
                    if (openingAvatarDialogRef.current) {
                      event.preventDefault();
                      openingAvatarDialogRef.current = false;
                    }
                  }}
                  className="z-[60] min-w-[180px] rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-1 shadow-xl text-xs text-slate-800 dark:text-slate-100"
                >
                  <DropdownMenu.Item
                    onSelect={() => {
                      openingAvatarDialogRef.current = true;
                      setEditName(selectedAvatar.name);
                      setRenameDialogOpen(true);
                    }}
                    className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer outline-none data-[highlighted]:bg-slate-100 dark:data-[highlighted]:bg-slate-800"
                  >
                    <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
                    Rename avatar
                  </DropdownMenu.Item>

                  <DropdownMenu.Item
                    onSelect={() => {
                      void handlePatchSelectedAvatar({
                        isDefault: !selectedAvatar.isDefault,
                      });
                    }}
                    className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer outline-none data-[highlighted]:bg-slate-100 dark:data-[highlighted]:bg-slate-800"
                  >
                    <Star className="w-3.5 h-3.5" aria-hidden="true" />
                    {selectedAvatar.isDefault
                      ? 'Remove default'
                      : 'Set as Default'}
                  </DropdownMenu.Item>

                  <DropdownMenu.Separator className="my-1 h-px bg-slate-200 dark:bg-slate-800" />

                  <DropdownMenu.Item
                    onSelect={() => {
                      openingAvatarDialogRef.current = true;
                      setDeleteDialogOpen(true);
                    }}
                    className="flex items-center gap-2 px-3 py-2 rounded-lg cursor-pointer outline-none text-red-600 dark:text-red-400 data-[highlighted]:bg-red-500/10"
                  >
                    <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                    Delete avatar
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
        )}
      </div>

      {/* Empty State vs Active Tabbed Workspace */}
      {!selectedAvatar ? (
        !isLoading && (
          <div className="rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900/50 p-10 text-center space-y-4">
            <UserCircle
              className="w-12 h-12 mx-auto text-slate-400 dark:text-slate-600"
              aria-hidden="true"
            />
            <div className="space-y-1">
              <h2 className="text-lg font-semibold text-slate-800 dark:text-slate-200">
                Create your first Face Avatar
              </h2>
              <p className="text-sm text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                Save reference photos, tune appearance traits, and build a reusable expression gallery for consistent AI thumbnails.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setCreateDialogOpen(true)}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm font-semibold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors"
            >
              <Plus className="w-4 h-4" aria-hidden="true" />
              Create Avatar
            </button>
          </div>
        )
      ) : (
        <>
          {(activeVariantJob || variantStatusNotice) && (
            <div
              role="status"
              className="mb-3 flex items-center justify-between gap-2 rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-3.5 py-2 text-xs text-indigo-800 dark:text-indigo-200"
            >
              <span className="inline-flex items-center gap-2 min-w-0">
                {activeVariantJob ? (
                  <Loader2
                    className="w-3.5 h-3.5 animate-spin flex-shrink-0"
                    aria-hidden="true"
                  />
                ) : (
                  <Sparkles className="w-3.5 h-3.5 flex-shrink-0" aria-hidden="true" />
                )}
                <span className="truncate">
                  {activeVariantJob
                    ? `Creating "${activeVariantJob.label}" variant…`
                    : variantStatusNotice}
                </span>
              </span>
              {!activeVariantJob && variantStatusNotice && (
                <button
                  type="button"
                  aria-label="Dismiss variant status"
                  onClick={() => setVariantStatusNotice(null)}
                  className="p-0.5 rounded hover:bg-indigo-500/20"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          )}
        <Tabs.Root
          value={activeTab}
          onValueChange={next =>
            setActiveTab(next === 'expressions' ? 'expressions' : 'references')
          }
          className="space-y-4"
        >
          {/* Above-the-Fold Workspace Tabs + Compact Appearance Override Strip */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-800">
            <Tabs.List
              aria-label="Avatar workspace views"
              className="flex items-center gap-5 overflow-x-auto whitespace-nowrap"
            >
              <Tabs.Trigger
                value="references"
                className="relative py-3 text-xs font-semibold inline-flex items-center gap-2 border-b-2 border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white data-[state=active]:border-indigo-500 data-[state=active]:text-slate-900 dark:data-[state=active]:text-white transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 rounded-t"
              >
                <span>Reference Pool</span>
                <span className="px-1.5 py-0.5 rounded-full text-xs tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                  {referencePhotos.length}
                </span>
              </Tabs.Trigger>

              <Tabs.Trigger
                value="expressions"
                className="relative py-3 text-xs font-semibold inline-flex items-center gap-2 border-b-2 border-transparent text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white data-[state=active]:border-indigo-500 data-[state=active]:text-slate-900 dark:data-[state=active]:text-white transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 rounded-t"
              >
                <span>Expression Studio</span>
                <span className="px-1.5 py-0.5 rounded-full text-xs tabular-nums bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300">
                  {galleryPhotos.length}
                </span>
                {exprJobState.running && (
                  <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[11px] font-medium bg-indigo-500/20 text-indigo-600 dark:text-indigo-300 tabular-nums">
                    <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                    {exprJobState.total > 0
                      ? `${exprJobState.completed}/${exprJobState.total}`
                      : 'Running'}
                  </span>
                )}
              </Tabs.Trigger>
            </Tabs.List>

            {/* Right: Active Override Chips + Appearance Popover */}
            <div className="py-2 flex flex-wrap items-center gap-1.5">
              <div className="hidden sm:flex flex-wrap items-center gap-1.5">
                <span className="px-2 py-0.5 rounded-full border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-xs text-slate-600 dark:text-slate-400">
                  {FRAMING_PRESET_LABELS[selectedAvatar.framingPreset]}
                </span>
                {activeTraitOverrides.map(override => (
                  <span
                    key={override.key}
                    className={`inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-full border text-xs font-medium ${
                      override.mode === 'remove'
                        ? 'border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-200'
                        : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-200'
                    }`}
                  >
                    <span>
                      {override.label}: {TRAIT_MODE_LABELS[override.mode]}
                    </span>
                    <button
                      type="button"
                      aria-label={`Reset ${override.label} to Auto`}
                      onClick={() => {
                        void handlePatchSelectedAvatar({
                          preserveTraitsJson: {
                            ...selectedAvatar.preserveTraitsJson,
                            [override.key]: 'auto',
                          },
                        });
                      }}
                      className="p-0.5 rounded-full hover:bg-black/10 dark:hover:bg-white/10"
                    >
                      <X className="w-3 h-3" aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>

              <Popover.Root
                open={appearanceOpen}
                onOpenChange={setAppearanceOpen}
              >
                <Popover.Trigger asChild>
                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-xs font-medium text-slate-800 dark:text-slate-100 transition-colors"
                  >
                    <SlidersHorizontal
                      className="w-3.5 h-3.5 text-indigo-500"
                      aria-hidden="true"
                    />
                    <span>Appearance</span>
                    {activeTraitOverrides.length > 0 && (
                      <span className="px-1.5 rounded-full text-[11px] font-semibold bg-indigo-600 text-white tabular-nums">
                        {activeTraitOverrides.length}
                      </span>
                    )}
                    <ChevronDown className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
                  </button>
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Content
                    align="end"
                    sideOffset={8}
                    className="z-[60] w-80 sm:w-96 max-h-[75vh] overflow-y-auto rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-4 shadow-xl space-y-4 text-slate-900 dark:text-slate-100"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-700 dark:text-slate-200">
                        Appearance &amp; Traits
                      </h3>
                      <button
                        type="button"
                        onClick={() => {
                          void handlePatchSelectedAvatar({
                            framingPreset: '85mm_portrait',
                            preserveTraitsJson: {
                              keepFacialHair: 'auto',
                              keepGlasses: 'auto',
                              keepPiercings: 'auto',
                              keepFreckles: 'auto',
                              keepTattoos: 'auto',
                              keepNaturalAge: 'auto',
                            },
                          });
                        }}
                        className="text-xs font-medium text-indigo-600 dark:text-indigo-400 hover:underline"
                      >
                        Reset all
                      </button>
                    </div>

                    <div className="space-y-1.5">
                      <label
                        htmlFor={framingSelectId}
                        className="block text-xs font-medium text-slate-600 dark:text-slate-400"
                      >
                        Framing preset
                      </label>
                      <select
                        id={framingSelectId}
                        value={selectedAvatar.framingPreset}
                        onChange={e => {
                          void handlePatchSelectedAvatar({
                            framingPreset: e.target.value as FramingPreset,
                          });
                        }}
                        className="w-full px-3 py-2 rounded-lg text-xs bg-slate-50 dark:bg-slate-950/80 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      >
                        {FRAMING_PRESETS.map(preset => (
                          <option key={preset} value={preset}>
                            {FRAMING_PRESET_LABELS[preset]}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div className="space-y-2.5 pt-3 border-t border-slate-200 dark:border-slate-800">
                      {PRESERVE_TRAIT_OPTIONS.map(option => {
                        const mode = normalizeTraitMode(
                          selectedAvatar.preserveTraitsJson?.[option.key]
                        );
                        return (
                          <div
                            key={option.key}
                            className="flex items-center justify-between gap-2"
                          >
                            <span className="text-xs text-slate-700 dark:text-slate-300">
                              {option.label}
                            </span>
                            <div
                              role="group"
                              aria-label={`${option.label} trait mode`}
                              className="inline-flex rounded-lg bg-slate-100 dark:bg-slate-950/80 border border-slate-300 dark:border-slate-700 p-0.5"
                            >
                              {TRAIT_MODES.map(optionMode => {
                                const selected = mode === optionMode;
                                return (
                                  <button
                                    key={optionMode}
                                    type="button"
                                    aria-pressed={selected}
                                    onClick={() => {
                                      void handlePatchSelectedAvatar({
                                        preserveTraitsJson: {
                                          ...selectedAvatar.preserveTraitsJson,
                                          [option.key]: optionMode,
                                        },
                                      });
                                    }}
                                    className={`px-2 py-1 rounded-md text-xs font-medium transition-colors ${
                                      selected
                                        ? optionMode === 'remove'
                                          ? 'bg-rose-600 text-white shadow-sm'
                                          : optionMode === 'keep'
                                            ? 'bg-emerald-600 text-white shadow-sm'
                                            : 'bg-slate-700 text-white shadow-sm'
                                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                                    }`}
                                  >
                                    {TRAIT_MODE_LABELS[optionMode]}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })}
                    </div>

                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Traits on <strong>Auto</strong> stay quiet. Only overrides appear above the grid.
                    </p>
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>
            </div>
          </div>

          {/* Reference Pool Tab */}
          <Tabs.Content value="references" className="space-y-4 outline-none">
            {referencePhotos.length === 0 ? (
              <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60 p-5 space-y-4">
                <div>
                  <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                    Add Reference Photos
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    Add 1–3 clear photos (straight-on and slight head turns) to anchor identity in thumbnails and expressions.
                  </p>
                </div>
                <AvatarAngleGuide coveredAngles={[]} defaultOpen={true} />
                <AvatarIntakePanel
                  avatarId={selectedAvatar.id}
                  remainingSlots={remainingRefSlots}
                  disabled={isDeletingAvatar}
                  isInternalDragActive={isSortingPhotos}
                  onPhotoAdded={handlePhotoAdded}
                />
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400">
                  <span>
                    <strong className="text-slate-800 dark:text-slate-200 tabular-nums">
                      {activeReferenceCount} of {referencePhotos.length}
                    </strong>{' '}
                    active in generation · Click any photo to inspect or edit Angle &amp; Expression.
                  </span>
                  {referencePhotos.length > 1 && (
                    <span>
                      Drag to reorder — first photo is Image 1 (Primary anchor).
                    </span>
                  )}
                </div>

                <DragDropProvider
                  onDragStart={() => setIsSortingPhotos(true)}
                  onDragEnd={handlePhotoDragEnd}
                >
                  <div className="@container/avatars">
                    <div className="grid grid-cols-2 @xl/avatars:grid-cols-3 @3xl/avatars:grid-cols-4 @5xl/avatars:grid-cols-5 gap-3 @md/avatars:gap-4">
                      {referencePhotos.map((photo, index) => (
                        <SortableAvatarPhotoCard
                          key={photo.id}
                          avatarId={selectedAvatar.id}
                          avatarName={selectedAvatar.name}
                          photo={photo}
                          index={index}
                          totalPhotos={referencePhotos.length}
                          isPhotoBusy={Boolean(busyPhotoIds[photo.id])}
                          onInspect={setLightboxPhotoId}
                          onBeautyStudio={setBeautyStudioPhotoId}
                          onCreateVariant={handleOpenVariantDialog}
                          onRegisterInspectTrigger={registerInspectTrigger}
                          onUpdatePhoto={(aid, pid, patch) => {
                            void handleUpdatePhoto(aid, pid, patch);
                          }}
                          onDeletePhoto={(aid, pid) => {
                            void handleDeletePhoto(aid, pid);
                          }}
                        />
                      ))}

                      {/* Trailing + Add Photos tile (Q1: Button + Tile) */}
                      {remainingRefSlots > 0 && (
                        <button
                          type="button"
                          onClick={() => setAddPhotosDialogOpen(true)}
                          disabled={isDeletingAvatar}
                          className="aspect-square rounded-xl border-2 border-dashed border-slate-300 dark:border-slate-700 hover:border-indigo-500 bg-slate-50/60 dark:bg-slate-900/40 hover:bg-indigo-500/5 flex flex-col items-center justify-center gap-1.5 text-slate-500 dark:text-slate-400 hover:text-indigo-600 dark:hover:text-indigo-300 transition-colors disabled:opacity-50"
                        >
                          <Plus className="w-6 h-6" aria-hidden="true" />
                          <span className="text-xs font-medium">Add Photos</span>
                        </button>
                      )}
                    </div>
                  </div>
                </DragDropProvider>
              </>
            )}
          </Tabs.Content>

          {/* Expression Studio Tab (forceMount keeps polling alive across tab switches) */}
          <Tabs.Content
            value="expressions"
            forceMount
            className="outline-none data-[state=inactive]:hidden"
          >
            <ExpressionPackGrid
              avatarId={selectedAvatar.id}
              photos={galleryPhotos}
              hasSourcePhotos={activeReferenceCount > 0}
              activeReferenceCount={activeReferenceCount}
              onPhotosRefresh={() => {
                void loadAvatars({ isRefresh: true, preserveError: true });
              }}
              onInspectPhoto={setLightboxPhotoId}
              onOpenBeautyStudio={setBeautyStudioPhotoId}
              onCreateVariant={handleOpenVariantDialog}
              onMoveToReference={photoId => {
                void handleUpdatePhoto(selectedAvatar.id, photoId, {
                  pool: 'reference',
                });
              }}
              onDeletePhoto={photoId => {
                void handleDeletePhoto(selectedAvatar.id, photoId);
              }}
              onJobStateChange={setExprJobState}
            />
          </Tabs.Content>
        </Tabs.Root>
        </>
      )}

      {/* Create Avatar Dialog */}
      <Dialog.Root open={createDialogOpen} onOpenChange={setCreateDialogOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-[100] bg-black/60 backdrop-blur-sm" />
          <Dialog.Content className="fixed left-1/2 top-1/2 z-[100] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 shadow-2xl space-y-4">
            <div className="flex items-center justify-between gap-2">
              <Dialog.Title className="text-base font-semibold text-slate-900 dark:text-slate-50">
                New Face Avatar
              </Dialog.Title>
              <Dialog.Close asChild>
                <button
                  type="button"
                  aria-label="Close create avatar dialog"
                  className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <X className="w-4 h-4" aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
            <Dialog.Description className="sr-only">
              Create a new face avatar profile to store reference photos and expression galleries.
            </Dialog.Description>
            <form onSubmit={handleCreateAvatar} className="space-y-4">
              <div>
                <label
                  htmlFor={newAvatarInputId}
                  className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5"
                >
                  New avatar name
                </label>
                <input
                  id={newAvatarInputId}
                  type="text"
                  value={newAvatarName}
                  onChange={e => setNewAvatarName(e.target.value)}
                  maxLength={MAX_AVATAR_NAME_LENGTH}
                  placeholder="e.g. Main Host"
                  className="w-full px-3 py-2 rounded-lg text-sm bg-slate-50 dark:bg-slate-950/80 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
              <div className="flex justify-end gap-2">
                <Dialog.Close asChild>
                  <button
                    type="button"
                    className="px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700"
                  >
                    Cancel
                  </button>
                </Dialog.Close>
                <button
                  type="submit"
                  disabled={newAvatarName.trim().length === 0 || isCreating}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-50"
                >
                  {isCreating && (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  )}
                  Create Avatar
                </button>
              </div>
            </form>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Add Photos Dialog */}
      {selectedAvatar && (
        <Dialog.Root
          open={addPhotosDialogOpen}
          onOpenChange={setAddPhotosDialogOpen}
        >
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[100] bg-black/60 backdrop-blur-sm" />
            <Dialog.Content className="fixed left-1/2 top-1/2 z-[100] w-[calc(100%-2rem)] max-w-2xl max-h-[85vh] overflow-y-auto -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 shadow-2xl space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <Dialog.Title className="text-base font-semibold text-slate-900 dark:text-slate-50">
                    Add Reference Photos
                  </Dialog.Title>
                  <Dialog.Description className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    {`${formatPhotoCount(referencePhotos.length)} saved · ${remainingRefSlots} slots remaining for ${selectedAvatar.name}.`}
                  </Dialog.Description>
                </div>
                <Dialog.Close asChild>
                  <button
                    type="button"
                    aria-label="Close add photos dialog"
                    className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <X className="w-4 h-4" aria-hidden="true" />
                  </button>
                </Dialog.Close>
              </div>
              <AvatarAngleGuide
                coveredAngles={referencePhotos.map(p => p.angle)}
                defaultOpen={false}
              />
              <AvatarIntakePanel
                avatarId={selectedAvatar.id}
                remainingSlots={remainingRefSlots}
                disabled={isDeletingAvatar}
                isInternalDragActive={false}
                onPhotoAdded={photo => {
                  handlePhotoAdded(photo);
                }}
              />
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}

      {/* Rename Avatar Dialog */}
      {selectedAvatar && (
        <Dialog.Root open={renameDialogOpen} onOpenChange={setRenameDialogOpen}>
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[100] bg-black/60 backdrop-blur-sm" />
            <Dialog.Content className="fixed left-1/2 top-1/2 z-[100] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 shadow-2xl space-y-4">
              <div className="flex items-center justify-between gap-2">
                <Dialog.Title className="text-base font-semibold text-slate-900 dark:text-slate-50">
                  Rename Avatar
                </Dialog.Title>
                <Dialog.Close asChild>
                  <button
                    type="button"
                    aria-label="Close rename avatar dialog"
                    className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800"
                  >
                    <X className="w-4 h-4" aria-hidden="true" />
                  </button>
                </Dialog.Close>
              </div>
              <Dialog.Description className="sr-only">
                Change the display name for this face avatar.
              </Dialog.Description>
              <form onSubmit={handleRenameSubmit} className="space-y-4">
                <div>
                  <label
                    htmlFor={editNameInputId}
                    className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1.5"
                  >
                    Avatar name
                  </label>
                  <input
                    id={editNameInputId}
                    type="text"
                    value={editName}
                    onChange={e => setEditName(e.target.value)}
                    maxLength={MAX_AVATAR_NAME_LENGTH}
                    className="w-full px-3 py-2 rounded-lg text-sm bg-slate-50 dark:bg-slate-950/80 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
                <div className="flex justify-end gap-2">
                  <Dialog.Close asChild>
                    <button
                      type="button"
                      className="px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
                    >
                      Cancel
                    </button>
                  </Dialog.Close>
                  <button
                    type="submit"
                    disabled={editName.trim().length === 0}
                    className="px-4 py-2 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white disabled:opacity-50"
                  >
                    Save Name
                  </button>
                </div>
              </form>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}

      {/* Delete Avatar Confirmation Dialog */}
      {selectedAvatar && (
        <Dialog.Root open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-[100] bg-black/60 backdrop-blur-sm" />
            <Dialog.Content className="fixed left-1/2 top-1/2 z-[100] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 p-5 shadow-2xl space-y-4">
              <Dialog.Title className="text-base font-semibold text-slate-900 dark:text-slate-50">
                Delete &ldquo;{selectedAvatar.name}&rdquo;?
              </Dialog.Title>
              <Dialog.Description className="text-sm text-slate-600 dark:text-slate-400">
                This permanently removes this avatar along with its reference photos and expression gallery.
              </Dialog.Description>
              <div className="flex justify-end gap-2">
                <Dialog.Close asChild>
                  <button
                    type="button"
                    disabled={isDeletingAvatar}
                    className="px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300"
                  >
                    Cancel
                  </button>
                </Dialog.Close>
                <button
                  type="button"
                  disabled={isDeletingAvatar}
                  onClick={() => {
                    void handleDeleteSelectedAvatar();
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-red-600 hover:bg-red-500 text-white disabled:opacity-50"
                >
                  {isDeletingAvatar && (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  )}
                  Confirm Delete
                </button>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}

      {/* Create Photo Variant Dialog (Slice C) */}
      {selectedAvatar && (
        <CreatePhotoVariantDialog
          open={variantSourcePhoto !== null}
          avatarId={selectedAvatar.id}
          photo={variantSourcePhoto}
          onOpenChange={nextOpen => {
            if (!nextOpen) {
              setVariantSourcePhotoId(null);
            }
          }}
          onVariantJobStarted={(job, label) => {
            setVariantStatusNotice(null);
            setActiveVariantJob({
              jobId: job.id,
              avatarId: selectedAvatar.id,
              label,
            });
          }}
        />
      )}

      {/* Beauty Studio Modal */}
      {selectedAvatar && (
        <AvatarEditorModal
          open={beautyStudioPhotoId !== null}
          avatar={selectedAvatar}
          initialPhotoId={beautyStudioPhotoId}
          onOpenChange={nextOpen => {
            if (!nextOpen) {
              setBeautyStudioPhotoId(null);
            }
          }}
          onPhotoBaked={handlePhotoAdded}
          onRecipeSaved={applyUpdatedAvatarSettings}
        />
      )}

      {/* Pool-Scoped Lightbox Inspector */}
      {selectedAvatar && (
        <AvatarPhotoLightbox
          open={lightboxIndex >= 0}
          avatarName={selectedAvatar.name}
          photos={lightboxPhotos}
          currentIndex={Math.max(0, lightboxIndex)}
          busyPhotoIds={busyPhotoIds}
          onOpenChange={nextOpen => {
            if (!nextOpen) {
              setLightboxPhotoId(null);
            }
          }}
          onNavigate={nextIndex => {
            const target = lightboxPhotos[nextIndex];
            if (target) {
              setLightboxPhotoId(target.id);
            }
          }}
          onUpdatePhoto={(photoId, input) =>
            handleUpdatePhoto(selectedAvatar.id, photoId, input)
          }
          onDeletePhoto={photoId => handleDeletePhoto(selectedAvatar.id, photoId)}
          onOpenBeautyStudio={photoId => setBeautyStudioPhotoId(photoId)}
          onCreateVariant={handleOpenVariantDialog}
          onCloseRestoreFocus={handleLightboxCloseRestoreFocus}
        />
      )}
    </div>
  );
};

export default AvatarsPage;
