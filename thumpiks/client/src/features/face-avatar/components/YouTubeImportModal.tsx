import React, {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AlertCircle,
  Check,
  Crop,
  ExternalLink,
  Loader2,
  Search,
  X,
  Youtube,
} from 'lucide-react';
import { isSafeAssetUrl } from '../../user-assets';
import { trapFocusKeyDown } from '../../../utils/focusTrap';
import { isImeComposing } from '../../../utils/keyboardGuards';
import {
  getErrorMessage,
  isAbortError,
  YOUTUBE_CROP_PRESETS,
  type YouTubeCropPresetId,
} from '../pure/intake';
import {
  commitYouTubeVideo,
  previewYouTubeChannel,
} from '../services/faceAvatarApi';
import type {
  FaceAvatarPhotoRecord,
  NormalizedCropRect,
  YouTubeChannelPreview,
} from '../types';

const MAX_YOUTUBE_BATCH_SELECT = 5;

export interface YouTubeImportModalProps {
  isOpen: boolean;
  avatarId: string;
  remainingSlots: number;
  onClose: () => void;
  onImported: (photos: FaceAvatarPhotoRecord[], warnings: string[]) => void;
}

export const YouTubeImportModal: React.FC<YouTubeImportModalProps> = ({
  isOpen,
  avatarId,
  remainingSlots,
  onClose,
  onImported,
}) => {
  const [channelInput, setChannelInput] = useState('');
  const [preview, setPreview] = useState<YouTubeChannelPreview | null>(null);
  const [selectedVideoIds, setSelectedVideoIds] = useState<string[]>([]);
  const [cropPresetId, setCropPresetId] = useState<YouTubeCropPresetId>('full');
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [importProgress, setImportProgress] = useState<{
    current: number;
    total: number;
  } | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const titleId = useId();
  const channelInputId = useId();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const pointerDownOnBackdropRef = useRef(false);
  const mountedRef = useRef(true);
  const activeAvatarIdRef = useRef(avatarId);
  const modalSessionSeqRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);
  const previewRequestSeqRef = useRef(0);
  const isImportingRef = useRef(false);

  const maxSelectable = Math.min(
    MAX_YOUTUBE_BATCH_SELECT,
    Math.max(0, remainingSlots)
  );

  const safeVideos = useMemo(() => {
    if (!preview) return [];
    return preview.videos.filter(video => isSafeAssetUrl(video.previewUrl));
  }, [preview]);

  const safeChannelThumbnailUrl = useMemo(() => {
    if (!preview?.channelThumbnailUrl) return null;
    return isSafeAssetUrl(preview.channelThumbnailUrl)
      ? preview.channelThumbnailUrl
      : null;
  }, [preview]);

  const selectedCropPreset = useMemo(
    () =>
      YOUTUBE_CROP_PRESETS.find(preset => preset.id === cropPresetId) ??
      YOUTUBE_CROP_PRESETS[0],
    [cropPresetId]
  );

  const abortActivePreview = useCallback(() => {
    previewRequestSeqRef.current += 1;
    if (previewAbortRef.current) {
      previewAbortRef.current.abort();
      previewAbortRef.current = null;
    }
    if (mountedRef.current) {
      setIsLoadingPreview(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      modalSessionSeqRef.current += 1;
      previewRequestSeqRef.current += 1;
      if (previewAbortRef.current) {
        previewAbortRef.current.abort();
        previewAbortRef.current = null;
      }
    };
  }, []);

  // Reset modal session cleanly whenever target avatarId changes
  useEffect(() => {
    activeAvatarIdRef.current = avatarId;
    modalSessionSeqRef.current += 1;
    isImportingRef.current = false;
    abortActivePreview();
    setChannelInput('');
    setPreview(null);
    setCropPresetId('full');
    setSelectedVideoIds([]);
    setIsImporting(false);
    setImportProgress(null);
    setErrorMessage(null);
  }, [avatarId, abortActivePreview]);

  useEffect(() => {
    if (!isOpen) {
      abortActivePreview();
      setErrorMessage(null);
      setImportProgress(null);
      setSelectedVideoIds([]);
      return;
    }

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
  }, [isOpen, abortActivePreview]);

  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (event.defaultPrevented || isImeComposing(event)) return;
      event.preventDefault();
      event.stopPropagation();
      if (isImporting) return;
      onClose();
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen, isImporting, onClose]);

  if (!isOpen) {
    return null;
  }

  const handleDialogKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    trapFocusKeyDown(event, dialogRef.current);
  };

  const handleFetchPreview = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = channelInput.trim();
    if (!trimmed) {
      setErrorMessage(
        'Enter a YouTube @handle, UC... channel ID, or channel URL.'
      );
      return;
    }
    if (isImportingRef.current) return;

    // Abort any previous in-flight search so newer searches never lock or race
    if (previewAbortRef.current) {
      previewAbortRef.current.abort();
      previewAbortRef.current = null;
    }

    const controller = new AbortController();
    previewAbortRef.current = controller;
    const requestSeq = previewRequestSeqRef.current + 1;
    previewRequestSeqRef.current = requestSeq;
    const sessionSeq = modalSessionSeqRef.current;

    setIsLoadingPreview(true);
    setErrorMessage(null);
    setSelectedVideoIds([]);

    try {
      const result = await previewYouTubeChannel(trimmed, {
        signal: controller.signal,
      });
      if (
        !mountedRef.current ||
        requestSeq !== previewRequestSeqRef.current ||
        sessionSeq !== modalSessionSeqRef.current
      ) {
        return;
      }

      setPreview(result);
      const validVideoCount = result.videos.filter(video =>
        isSafeAssetUrl(video.previewUrl)
      ).length;
      if (validVideoCount === 0) {
        setErrorMessage('No recent video thumbnails were found for this channel.');
      }
    } catch (err) {
      if (
        isAbortError(err) ||
        !mountedRef.current ||
        requestSeq !== previewRequestSeqRef.current ||
        sessionSeq !== modalSessionSeqRef.current
      ) {
        return;
      }
      setPreview(null);
      setErrorMessage(
        getErrorMessage(
          err,
          'Could not load YouTube channel thumbnails. Please try again.'
        )
      );
    } finally {
      if (previewAbortRef.current === controller) {
        previewAbortRef.current = null;
      }
      if (
        mountedRef.current &&
        requestSeq === previewRequestSeqRef.current &&
        sessionSeq === modalSessionSeqRef.current
      ) {
        setIsLoadingPreview(false);
      }
    }
  };

  const handleToggleVideo = (videoId: string) => {
    if (isImportingRef.current) return;
    setErrorMessage(null);

    setSelectedVideoIds(prev => {
      if (prev.includes(videoId)) {
        return prev.filter(id => id !== videoId);
      }
      if (prev.length >= maxSelectable) {
        setErrorMessage(
          maxSelectable === 0
            ? 'This avatar has reached its photo limit.'
            : `You can select up to ${maxSelectable} thumbnail${maxSelectable === 1 ? '' : 's'} at a time.`
        );
        return prev;
      }
      return [...prev, videoId];
    });
  };

  const handleImportSelected = async () => {
    const toImport = selectedVideoIds.slice(0, maxSelectable);
    const previewToken = preview?.previewToken;
    if (
      isImportingRef.current ||
      toImport.length === 0 ||
      maxSelectable === 0 ||
      !previewToken
    ) {
      return;
    }

    abortActivePreview();
    isImportingRef.current = true;
    setIsImporting(true);
    setErrorMessage(null);

    const targetAvatarId = avatarId;
    const sessionSeq = modalSessionSeqRef.current;
    const crop: NormalizedCropRect | undefined = selectedCropPreset.crop;
    const importedPhotos: FaceAvatarPhotoRecord[] = [];
    const collectedWarnings: string[] = [];
    const committedIds = new Set<string>();
    let commitError: string | null = null;

    const isStillCurrent = () =>
      mountedRef.current &&
      sessionSeq === modalSessionSeqRef.current &&
      activeAvatarIdRef.current === targetAvatarId;

    try {
      for (let index = 0; index < toImport.length; index += 1) {
        if (!isStillCurrent()) {
          break;
        }
        const videoId = toImport[index];
        setImportProgress({
          current: index + 1,
          total: toImport.length,
        });

        try {
          const payload = crop
            ? { videoId, previewToken, crop }
            : { videoId, previewToken };
          const result = await commitYouTubeVideo(targetAvatarId, payload);
          if (!isStillCurrent()) {
            break;
          }
          committedIds.add(videoId);
          importedPhotos.push(result.photo);
          if (result.warnings.length > 0) {
            collectedWarnings.push(...result.warnings);
          }
        } catch (err) {
          if (!isStillCurrent()) {
            break;
          }
          commitError = getErrorMessage(
            err,
            'Failed to import one or more YouTube thumbnails.'
          );
          break;
        }
      }
    } finally {
      if (sessionSeq === modalSessionSeqRef.current) {
        isImportingRef.current = false;
        if (mountedRef.current) {
          setIsImporting(false);
          setImportProgress(null);
        }
      }
    }

    if (!isStillCurrent()) {
      return;
    }

    if (importedPhotos.length > 0) {
      onImported(importedPhotos, collectedWarnings);
    }

    if (commitError) {
      if (committedIds.size > 0) {
        setSelectedVideoIds(prev => prev.filter(id => !committedIds.has(id)));
      }
      setErrorMessage(commitError);
      return;
    }

    setSelectedVideoIds([]);
    onClose();
  };

  const cropBoxStyle = (crop: NormalizedCropRect | undefined) =>
    crop
      ? {
          left: `${crop.x * 100}%`,
          top: `${crop.y * 100}%`,
          width: `${crop.width * 100}%`,
          height: `${crop.height * 100}%`,
        }
      : undefined;

  return (
    <div
      className="fixed inset-0 z-[70] bg-black/70 flex items-center justify-center p-4"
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
        if (startedOnBackdrop && e.target === e.currentTarget && !isImporting) {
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
        className="w-full max-w-3xl max-h-[90vh] bg-gray-900 border border-gray-700 rounded-xl shadow-2xl flex flex-col text-white overflow-hidden focus:outline-none"
      >
        <div className="px-5 py-4 border-b border-gray-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <Youtube className="w-5 h-5 text-red-400 flex-shrink-0" aria-hidden="true" />
            <h2 id={titleId} className="text-base font-semibold text-white truncate">
              Import Face Photos from YouTube
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isImporting}
            aria-label="Close YouTube import modal"
            className="p-1.5 rounded-md text-gray-300 hover:bg-gray-800 hover:text-white transition-colors disabled:opacity-50"
          >
            <X className="w-5 h-5" aria-hidden="true" />
          </button>
        </div>

        <div className="p-5 overflow-y-auto space-y-4 flex-1">
          <form onSubmit={handleFetchPreview} className="space-y-2">
            <label
              htmlFor={channelInputId}
              className="block text-xs font-medium text-gray-300"
            >
              YouTube channel (@handle, UC... channel ID, or channel URL)
            </label>
            <div className="flex flex-col sm:flex-row gap-2">
              <input
                id={channelInputId}
                type="text"
                value={channelInput}
                onChange={e => setChannelInput(e.target.value)}
                placeholder="@yourchannel or https://www.youtube.com/@yourchannel"
                disabled={isImporting}
                className="flex-1 px-3 py-2 rounded-lg bg-gray-800 border border-gray-700 text-sm text-white placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
              <button
                type="submit"
                disabled={isImporting}
                className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-indigo-600 hover:bg-indigo-500 text-white transition-colors disabled:opacity-50"
              >
                {isLoadingPreview ? (
                  <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                ) : (
                  <Search className="w-4 h-4" aria-hidden="true" />
                )}
                Fetch Thumbnails
              </button>
            </div>
          </form>

          {errorMessage && (
            <div
              role="alert"
              className="flex items-start gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2.5 text-xs text-red-200"
            >
              <AlertCircle className="w-4 h-4 flex-shrink-0 mt-0.5 text-red-400" aria-hidden="true" />
              <span>{errorMessage}</span>
            </div>
          )}

          {preview && (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3 rounded-lg bg-gray-800/70 border border-gray-700/80 px-3.5 py-2.5">
                <div className="flex items-center gap-2.5 min-w-0">
                  {safeChannelThumbnailUrl && (
                    <img
                      src={safeChannelThumbnailUrl}
                      alt={preview.channelTitle}
                      className="w-8 h-8 rounded-full object-cover flex-shrink-0 border border-gray-700"
                    />
                  )}
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-white truncate">
                      {preview.channelTitle}
                    </p>
                    <p className="text-xs text-gray-400">
                      Select up to {maxSelectable} thumbnail
                      {maxSelectable === 1 ? '' : 's'} ({selectedVideoIds.length}/
                      {maxSelectable} selected)
                    </p>
                  </div>
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5 text-xs font-medium text-gray-300">
                  <Crop className="w-3.5 h-3.5 text-indigo-400" aria-hidden="true" />
                  <span>Face crop region</span>
                </div>
                <div
                  className="flex flex-wrap gap-2"
                  role="group"
                  aria-label="Face crop preset"
                >
                  {YOUTUBE_CROP_PRESETS.map(preset => {
                    const isActive = preset.id === cropPresetId;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        aria-pressed={isActive}
                        disabled={isImporting}
                        onClick={() => setCropPresetId(preset.id)}
                        title={preset.description}
                        className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                          isActive
                            ? 'bg-indigo-600/25 border-indigo-400 text-indigo-100'
                            : 'bg-gray-800 border-gray-700 text-gray-300 hover:bg-gray-700'
                        }`}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {safeVideos.length > 0 && (
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  {safeVideos.map(video => {
                    const isSelected = selectedVideoIds.includes(video.videoId);
                    const boxStyle = isSelected
                      ? cropBoxStyle(selectedCropPreset.crop)
                      : undefined;
                    return (
                      <button
                        key={video.videoId}
                        type="button"
                        aria-pressed={isSelected}
                        disabled={isImporting}
                        onClick={() => handleToggleVideo(video.videoId)}
                        className={`group relative flex flex-col rounded-lg overflow-hidden border text-left transition-all ${
                          isSelected
                            ? 'border-indigo-400 ring-2 ring-indigo-500/40 bg-indigo-950/30'
                            : 'border-gray-700 bg-gray-800/60 hover:border-gray-500'
                        }`}
                      >
                        <div className="relative aspect-video w-full bg-gray-950 overflow-hidden">
                          <img
                            src={video.previewUrl}
                            alt={video.title || `YouTube video ${video.videoId}`}
                            className="w-full h-full object-cover"
                            loading="lazy"
                          />
                          {boxStyle && (
                            <span
                              aria-hidden="true"
                              style={boxStyle}
                              className="absolute border-2 border-dashed border-amber-300 bg-amber-300/15 pointer-events-none"
                            />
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
                        <span className="px-2.5 py-2 text-xs text-gray-200 line-clamp-2">
                          {video.title || video.videoId}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <p className="text-[11px] text-gray-400 leading-relaxed pt-2 border-t border-gray-800">
            YouTube thumbnail import uses the YouTube API Services. By using this
            feature you agree to the{' '}
            <a
              href="https://www.youtube.com/t/terms"
              target="_blank"
              rel="noopener noreferrer"
              className="text-indigo-300 hover:text-indigo-200 underline inline-flex items-center gap-0.5"
            >
              YouTube Terms of Service
              <ExternalLink className="w-3 h-3" aria-hidden="true" />
            </a>{' '}
            and{' '}
            <a
              href="https://policies.google.com/privacy"
              target="_blank"
              rel="noopener noreferrer"
              className="text-indigo-300 hover:text-indigo-200 underline inline-flex items-center gap-0.5"
            >
              Google Privacy Policy
              <ExternalLink className="w-3 h-3" aria-hidden="true" />
            </a>
            . Only import photos of yourself or subjects you have rights to use.
          </p>
        </div>

        <div className="px-5 py-3.5 border-t border-gray-800 flex items-center justify-between gap-3 bg-gray-900/95">
          <span className="text-xs text-gray-400" aria-live="polite">
            {importProgress
              ? `Importing ${importProgress.current} of ${importProgress.total}...`
              : `${selectedVideoIds.length} selected`}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={isImporting}
              className="px-3.5 py-2 rounded-lg text-sm font-medium bg-gray-800 hover:bg-gray-700 text-gray-200 transition-colors disabled:opacity-50"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleImportSelected}
              disabled={
                isImporting ||
                selectedVideoIds.length === 0 ||
                maxSelectable === 0
              }
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg text-sm font-medium bg-indigo-600 hover:bg-indigo-500 text-white transition-colors disabled:opacity-50"
            >
              {isImporting && (
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
              )}
              Import Selected
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default YouTubeImportModal;
