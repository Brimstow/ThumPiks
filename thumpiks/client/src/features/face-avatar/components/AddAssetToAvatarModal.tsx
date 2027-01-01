import React, { useEffect, useId, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Image as ImageIcon,
  Loader2,
  Plus,
  RefreshCw,
  UserCircle,
  X,
} from 'lucide-react';
import { isSafeAssetUrl } from '../../user-assets';
import { formatPhotoCount, getSafeAvatarPreviewUrl } from '../pure/display';
import { getErrorMessage, isAbortError } from '../pure/intake';
import {
  attachAvatarPhoto,
  createFaceAvatar,
  listFaceAvatars,
} from '../services/faceAvatarApi';
import type { FaceAvatarRecord } from '../types';

export interface AddAssetToAvatarModalProps {
  open: boolean;
  asset: { id: string; url: string; name?: string | null } | null;
  onOpenChange: (open: boolean) => void;
  onAttached?: (avatarName: string, warnings: string[]) => void;
}

interface AttachedResult {
  avatarId: string;
  avatarName: string;
  warnings: string[];
}

export const AddAssetToAvatarModal: React.FC<AddAssetToAvatarModalProps> = ({
  open,
  asset,
  onOpenChange,
  onAttached,
}) => {
  const isDialogOpen = open && asset !== null;
  const assetId = asset?.id ?? null;

  const [avatars, setAvatars] = useState<FaceAvatarRecord[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [attachingAvatarId, setAttachingAvatarId] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [newAvatarName, setNewAvatarName] = useState('');
  const [attachedResult, setAttachedResult] = useState<AttachedResult | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);

  const createInputId = useId();
  const fetchSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset transient feedback whenever modal closes or switches to a different asset
  useEffect(() => {
    if (!isDialogOpen) {
      setLoadError(null);
      setActionError(null);
      setAttachingAvatarId(null);
      setIsCreating(false);
      setNewAvatarName('');
      setAttachedResult(null);
      return;
    }
    setActionError(null);
    setAttachedResult(null);
    setNewAvatarName('');
  }, [isDialogOpen, assetId]);

  // Fetch user's Face Avatars on open with AbortController cleanup
  useEffect(() => {
    if (!isDialogOpen) return;

    let cancelled = false;
    const controller = new AbortController();
    const seq = fetchSeqRef.current + 1;
    fetchSeqRef.current = seq;

    const loadAvatars = async () => {
      setIsLoading(true);
      setLoadError(null);
      try {
        const list = await listFaceAvatars({ signal: controller.signal });
        if (
          cancelled ||
          controller.signal.aborted ||
          seq !== fetchSeqRef.current
        ) {
          return;
        }
        setAvatars(list);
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
        setLoadError(
          getErrorMessage(err, 'Could not load your Face Avatars. Please try again.')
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

    void loadAvatars();

    return () => {
      cancelled = true;
      fetchSeqRef.current += 1;
      controller.abort();
    };
  }, [isDialogOpen, retryNonce]);

  const isBusy = attachingAvatarId !== null || isCreating;

  const handleAttachToExisting = async (avatar: FaceAvatarRecord) => {
    if (!asset || isBusy) return;

    setAttachingAvatarId(avatar.id);
    setActionError(null);
    try {
      const { photo, warnings } = await attachAvatarPhoto(avatar.id, {
        sourceType: 'user_asset',
        sourceAssetId: asset.id,
      });
      if (!mountedRef.current) return;

      setAvatars(prev =>
        prev.map(item =>
          item.id === avatar.id
            ? { ...item, photos: [...item.photos, photo] }
            : item
        )
      );
      setAttachedResult({
        avatarId: avatar.id,
        avatarName: avatar.name,
        warnings,
      });
      onAttached?.(avatar.name, warnings);
    } catch (err) {
      if (!mountedRef.current) return;
      setActionError(
        getErrorMessage(err, 'Could not add this upload to the selected avatar.')
      );
    } finally {
      if (mountedRef.current) {
        setAttachingAvatarId(null);
      }
    }
  };

  const handleCreateAndAttach = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!asset || isBusy) return;

    const trimmedName = newAvatarName.trim();
    if (!trimmedName) return;

    setIsCreating(true);
    setActionError(null);
    try {
      const created = await createFaceAvatar({ name: trimmedName });
      if (!mountedRef.current) return;

      // Preserve the created avatar immediately so a failed attach does not force duplicate creation
      setAvatars(prev => [created, ...prev]);
      setNewAvatarName('');

      const { photo, warnings } = await attachAvatarPhoto(created.id, {
        sourceType: 'user_asset',
        sourceAssetId: asset.id,
      });
      if (!mountedRef.current) return;

      setAvatars(prev =>
        prev.map(item =>
          item.id === created.id
            ? { ...item, photos: [...item.photos, photo] }
            : item
        )
      );
      setAttachedResult({
        avatarId: created.id,
        avatarName: created.name,
        warnings,
      });
      onAttached?.(created.name, warnings);
    } catch (err) {
      if (!mountedRef.current) return;
      setActionError(
        getErrorMessage(err, 'Could not create and attach to the new Face Avatar.')
      );
    } finally {
      if (mountedRef.current) {
        setIsCreating(false);
      }
    }
  };

  if (!asset) {
    return <Dialog.Root open={false} onOpenChange={onOpenChange} />;
  }

  const safeAssetUrl = isSafeAssetUrl(asset.url) ? asset.url.trim() : null;
  const assetLabel = asset.name?.trim() || 'Selected upload';

  return (
    <Dialog.Root open={isDialogOpen} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[90] bg-black/75 backdrop-blur-sm" />
        <Dialog.Content
          aria-modal="true"
          className="fixed left-1/2 top-1/2 z-[95] w-[calc(100%-2rem)] max-w-lg max-h-[85vh] -translate-x-1/2 -translate-y-1/2 rounded-2xl border border-slate-700 bg-[#0F172A] text-slate-100 shadow-2xl flex flex-col overflow-hidden outline-none"
        >
          {/* Header */}
          <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-slate-800">
            <div className="flex items-center gap-2.5 min-w-0">
              <UserCircle
                className="w-5 h-5 text-indigo-400 flex-shrink-0"
                aria-hidden="true"
              />
              <div className="min-w-0">
                <Dialog.Title className="text-base font-semibold text-white truncate">
                  Add to Face Avatar
                </Dialog.Title>
                <Dialog.Description className="text-xs text-slate-400 truncate">
                  Link this upload to a Face Avatar without re-uploading.
                </Dialog.Description>
              </div>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                aria-label="Close modal"
                className="p-1.5 rounded-lg text-slate-400 hover:bg-slate-800 hover:text-white transition-colors"
              >
                <X className="w-5 h-5" aria-hidden="true" />
              </button>
            </Dialog.Close>
          </div>

          {/* Body */}
          <div className="flex-1 overflow-y-auto p-5 space-y-4">
            {/* Selected Upload Preview */}
            <div className="flex items-center gap-3.5 p-3 rounded-xl bg-slate-900/80 border border-slate-800">
              <div className="w-14 h-14 rounded-lg bg-slate-950 border border-slate-800 overflow-hidden flex items-center justify-center flex-shrink-0">
                {safeAssetUrl ? (
                  <img
                    src={safeAssetUrl}
                    alt={assetLabel}
                    className="w-full h-full object-cover"
                    draggable={false}
                  />
                ) : (
                  <ImageIcon
                    className="w-6 h-6 text-slate-600"
                    aria-hidden="true"
                  />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-white truncate">
                  {assetLabel}
                </p>
                <p className="text-xs text-slate-400 mt-0.5">
                  Non-destructive link from My Uploads
                </p>
              </div>
            </div>

            {/* Success State */}
            {attachedResult && (
              <div
                role="status"
                aria-live="polite"
                className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-3.5 space-y-2"
              >
                <div className="flex items-start gap-2.5">
                  <CheckCircle2
                    className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5"
                    aria-hidden="true"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium text-emerald-200">
                      Added to &ldquo;{attachedResult.avatarName}&rdquo;
                    </p>
                    <p className="text-xs text-emerald-300/80 mt-0.5">
                      You can add it to another avatar or open your Face Avatars page.
                    </p>
                  </div>
                </div>

                {attachedResult.warnings.length > 0 && (
                  <div className="rounded-lg bg-amber-500/10 border border-amber-500/30 p-2.5 flex items-start gap-2">
                    <AlertTriangle
                      className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5"
                      aria-hidden="true"
                    />
                    <ul className="list-disc list-inside text-xs text-amber-200 space-y-0.5">
                      {attachedResult.warnings.map((warning, idx) => (
                        <li key={`${idx}-${warning}`}>{warning}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

            {/* Action Error */}
            {actionError && (
              <div
                role="alert"
                className="flex items-start gap-2.5 rounded-xl border border-red-500/40 bg-red-500/10 p-3 text-sm text-red-300"
              >
                <AlertCircle
                  className="w-4 h-4 text-red-400 flex-shrink-0 mt-0.5"
                  aria-hidden="true"
                />
                <span>{actionError}</span>
              </div>
            )}

            {/* Avatar List */}
            {isLoading ? (
              <div
                role="status"
                aria-busy="true"
                className="py-8 flex flex-col items-center justify-center gap-2 text-slate-400"
              >
                <Loader2
                  className="w-5 h-5 animate-spin text-indigo-400"
                  aria-hidden="true"
                />
                <span className="text-xs">Loading your Face Avatars...</span>
              </div>
            ) : loadError ? (
              <div className="py-6 px-4 text-center space-y-3 rounded-xl border border-slate-800 bg-slate-900/50">
                <div
                  role="alert"
                  className="inline-flex items-center gap-2 text-sm text-red-300"
                >
                  <AlertCircle
                    className="w-4 h-4 flex-shrink-0"
                    aria-hidden="true"
                  />
                  <span>{loadError}</span>
                </div>
                <div>
                  <button
                    type="button"
                    onClick={() => setRetryNonce(prev => prev + 1)}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-white border border-slate-700 transition-colors"
                  >
                    <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" />
                    Retry
                  </button>
                </div>
              </div>
            ) : avatars.length === 0 ? (
              <div className="py-4 px-3 rounded-xl border border-dashed border-slate-700 bg-slate-900/40 text-center">
                <p className="text-sm font-medium text-slate-200">
                  No Face Avatars yet
                </p>
                <p className="text-xs text-slate-400 mt-1">
                  Create your first Face Avatar below to attach this upload right away.
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                  Your Face Avatars
                </p>
                <ul className="space-y-2">
                  {avatars.map(avatar => {
                    const previewUrl = getSafeAvatarPreviewUrl(avatar);
                    const isAttachingThis = attachingAvatarId === avatar.id;
                    const justAddedHere = attachedResult?.avatarId === avatar.id;

                    return (
                      <li
                        key={avatar.id}
                        className="flex items-center justify-between gap-3 p-2.5 rounded-xl border border-slate-800 bg-slate-900/70 hover:border-slate-700 transition-colors"
                      >
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="w-10 h-10 rounded-lg bg-slate-950 border border-slate-800 overflow-hidden flex items-center justify-center flex-shrink-0">
                            {previewUrl ? (
                              <img
                                src={previewUrl}
                                alt={avatar.name}
                                className="w-full h-full object-cover"
                                draggable={false}
                              />
                            ) : (
                              <UserCircle
                                className="w-5 h-5 text-slate-500"
                                aria-hidden="true"
                              />
                            )}
                          </div>
                          <div className="min-w-0">
                            <p className="text-sm font-medium text-white truncate">
                              {avatar.name}
                            </p>
                            <p className="text-xs text-slate-400">
                              {formatPhotoCount(avatar.photos.length)}
                            </p>
                          </div>
                        </div>

                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            void handleAttachToExisting(avatar);
                          }}
                          className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors disabled:opacity-50 ${
                            justAddedHere
                              ? 'bg-emerald-600/20 border border-emerald-500/40 text-emerald-200 hover:bg-emerald-600/30'
                              : 'bg-indigo-600 hover:bg-indigo-500 text-white'
                          }`}
                        >
                          {isAttachingThis ? (
                            <>
                              <Loader2
                                className="w-3.5 h-3.5 animate-spin"
                                aria-hidden="true"
                              />
                              Adding...
                            </>
                          ) : (
                            'Add'
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}

            {/* Inline Create New Face Avatar */}
            <form
              onSubmit={event => {
                void handleCreateAndAttach(event);
              }}
              className="pt-3 border-t border-slate-800 space-y-2"
            >
              <label
                htmlFor={createInputId}
                className="flex items-center gap-1.5 text-xs font-semibold text-indigo-300"
              >
                <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                Create new Face Avatar
              </label>
              <div className="flex items-center gap-2">
                <input
                  id={createInputId}
                  type="text"
                  aria-label="New Face Avatar name"
                  placeholder="Person name (e.g. Alex Host)"
                  value={newAvatarName}
                  onChange={e => setNewAvatarName(e.target.value)}
                  disabled={isBusy}
                  maxLength={80}
                  className="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500 disabled:opacity-50"
                />
                <button
                  type="submit"
                  disabled={isBusy || newAvatarName.trim().length === 0}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 px-3.5 py-2 text-xs font-semibold text-white transition-colors disabled:opacity-50 whitespace-nowrap"
                >
                  {isCreating ? (
                    <>
                      <Loader2
                        className="w-3.5 h-3.5 animate-spin"
                        aria-hidden="true"
                      />
                      Creating...
                    </>
                  ) : (
                    'Create & Add'
                  )}
                </button>
              </div>
            </form>
          </div>

          {/* Footer */}
          <div className="flex items-center justify-between gap-3 px-5 py-3.5 border-t border-slate-800 bg-slate-950/70">
            <a
              href="/dashboard/avatars"
              className="inline-flex items-center gap-1.5 text-xs font-medium text-indigo-300 hover:text-indigo-200 transition-colors"
            >
              <span>Open Face Avatars</span>
              <ExternalLink className="w-3.5 h-3.5" aria-hidden="true" />
            </a>
            <Dialog.Close asChild>
              <button
                type="button"
                className="px-4 py-2 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 transition-colors"
              >
                {attachedResult ? 'Done' : 'Cancel'}
              </button>
            </Dialog.Close>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
};

export default AddAssetToAvatarModal;
