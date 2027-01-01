import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { DragDropProvider } from '@dnd-kit/react';
import { isSortable, useSortable } from '@dnd-kit/react/sortable';
import {
  AlertCircle,
  Check,
  GripVertical,
  Loader2,
  Plus,
  RefreshCw,
  Sliders,
  Star,
  Trash2,
  UserCircle,
  X,
  ZoomIn,
} from 'lucide-react';
import {
  AVATAR_ANGLE_LABELS,
  EXPRESSION_LABELS,
  formatPhotoCount,
  FRAMING_PRESET_LABELS,
  getSafeAvatarPreviewUrl,
  getSafePhotoUrl,
} from '../pure/display';
import { getErrorMessage, isAbortError } from '../pure/intake';
import {
  createFaceAvatar,
  deleteAvatarPhoto,
  deleteFaceAvatar,
  FaceAvatarApiError,
  listFaceAvatars,
  reorderAvatarPhotos,
  updateAvatarPhoto,
  updateFaceAvatar,
} from '../services/faceAvatarApi';
import {
  AVATAR_ANGLES,
  EXPRESSION_TAGS,
  FRAMING_PRESETS,
  type AvatarAngle,
  type ExpressionTag,
  type FaceAvatarPhotoRecord,
  type FaceAvatarRecord,
  type FramingPreset,
  type PreserveTraits,
  type UpdateFaceAvatarInput,
} from '../types';
import { AvatarIntakePanel } from './AvatarIntakePanel';
import { AvatarAngleGuide } from './AvatarAngleGuide';
import { AvatarPhotoLightbox } from './AvatarPhotoLightbox';

const MAX_AVATAR_NAME_LENGTH = 60;
const GENEROUS_PHOTO_CAP = 20;

const PRESERVE_TRAIT_OPTIONS: ReadonlyArray<{
  key: keyof PreserveTraits;
  label: string;
}> = [
  { key: 'keepGlasses', label: 'Keep glasses' },
  { key: 'keepFreckles', label: 'Keep freckles' },
  { key: 'keepFacialHair', label: 'Keep facial hair' },
  { key: 'keepTattoos', label: 'Keep tattoos' },
  { key: 'keepNaturalAge', label: 'Keep natural age' },
];

interface SortableAvatarPhotoCardProps {
  avatarId: string;
  avatarName: string;
  photo: FaceAvatarPhotoRecord;
  index: number;
  totalPhotos: number;
  isPhotoBusy: boolean;
  onInspect: (photoId: string) => void;
  onRegisterInspectTrigger: (
    photoId: string,
    node: HTMLButtonElement | null
  ) => void;
  onUpdatePhoto: (
    avatarId: string,
    photoId: string,
    patch: {
      angle?: AvatarAngle;
      expression?: ExpressionTag;
      isPrimary?: boolean;
    }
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
  const safeUrl = getSafePhotoUrl(photo);

  return (
    <div
      ref={ref}
      data-testid="avatar-photo-card"
      data-photo-id={photo.id}
      className={`rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 overflow-hidden flex flex-col transition-shadow ${
        isDragSource ? 'opacity-60 ring-2 ring-indigo-500 shadow-lg' : ''
      }`}
    >
      <div className="relative aspect-square bg-slate-200 dark:bg-slate-900 overflow-hidden group">
        <button
          ref={node => onRegisterInspectTrigger(photo.id, node)}
          type="button"
          aria-label={`Inspect ${avatarName} photo (${AVATAR_ANGLE_LABELS[photo.angle]})`}
          onClick={() => onInspect(photo.id)}
          className="w-full h-full flex items-center justify-center focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-indigo-500 cursor-zoom-in"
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
            <UserCircle
              className="w-12 h-12 text-slate-400 dark:text-slate-600"
              aria-hidden="true"
            />
          )}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute bottom-2 right-2 inline-flex items-center gap-1 px-2 py-1 rounded-full text-[11px] font-medium bg-black/70 text-white opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity shadow"
          >
            <ZoomIn className="w-3.5 h-3.5" aria-hidden="true" />
            Inspect
          </span>
        </button>

