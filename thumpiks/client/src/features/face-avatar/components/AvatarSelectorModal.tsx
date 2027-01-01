import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Loader2,
  RefreshCw,
  Sparkles,
  UserCircle,
  X,
} from 'lucide-react';
import { trapFocusKeyDown } from '../../../utils/focusTrap';
import { isImeComposing } from '../../../utils/keyboardGuards';
import { toggleModifierExclusiveByAxis } from '../pure/avatarChain';
import {
  EXPRESSION_LABELS,
  formatPhotoCount,
  getPhotoExpressionLabel,
  getSafeAvatarPreviewUrl,
  getSafePhotoUrl,
  isReferencePoolPhoto,
} from '../pure/display';
import { getErrorMessage, isAbortError } from '../pure/intake';
import { listFaceAvatars } from '../services/faceAvatarApi';
import {
  EXPRESSION_TAGS,
  type AvatarModifierToken,
  type AvatarSelectionSummary,
  type ExpressionTag,
  type FaceAvatarRecord,
} from '../types';

const QUICK_CHAIN_MODIFIERS: ReadonlyArray<{
  token: AvatarModifierToken;
  label: string;
}> = [
  { token: 'clean-shaven', label: 'Clean-Shaven' },
  { token: 'stubble', label: 'Stubble' },
  { token: 'goatee', label: 'Goatee' },
  { token: 'full-beard', label: 'Full Beard' },
  { token: 'glasses', label: 'Glasses' },
  { token: 'no-glasses', label: 'No Glasses' },
  { token: 'no-piercings', label: 'No Piercings' },
];

export interface AvatarSelectorModalProps {
  isOpen: boolean;
  selectedAvatar: AvatarSelectionSummary | null;
  onSelect: (selection: AvatarSelectionSummary | null) => void;
  onClose: () => void;
}