        <div className="pointer-events-none absolute top-2 left-2 flex items-center gap-1.5">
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
            className="pointer-events-auto p-1.5 rounded-lg bg-black/60 hover:bg-indigo-600 text-white cursor-grab active:cursor-grabbing transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <GripVertical className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
          {photo.isPrimary && (
            <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-indigo-600 text-white shadow">
              Primary
            </span>
          )}
        </div>

        <button
          type="button"
          aria-label="Delete photo"
          disabled={isPhotoBusy}
          onClick={() => onDeletePhoto(avatarId, photo.id)}
          className="absolute top-2 right-2 p-1.5 rounded-lg bg-black/60 hover:bg-red-600 text-white transition-colors disabled:opacity-50"
        >
          <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
        </button>
      </div>

      <div className="p-3 space-y-2">
        <div className="grid grid-cols-2 gap-2">
          <select
            aria-label="Photo angle"
            value={photo.angle}
            disabled={isPhotoBusy}
            onChange={e =>
              onUpdatePhoto(avatarId, photo.id, {
                angle: e.target.value as AvatarAngle,
              })
            }
            className="w-full px-2 py-1.5 rounded-lg text-xs bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200"
          >
            {AVATAR_ANGLES.map(angle => (
              <option key={angle} value={angle}>
                {AVATAR_ANGLE_LABELS[angle]}
              </option>
            ))}
          </select>

          <select
            aria-label="Photo expression"
            value={photo.expression}
            disabled={isPhotoBusy}
            onChange={e =>
              onUpdatePhoto(avatarId, photo.id, {
                expression: e.target.value as ExpressionTag,
              })
            }
            className="w-full px-2 py-1.5 rounded-lg text-xs bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200"
          >
            {EXPRESSION_TAGS.map(expr => (
              <option key={expr} value={expr}>
                {EXPRESSION_LABELS[expr]}
              </option>
            ))}
          </select>
        </div>

        {!photo.isPrimary && (
          <button
            type="button"
            disabled={isPhotoBusy}
            onClick={() =>
              onUpdatePhoto(avatarId, photo.id, { isPrimary: true })
            }
            className="w-full py-1.5 rounded-lg text-xs font-medium bg-slate-200/80 hover:bg-slate-300/80 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 transition-colors disabled:opacity-50"
          >
            Set Primary
          </button>
        )}
      </div>
    </div>
  );
};