export const AvatarSelectorModal: React.FC<AvatarSelectorModalProps> = ({
  isOpen,
  selectedAvatar,
  onSelect,
  onClose,
}) => {
  const [avatars, setAvatars] = useState<FaceAvatarRecord[]>([]);
  const [pickedAvatarId, setPickedAvatarId] = useState<string | null>(
    selectedAvatar?.id ?? null
  );
  const [expression, setExpression] = useState<ExpressionTag | ''>(
    selectedAvatar?.expression ?? ''
  );
  const [selectedPhotoId, setSelectedPhotoId] = useState<string | null>(
    selectedAvatar?.photoId ?? null
  );
  const [selectedModifiers, setSelectedModifiers] = useState<
    AvatarModifierToken[]
  >(selectedAvatar?.modifiers ?? []);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  const titleId = useId();
  const expressionSelectId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const pointerDownOnBackdropRef = useRef(false);
  const fetchSeqRef = useRef(0);
  const selectedAvatarRef = useRef(selectedAvatar);
  selectedAvatarRef.current = selectedAvatar;

  // Sync draft selection ONLY on open/close transitions so prop changes while open never steal focus or wipe draft edits
  useEffect(() => {
    if (!isOpen) {
      setErrorMessage(null);
      setIsLoading(false);
      return;
    }

    const initial = selectedAvatarRef.current;
    setPickedAvatarId(initial?.id ?? null);
    setExpression(initial?.expression ?? '');
    setSelectedPhotoId(initial?.photoId ?? null);
    setSelectedModifiers(initial?.modifiers ?? []);

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    dialogRef.current?.focus();

    return () => {
      if (previousFocusRef.current?.isConnected) {
        previousFocusRef.current.focus();
      }
    };
  }, [isOpen]);

  // Document-level Escape fallback (guards against double-handling if React onKeyDown already prevented default)
  useEffect(() => {
    if (!isOpen) return;

    const handleDocumentKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.defaultPrevented || isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };

    document.addEventListener('keydown', handleDocumentKeyDown);
    return () => {
      document.removeEventListener('keydown', handleDocumentKeyDown);
    };
  }, [isOpen, onClose]);

  // Load avatars with AbortController + cleanup on close/unmount
  useEffect(() => {
    if (!isOpen) return;

    let cancelled = false;
    const controller = new AbortController();
    const seq = fetchSeqRef.current + 1;
    fetchSeqRef.current = seq;

    const fetchAvatars = async () => {
      setIsLoading(true);
      setErrorMessage(null);
      try {
        const list = await listFaceAvatars({ signal: controller.signal });
        if (
          cancelled ||
          controller.signal.aborted ||
          seq !== fetchSeqRef.current
        ) {
          return;
        }
        setAvatars(Array.isArray(list) ? list : []);
      } catch (err) {
        if (
          cancelled ||
          controller.signal.aborted ||
          isAbortError(err) ||
          seq !== fetchSeqRef.current
        ) {
          return;
        }
        setAvatars([]);
        setErrorMessage(
          getErrorMessage(err, 'Could not load your avatars. Please try again.')
        );
      } finally {
        if (
          !cancelled &&
          !controller.signal.aborted &&
          seq === fetchSeqRef.current
        ) {
          setIsLoading(false);
        }
      }
    };

    void fetchAvatars();

    return () => {
      cancelled = true;
      fetchSeqRef.current += 1;
      controller.abort();
    };
  }, [isOpen, retryNonce]);

  const pickedAvatar = useMemo(
    () =>
      avatars.find(
        avatar => avatar.id === pickedAvatarId && avatar.photos.length > 0
      ) ?? null,
    [avatars, pickedAvatarId]
  );

  if (!isOpen) {
    return null;
  }

  const handleDialogKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Tab') {
      trapFocusKeyDown(event, dialogRef.current);
      return;
    }
    if (event.key === 'Escape') {
      if (event.defaultPrevented || isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  const handleConfirm = () => {
    if (!pickedAvatar) return;
    const pickedPhoto = selectedPhotoId
      ? (pickedAvatar.photos.find(p => p.id === selectedPhotoId) ?? null)
      : null;
    const photoPreview = pickedPhoto ? getSafePhotoUrl(pickedPhoto) : null;
    const photoLabel = pickedPhoto
      ? getPhotoExpressionLabel(pickedPhoto)
      : undefined;
    const summary: AvatarSelectionSummary = {
      id: pickedAvatar.id,
      name: pickedAvatar.name,
      previewUrl: photoPreview ?? getSafeAvatarPreviewUrl(pickedAvatar),
      photoCount: pickedAvatar.photos.length,
      ...(expression ? { expression } : {}),
      ...(pickedPhoto ? { photoId: pickedPhoto.id } : {}),
      ...(photoLabel ? { photoLabel } : {}),
      ...(selectedModifiers.length > 0
        ? { modifiers: selectedModifiers }
        : {}),
    };
    onSelect(summary);
    onClose();
  };

  const handleClear = () => {
    onSelect(null);
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-[65] bg-black/70 flex items-center justify-center p-4"
      role="presentation"
      onPointerDown={e => {
        pointerDownOnBackdropRef.current = e.target === e.currentTarget;
      }}
      onMouseDown={e => {
        pointerDownOnBackdropRef.current = e.target === e.currentTarget;
      }}
      onClick={e => {
        const startedOnBackdrop = pointerDownOnBackdropRef.current;
        pointerDownOnBackdropRef.current = false;
        if (startedOnBackdrop && e.target === e.currentTarget) {
          onClose();
        }
      }}
      onKeyDown={handleDialogKeyDown}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="w-full max-w-2xl max-h-[85vh] bg-gray-900 border border-gray-700 rounded-2xl shadow-2xl flex flex-col text-white overflow-hidden focus:outline-none"
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-gray-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0">
            <Sparkles
              className="w-5 h-5 text-indigo-400 flex-shrink-0"
              aria-hidden="true"
            />
            <h2
              id={titleId}
              className="text-base font-semibold text-white truncate"
            >
              Select Face Avatar
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close avatar selector"
            className="p-1.5 rounded-lg text-gray-300 hover:bg-gray-800 hover:text-white transition-colors"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {isLoading ? (
            <div
              role="status"
              aria-busy="true"
              className="py-12 flex flex-col items-center justify-center gap-2 text-gray-300"
            >
              <Loader2
                className="w-6 h-6 animate-spin text-indigo-400"
                aria-hidden="true"
              />
              <span className="text-sm">Loading your avatars...</span>
            </div>
          ) : errorMessage ? (
            <div className="py-10 px-4 text-center space-y-3">
              <div
                role="alert"
                className="inline-flex items-center gap-2 text-sm text-red-300 font-medium"
              >
                <AlertCircle className="w-4 h-4 flex-shrink-0" aria-hidden="true" />
                <span>{errorMessage}</span>
              </div>
              <div>
                <button
                  type="button"
                  onClick={() => setRetryNonce(prev => prev + 1)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-gray-800 hover:bg-gray-700 text-white border border-gray-700 transition-colors"
                >
                  <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                  Retry
                </button>
              </div>
            </div>
          ) : avatars.length === 0 ? (
            <div className="py-10 px-4 text-center space-y-3">
              <UserCircle
                className="w-10 h-10 mx-auto text-gray-500"
                aria-hidden="true"
              />
              <p className="text-sm text-gray-300 max-w-sm mx-auto">
                You have not created a Face Avatar yet. Create one with 1–5 photos to reuse your likeness across thumbnails.
              </p>
              <a
                href="/dashboard/avatars"
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors"
              >
                Create Avatar
              </a>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                {avatars.map(avatar => {
                  const previewUrl = getSafeAvatarPreviewUrl(avatar);
                  const hasNoPhotos = avatar.photos.length === 0;
                  const isSelected =
                    !hasNoPhotos && pickedAvatarId === avatar.id;

                  return (
                    <div
                      key={avatar.id}
                      className={`rounded-xl border overflow-hidden flex flex-col transition-all ${
                        isSelected
                          ? 'border-indigo-400 bg-indigo-500/15 ring-2 ring-indigo-500/40'
                          : hasNoPhotos
                            ? 'border-gray-800 bg-gray-900/60 opacity-80'
                            : 'border-gray-700 bg-gray-800/70 hover:border-gray-500'
                      }`}
                    >
                      <button
                        type="button"
                        disabled={hasNoPhotos}
                        aria-pressed={isSelected}
                        onClick={() => {
                          if (avatar.id !== pickedAvatarId) {
                            setSelectedPhotoId(null);
                            setSelectedModifiers([]);
                          }
                          setPickedAvatarId(avatar.id);
                        }}
                        className="flex-1 flex flex-col text-left focus:outline-none focus:ring-2 focus:ring-inset focus:ring-indigo-400 disabled:cursor-not-allowed"
                      >
                        <div className="relative aspect-square w-full bg-gray-950 flex items-center justify-center overflow-hidden">
                          {previewUrl ? (
                            <img
                              src={previewUrl}
                              alt={avatar.name}
                              className="w-full h-full object-cover"
                              loading="lazy"
                            />
                          ) : (
                            <UserCircle
                              className="w-10 h-10 text-gray-600"
                              aria-hidden="true"
                            />
                          )}
                          {avatar.isDefault && (
                            <span className="absolute top-2 left-2 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/90 text-gray-950 shadow">
                              Default
                            </span>
                          )}
                          {isSelected && (
                            <span
                              aria-hidden="true"
                              className="absolute top-2 right-2 w-6 h-6 rounded-full bg-indigo-600 text-white flex items-center justify-center shadow"
                            >
                              <Check className="w-3.5 h-3.5" />
                            </span>
                          )}
                        </div>
                        <div className="px-3 py-2.5 space-y-0.5 w-full">
                          <p className="text-xs font-semibold text-white truncate">
                            {avatar.name}
                          </p>
                          <p className="text-[11px] text-gray-400">
                            {formatPhotoCount(avatar.photos.length)}
                          </p>
                        </div>
                      </button>

                      {hasNoPhotos && (
                        <div className="px-3 pb-2.5 pt-0.5 flex items-center justify-between gap-1 text-[11px] text-amber-300 border-t border-gray-800/80">
                          <span>Add a photo first</span>
                          <a
                            href="/dashboard/avatars"
                            className="text-indigo-300 hover:text-indigo-200 underline font-medium"
                          >
                            Manage Avatars
                          </a>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Saved Shots & Variants Strip */}
              {pickedAvatar &&
                pickedAvatar.photos.some(p => !isReferencePoolPhoto(p) || p.sourceType === 'photo_variant') && (
                  <div className="pt-3 border-t border-gray-800 space-y-2">
                    <p className="text-xs font-medium text-gray-300">
                      Saved shot or variant (optional)
                    </p>
                    <div className="flex items-center gap-2 overflow-x-auto pb-1">
                      <button
                        type="button"
                        aria-pressed={selectedPhotoId === null}
                        onClick={() => setSelectedPhotoId(null)}
                        className={`flex-shrink-0 px-3 py-2 rounded-lg border text-[11px] font-medium transition-colors ${
                          selectedPhotoId === null
                            ? 'border-indigo-400 bg-indigo-500/20 text-indigo-100'
                            : 'border-gray-700 bg-gray-800 text-gray-300 hover:border-gray-500'
                        }`}
                      >
                        Auto (Refs)
                      </button>
                      {pickedAvatar.photos
                        .filter(
                          p =>
                            !isReferencePoolPhoto(p) ||
                            p.sourceType === 'photo_variant'
                        )
                        .map(shot => {
                          const shotUrl = getSafePhotoUrl(shot);
                          const shotLabel = getPhotoExpressionLabel(shot);
                          const active = selectedPhotoId === shot.id;
                          return (
                            <button
                              key={shot.id}
                              type="button"
                              aria-pressed={active}
                              onClick={() => setSelectedPhotoId(shot.id)}
                              className={`flex-shrink-0 w-16 rounded-lg border overflow-hidden text-left transition-all ${
                                active
                                  ? 'border-indigo-400 ring-2 ring-indigo-500/40'
                                  : 'border-gray-700 bg-gray-800 hover:border-gray-500'
                              }`}
                            >
                              {shotUrl && (
                                <img
                                  src={shotUrl}
                                  alt={shotLabel}
                                  className="w-16 h-12 object-cover object-top"
                                />
                              )}
                              <span className="block px-1 py-0.5 text-[10px] text-gray-200 truncate">
                                {shotLabel}
                              </span>
                            </button>
                          );
                        })}
                    </div>
                  </div>
                )}

              {/* Quick Chain Modifiers */}
              {pickedAvatar && (
                <div className="pt-3 border-t border-gray-800 space-y-2">
                  <p className="text-xs font-medium text-gray-300">
                    Appearance chain overrides (optional)
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {QUICK_CHAIN_MODIFIERS.map(item => {
                      const active = selectedModifiers.includes(item.token);
                      return (
                        <button
                          key={item.token}
                          type="button"
                          aria-pressed={active}
                          onClick={() =>
                            setSelectedModifiers(prev =>
                              toggleModifierExclusiveByAxis(prev, item.token)
                            )
                          }
                          className={`px-2.5 py-1 rounded-full text-[11px] font-medium border transition-colors ${
                            active
                              ? 'bg-indigo-600 border-indigo-400 text-white'
                              : 'bg-gray-800 border-gray-700 text-gray-300 hover:border-gray-500'
                          }`}
                        >
                          {item.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Expression Selector */}
              <div className="pt-3 border-t border-gray-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <label
                  htmlFor={expressionSelectId}
                  className="text-xs font-medium text-gray-300"
                >
                  Expression (optional)
                </label>
                <select
                  id={expressionSelectId}
                  value={expression}
                  onChange={e =>
                    setExpression(e.target.value as ExpressionTag | '')
                  }
                  className="sm:w-52 px-3 py-2 rounded-lg text-xs bg-gray-800 border border-gray-700 text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  <option value="">Auto (match prompt)</option>
                  {EXPRESSION_TAGS.map(tag => (
                    <option key={tag} value={tag}>
                      {EXPRESSION_LABELS[tag]}
                    </option>
                  ))}
                </select>
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-gray-800 flex items-center justify-between gap-3 bg-gray-900/95">
          <div>
            {selectedAvatar && (
              <button
                type="button"
                onClick={handleClear}
                className="px-3 py-2 rounded-lg text-xs font-medium text-red-300 hover:bg-red-500/15 transition-colors"
              >
                Clear Avatar
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3.5 py-2 rounded-lg text-xs font-medium bg-gray-800 hover:bg-gray-700 text-gray-200 transition-colors"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={!pickedAvatar}
              onClick={handleConfirm}
              className="px-4 py-2 rounded-lg text-xs font-semibold bg-indigo-600 hover:bg-indigo-500 text-white transition-colors disabled:opacity-50"
            >
              Use Avatar
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default AvatarSelectorModal;