export const AvatarsPage: React.FC = () => {
  const [avatars, setAvatars] = useState<FaceAvatarRecord[]>([]);
  const [selectedAvatarId, setSelectedAvatarId] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const [newAvatarName, setNewAvatarName] = useState('');
  const [isCreating, setIsCreating] = useState(false);

  const [editName, setEditName] = useState('');
  const [savingSettingsCount, setSavingSettingsCount] = useState(0);
  const [confirmDeleteAvatar, setConfirmDeleteAvatar] = useState(false);
  const [isDeletingAvatar, setIsDeletingAvatar] = useState(false);
  const [busyPhotoIds, setBusyPhotoIds] = useState<Record<string, boolean>>({});
  const [lightboxPhotoId, setLightboxPhotoId] = useState<string | null>(null);
  const [isSortingPhotos, setIsSortingPhotos] = useState(false);
  const isSavingSettings = savingSettingsCount > 0;

  const newAvatarInputId = useId();
  const editNameInputId = useId();
  const framingSelectId = useId();

  const mountedRef = useRef(true);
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

  // Keep selectedAvatarId normalized whenever selectedAvatar changes due to load/delete
  useEffect(() => {
    const resolvedId = selectedAvatar?.id ?? null;
    if (resolvedId !== selectedAvatarId) {
      setSelectedAvatarId(resolvedId);
    }
  }, [selectedAvatar?.id, selectedAvatarId]);

  useEffect(() => {
    setEditName(selectedAvatar?.name ?? '');
    setConfirmDeleteAvatar(false);
  }, [selectedAvatar?.id, selectedAvatar?.name]);

  // Close lightbox and clear sort flag cleanly whenever selected avatar changes
  useEffect(() => {
    setLightboxPhotoId(null);
    setIsSortingPhotos(false);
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

  const lightboxIndex = useMemo(() => {
    if (!lightboxPhotoId || !selectedAvatar) return -1;
    return selectedAvatar.photos.findIndex(
      photo => photo.id === lightboxPhotoId
    );
  }, [lightboxPhotoId, selectedAvatar]);

  // Close cleanly if the open photo disappears (e.g. refresh or deletion)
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

    // Optimistically reflect setting edits so rapid toggles never clobber one another
    setAvatars(prev =>
      prev.map(item => {
        if (item.id === targetId) {
          return {
            ...item,
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(patch.isDefault !== undefined ? { isDefault: patch.isDefault } : {}),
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
        // Scoped rollback: restore ONLY patched settings fields while preserving live item.photos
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
        // Overlapping patch on the same avatar failed; reconcile with authoritative server state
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
    if (trimmed === selectedAvatar.name) return;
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
      setConfirmDeleteAvatar(false);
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
    patch: {
      angle?: AvatarAngle;
      expression?: ExpressionTag;
      isPrimary?: boolean;
    }
  ) => {
    if (busyPhotoIdsRef.current.has(photoId)) return;

    invalidatePendingFetch();
    setPhotoBusy(photoId, true);
    setErrorMessage(null);

    if (patch.isPrimary === true) {
      reorderSeqByAvatarRef.current.set(
        avatarId,
        (reorderSeqByAvatarRef.current.get(avatarId) ?? 0) + 1
      );
      setAvatars(prev =>
        prev.map(avatar => {
          if (avatar.id !== avatarId) return avatar;
          const idx = avatar.photos.findIndex(p => p.id === photoId);
          if (idx === -1) return avatar;
          const reordered = [...avatar.photos];
          const [promoted] = reordered.splice(idx, 1);
          reordered.unshift(promoted);
          return {
            ...avatar,
            photos: reordered.map((photo, slotIdx) => ({
              ...photo,
              sortOrder: slotIdx,
              isPrimary: slotIdx === 0,
            })),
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
          if (updatedPhoto.isPrimary) {
            const others = avatar.photos
              .filter(photo => photo.id !== updatedPhoto.id)
              .map((photo, idx) => ({
                ...photo,
                isPrimary: false,
                sortOrder: idx + 1,
              }));
            return {
              ...avatar,
              photos: [
                { ...updatedPhoto, isPrimary: true, sortOrder: 0 },
                ...others,
              ],
            };
          }
          return {
            ...avatar,
            photos: avatar.photos.map(photo =>
              photo.id === updatedPhoto.id ? updatedPhoto : photo
            ),
          };
        })
      );
    } catch (err) {
      if (!mountedRef.current) return;
      setErrorMessage(getErrorMessage(err, 'Failed to update avatar photo.'));
      if (patch.isPrimary === true) {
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
    const currentPhotos = currentAvatar?.photos ?? [];
    const initialIndex = source.initialIndex;
    const nextIndex = source.index;

    if (
      typeof initialIndex !== 'number' ||
      typeof nextIndex !== 'number' ||
      initialIndex === nextIndex ||
      initialIndex < 0 ||
      nextIndex < 0 ||
      initialIndex >= currentPhotos.length ||
      nextIndex >= currentPhotos.length
    ) {
      return;
    }

    const reordered = [...currentPhotos];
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
          ? { ...avatar, photos: normalizedReordered }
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

  return (
    <div className="space-y-6 text-slate-900 dark:text-slate-100">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-slate-50">
            Face Avatars
          </h1>
          <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
            Save multi-angle face profiles with consistent lighting and framing for every thumbnail.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            void loadAvatars({ isRefresh: true });
          }}
          disabled={isRefreshing}
          aria-label="Refresh avatars"
          className="inline-flex items-center gap-2 self-start sm:self-auto px-3.5 py-2 rounded-xl text-xs font-medium bg-slate-100 hover:bg-slate-200 dark:bg-slate-800/80 dark:hover:bg-slate-700/80 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200 transition-colors disabled:opacity-50"
        >
          <RefreshCw
            className={`w-4 h-4 ${isRefreshing ? 'animate-spin' : ''}`}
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

      {/* Main Split Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left Rail: Create Form + Avatar List */}
        <aside className="lg:col-span-4 space-y-4">
          {/* New Avatar Creation Form */}
          <form
            onSubmit={handleCreateAvatar}
            className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-4 space-y-3"
          >
            <label
              htmlFor={newAvatarInputId}
              className="block text-xs font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400"
            >
              New avatar name
            </label>
            <div className="flex gap-2">
              <input
                id={newAvatarInputId}
                type="text"
                value={newAvatarName}
                onChange={e => setNewAvatarName(e.target.value)}
                placeholder="e.g. Main Host"
                maxLength={MAX_AVATAR_NAME_LENGTH}
                disabled={isCreating}
                className="flex-1 min-w-0 px-3 py-2 rounded-xl text-sm bg-slate-50 dark:bg-slate-950/80 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
              <button
                type="submit"
                disabled={isCreating || newAvatarName.trim().length === 0}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors disabled:opacity-50"
              >
                {isCreating ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Plus className="w-4 h-4" aria-hidden="true" />
                )}
                Create Avatar
              </button>
            </div>
          </form>

          {/* Avatar List */}
          <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-3 space-y-2">
            <div className="flex items-center justify-between px-1">
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400">
                Your Avatars ({avatars.length})
              </h2>
            </div>

            {isLoading ? (
              <div
                role="status"
                aria-busy="true"
                className="py-10 flex flex-col items-center justify-center gap-2 text-slate-500 dark:text-slate-400"
              >
                <Loader2
                  className="w-6 h-6 animate-spin text-indigo-400"
                  aria-hidden="true"
                />
                <span className="text-xs">Loading avatars...</span>
              </div>
            ) : avatars.length === 0 ? (
              <div className="py-8 px-4 text-center space-y-2">
                <UserCircle
                  className="w-10 h-10 mx-auto text-slate-400 dark:text-slate-600"
                  aria-hidden="true"
                />
                <p className="text-sm font-medium text-slate-700 dark:text-slate-300">
                  No avatars yet
                </p>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Create your first Face Avatar above, then add 1–5 clear photos.
                </p>
              </div>
            ) : (
              <ul className="space-y-1.5" aria-label="Face avatars list">
                {avatars.map(avatar => {
                  const previewUrl = getSafeAvatarPreviewUrl(avatar);
                  const isSelected = avatar.id === selectedAvatar?.id;
                  return (
                    <li key={avatar.id}>
                      <button
                        type="button"
                        onClick={() => setSelectedAvatarId(avatar.id)}
                        aria-current={isSelected ? 'true' : undefined}
                        className={`w-full flex items-center gap-3 p-2.5 rounded-xl border text-left transition-all ${
                          isSelected
                            ? 'bg-indigo-600/15 border-indigo-500/60 text-slate-900 dark:text-white'
                            : 'bg-slate-50 dark:bg-slate-950/50 border-slate-200 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700 text-slate-800 dark:text-slate-200'
                        }`}
                      >
                        <div className="w-11 h-11 rounded-full overflow-hidden bg-slate-200 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 flex items-center justify-center flex-shrink-0">
                          {previewUrl ? (
                            <img
                              src={previewUrl}
                              alt={avatar.name}
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <UserCircle
                              className="w-6 h-6 text-slate-400 dark:text-slate-500"
                              aria-hidden="true"
                            />
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="text-sm font-semibold truncate">
                              {avatar.name}
                            </span>
                            {avatar.isDefault && (
                              <span className="inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/20 text-amber-700 dark:text-amber-300 border border-amber-500/30 flex-shrink-0">
                                Default
                              </span>
                            )}
                          </div>
                          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                            {formatPhotoCount(avatar.photos.length)}
                          </p>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </aside>

        {/* Right Workspace: Selected Avatar Detail */}
        <section className="lg:col-span-8 space-y-6">
          {!selectedAvatar ? (
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/60 p-10 text-center space-y-3">
              <UserCircle
                className="w-12 h-12 mx-auto text-slate-400 dark:text-slate-600"
                aria-hidden="true"
              />
              <h2 className="text-lg font-semibold text-slate-800 dark:text-slate-200">
                Select or create a Face Avatar
              </h2>
              <p className="text-sm text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                Upload reference photos, tune framing presets, and preserve facial traits for consistent AI thumbnails.
              </p>
            </div>
          ) : (
            <>
              {/* Profile & Settings Card */}
              <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-5 space-y-5">
                <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
                  <form
                    onSubmit={handleRenameSubmit}
                    className="flex-1 flex flex-col sm:flex-row sm:items-end gap-2"
                  >
                    <div className="flex-1 min-w-0">
                      <label
                        htmlFor={editNameInputId}
                        className="block text-xs font-medium text-slate-600 dark:text-slate-400 mb-1"
                      >
                        Avatar name
                      </label>
                      <input
                        id={editNameInputId}
                        type="text"
                        value={editName}
                        onChange={e => setEditName(e.target.value)}
                        maxLength={MAX_AVATAR_NAME_LENGTH}
                        disabled={isSavingSettings}
                        className="w-full px-3 py-2 rounded-xl text-sm font-medium bg-slate-50 dark:bg-slate-950/80 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={
                        isSavingSettings ||
                        editName.trim().length === 0 ||
                        editName.trim() === selectedAvatar.name
                      }
                      className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-xl text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors disabled:opacity-50"
                    >
                      <Check className="w-3.5 h-3.5" aria-hidden="true" />
                      Save Name
                    </button>
                  </form>

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        void handlePatchSelectedAvatar({
                          isDefault: !selectedAvatar.isDefault,
                        });
                      }}
                      className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium border transition-colors ${
                        selectedAvatar.isDefault
                          ? 'bg-amber-500/20 border-amber-500/40 text-amber-700 dark:text-amber-200 hover:bg-amber-500/30'
                          : 'bg-slate-100 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700'
                      }`}
                    >
                      <Star className="w-3.5 h-3.5" aria-hidden="true" />
                      {selectedAvatar.isDefault
                        ? 'Default Avatar'
                        : 'Set as Default'}
                    </button>

                    {!confirmDeleteAvatar ? (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteAvatar(true)}
                        disabled={isDeletingAvatar}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-medium bg-red-500/10 hover:bg-red-500/20 border border-red-500/30 text-red-600 dark:text-red-300 transition-colors disabled:opacity-50"
                      >
                        <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                        Delete Avatar
                      </button>
                    ) : (
                      <div className="inline-flex items-center gap-1.5 rounded-xl bg-red-500/15 border border-red-500/40 px-2.5 py-1.5">
                        <span className="text-xs text-red-700 dark:text-red-200 font-medium">
                          Delete?
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            void handleDeleteSelectedAvatar();
                          }}
                          disabled={isDeletingAvatar}
                          className="px-2.5 py-1 rounded-lg text-xs font-semibold bg-red-600 hover:bg-red-500 text-white transition-colors disabled:opacity-50"
                        >
                          Confirm Delete
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteAvatar(false)}
                          disabled={isDeletingAvatar}
                          className="px-2 py-1 rounded-lg text-xs font-medium bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-300 dark:hover:bg-slate-700"
                        >
                          Cancel
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                {/* Framing Preset & Preserve Traits */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-4 border-t border-slate-200 dark:border-slate-800">
                  <div>
                    <label
                      htmlFor={framingSelectId}
                      className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400 mb-2"
                    >
                      <Sliders className="w-3.5 h-3.5 text-indigo-400" aria-hidden="true" />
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
                      className="w-full px-3 py-2 rounded-xl text-sm bg-slate-50 dark:bg-slate-950/80 border border-slate-300 dark:border-slate-700 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    >
                      {FRAMING_PRESETS.map(preset => (
                        <option key={preset} value={preset}>
                          {FRAMING_PRESET_LABELS[preset]}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <p className="text-xs font-semibold uppercase tracking-wider text-slate-600 dark:text-slate-400 mb-2">
                      Preserve identity traits
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      {PRESERVE_TRAIT_OPTIONS.map(option => {
                        const checked = Boolean(
                          selectedAvatar.preserveTraitsJson?.[option.key]
                        );
                        return (
                          <label
                            key={option.key}
                            className="inline-flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer select-none"
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={e => {
                                void handlePatchSelectedAvatar({
                                  preserveTraitsJson: {
                                    ...selectedAvatar.preserveTraitsJson,
                                    [option.key]: e.target.checked,
                                  },
                                });
                              }}
                              className="rounded border-slate-400 dark:border-slate-600 bg-slate-100 dark:bg-slate-800 text-indigo-600 focus:ring-indigo-500"
                            />
                            <span>{option.label}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                </div>
              </div>

              {/* Add Photos (5-Path Intake Panel) */}
              <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-5 space-y-3">
                <div>
                  <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                    Add Reference Photos
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                    Add 1–3 clear photos (straight-on and slight head turns) from uploads, clipboard paste, webcam, or your YouTube channel.
                  </p>
                </div>

                <AvatarAngleGuide
                  coveredAngles={selectedAvatar.photos.map(p => p.angle)}
                  defaultOpen={selectedAvatar.photos.length === 0}
                />

                <AvatarIntakePanel
                  avatarId={selectedAvatar.id}
                  remainingSlots={Math.max(
                    0,
                    GENEROUS_PHOTO_CAP - selectedAvatar.photos.length
                  )}
                  disabled={isDeletingAvatar}
                  isInternalDragActive={isSortingPhotos}
                  onPhotoAdded={handlePhotoAdded}
                />
              </div>

              {/* Photo Management Grid */}
              <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900/70 p-5 space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
                  <h2 className="text-base font-semibold text-slate-900 dark:text-slate-50">
                    Avatar Photos ({selectedAvatar.photos.length})
                  </h2>
                  {selectedAvatar.photos.length > 1 && (
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Drag the grip handle to reorder — the first photo is automatically your Primary.
                    </p>
                  )}
                </div>

                {selectedAvatar.photos.length === 0 ? (
                  <div className="py-8 text-center rounded-xl border border-dashed border-slate-300 dark:border-slate-700 text-sm text-slate-500 dark:text-slate-400">
                    No photos attached yet. Add at least one photo above to use this avatar in thumbnail generation.
                  </div>
                ) : (
                  <DragDropProvider
                    onDragStart={() => setIsSortingPhotos(true)}
                    onDragEnd={handlePhotoDragEnd}
                  >
                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-4">
                      {selectedAvatar.photos.map((photo, index) => (
                        <SortableAvatarPhotoCard
                          key={photo.id}
                          avatarId={selectedAvatar.id}
                          avatarName={selectedAvatar.name}
                          photo={photo}
                          index={index}
                          totalPhotos={selectedAvatar.photos.length}
                          isPhotoBusy={Boolean(busyPhotoIds[photo.id])}
                          onInspect={setLightboxPhotoId}
                          onRegisterInspectTrigger={registerInspectTrigger}
                          onUpdatePhoto={(aid, pid, patch) => {
                            void handleUpdatePhoto(aid, pid, patch);
                          }}
                          onDeletePhoto={(aid, pid) => {
                            void handleDeletePhoto(aid, pid);
                          }}
                        />
                      ))}
                    </div>
                  </DragDropProvider>
                )}
              </div>
            </>
          )}
        </section>
      </div>

      {selectedAvatar && (
        <AvatarPhotoLightbox
          open={lightboxIndex >= 0}
          avatarName={selectedAvatar.name}
          photos={selectedAvatar.photos}
          currentIndex={Math.max(0, lightboxIndex)}
          busyPhotoIds={busyPhotoIds}
          onOpenChange={nextOpen => {
            if (!nextOpen) {
              setLightboxPhotoId(null);
            }
          }}
          onNavigate={nextIndex => {
            const target = selectedAvatar.photos[nextIndex];
            if (target) {
              setLightboxPhotoId(target.id);
            }
          }}
          onUpdatePhoto={(photoId, input) =>
            handleUpdatePhoto(selectedAvatar.id, photoId, input)
          }
          onDeletePhoto={photoId => handleDeletePhoto(selectedAvatar.id, photoId)}
          onCloseRestoreFocus={handleLightboxCloseRestoreFocus}
        />
      )}
    </div>
  );
};

export default AvatarsPage;
