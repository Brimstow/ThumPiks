import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Camera,
  ClipboardPaste,
  FolderOpen,
  Loader2,
  Timer,
  Upload,
  X,
  Youtube,
} from 'lucide-react';
import {
  SavedAssetPickerDrawer,
  type SavedAssetPickerRole,
  type SavedAssetSelection,
} from '../../user-assets';
import {
  extractSafeClipboardImageFile,
  getErrorMessage,
  isEditableEventTarget,
  readAndValidateRasterFile,
} from '../pure/intake';
import { attachAvatarPhoto } from '../services/faceAvatarApi';
import type { FaceAvatarPhotoRecord } from '../types';
import { YouTubeImportModal } from './YouTubeImportModal';

const FACE_PICKER_ROLE: SavedAssetPickerRole = 'face';
const MAX_PICKER_BATCH = 3;
const WEBCAM_COUNTDOWN_SECONDS = 3;
const WEBCAM_JPEG_QUALITY = 0.92;
const DEFAULT_WEBCAM_WIDTH = 1280;
const DEFAULT_WEBCAM_HEIGHT = 1280;

export interface AvatarIntakePanelProps {
  avatarId: string;
  remainingSlots: number;
  onPhotoAdded: (photo: FaceAvatarPhotoRecord, warnings: string[]) => void;
  disabled?: boolean;
  enableClipboardPaste?: boolean;
  isInternalDragActive?: boolean;
}

function extractDroppedFiles(dataTransfer: DataTransfer | null): File[] {
  if (!dataTransfer) return [];
  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return Array.from(dataTransfer.files);
  }
  if (dataTransfer.items && dataTransfer.items.length > 0) {
    const extracted: File[] = [];
    for (let i = 0; i < dataTransfer.items.length; i += 1) {
      const item = dataTransfer.items[i];
      if (
        item &&
        item.kind === 'file' &&
        typeof item.getAsFile === 'function'
      ) {
        const file = item.getAsFile();
        if (file) {
          extracted.push(file);
        }
      }
    }
    return extracted;
  }
  return [];
}

function stopMediaStreamTracks(stream: MediaStream | null): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore already-stopped tracks
    }
  }
}

export const AvatarIntakePanel: React.FC<AvatarIntakePanelProps> = ({
  avatarId,
  remainingSlots,
  onPhotoAdded,
  disabled = false,
  enableClipboardPaste = true,
  isInternalDragActive = false,
}) => {
  const [isBusy, setIsBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [isFileDragOver, setIsFileDragOver] = useState(false);

  const [isPickerOpen, setIsPickerOpen] = useState(false);
  const [pendingSavedAssets, setPendingSavedAssets] = useState<
    SavedAssetSelection[]
  >([]);
  const [isYouTubeModalOpen, setIsYouTubeModalOpen] = useState(false);

  const [isWebcamOpen, setIsWebcamOpen] = useState(false);
  const [isWebcamStarting, setIsWebcamStarting] = useState(false);
  const [isWebcamReady, setIsWebcamReady] = useState(false);
  const [countdownSeconds, setCountdownSeconds] = useState<number | null>(null);

  const fileInputId = useId();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const activeStreamRef = useRef<MediaStream | null>(null);
  const webcamSessionIdRef = useRef(0);
  const countdownTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const isBusyRef = useRef(false);
  const mountedRef = useRef(true);
  const activeAvatarIdRef = useRef(avatarId);
  const avatarSessionSeqRef = useRef(0);
  const dragDepthRef = useRef(0);

  const isDisabled = disabled || remainingSlots <= 0;

  const hasFiles = useCallback(
    (e: React.DragEvent): boolean =>
      !isInternalDragActive &&
      !isDisabled &&
      Array.from(e.dataTransfer?.types ?? []).includes('Files'),
    [isInternalDragActive, isDisabled]
  );

  const resetFileDragState = useCallback(() => {
    dragDepthRef.current = 0;
    if (mountedRef.current) {
      setIsFileDragOver(false);
    }
  }, []);

  const isSessionCurrent = useCallback(
    (sessionSeq: number, targetAvatarId: string): boolean =>
      mountedRef.current &&
      sessionSeq === avatarSessionSeqRef.current &&
      activeAvatarIdRef.current === targetAvatarId,
    []
  );

  const appendWarnings = useCallback((nextWarnings: string[]) => {
    if (nextWarnings.length === 0) return;
    setWarnings(prev => {
      const merged = new Set(prev);
      for (const warning of nextWarnings) {
        if (warning.trim().length > 0) {
          merged.add(warning.trim());
        }
      }
      return Array.from(merged);
    });
  }, []);

  const clearCountdownTimer = useCallback(() => {
    if (countdownTimerRef.current !== null) {
      clearInterval(countdownTimerRef.current);
      countdownTimerRef.current = null;
    }
    if (mountedRef.current) {
      setCountdownSeconds(null);
    }
  }, []);

  const stopWebcam = useCallback(() => {
    webcamSessionIdRef.current += 1;
    clearCountdownTimer();
    stopMediaStreamTracks(activeStreamRef.current);
    activeStreamRef.current = null;
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    if (mountedRef.current) {
      setIsWebcamOpen(false);
      setIsWebcamStarting(false);
      setIsWebcamReady(false);
    }
  }, [clearCountdownTimer]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      avatarSessionSeqRef.current += 1;
      webcamSessionIdRef.current += 1;
      if (countdownTimerRef.current !== null) {
        clearInterval(countdownTimerRef.current);
        countdownTimerRef.current = null;
      }
      stopMediaStreamTracks(activeStreamRef.current);
      activeStreamRef.current = null;
      if (videoRef.current) {
        videoRef.current.srcObject = null;
      }
    };
  }, []);

  // Reset intake session cleanly whenever avatarId changes
  useEffect(() => {
    activeAvatarIdRef.current = avatarId;
    avatarSessionSeqRef.current += 1;
    isBusyRef.current = false;
    dragDepthRef.current = 0;
    stopWebcam();
    setIsBusy(false);
    setIsFileDragOver(false);
    setWarnings([]);
    setErrorMessage(null);
    setPendingSavedAssets([]);
    setIsPickerOpen(false);
    setIsYouTubeModalOpen(false);
  }, [avatarId, stopWebcam]);

  // Stop webcam and countdown unconditionally if panel becomes disabled or full
  useEffect(() => {
    if (isDisabled) {
      stopWebcam();
      resetFileDragState();
    }
  }, [isDisabled, stopWebcam, resetFileDragState]);

  // Never keep dropzone highlighted while internal card sorting is active
  useEffect(() => {
    if (isInternalDragActive) {
      resetFileDragState();
    }
  }, [isInternalDragActive, resetFileDragState]);

  // Clear dropzone highlight if user leaves the window or drops elsewhere
  useEffect(() => {
    const handleWindowCleanup = () => {
      resetFileDragState();
    };
    window.addEventListener('blur', handleWindowCleanup);
    window.addEventListener('drop', handleWindowCleanup);
    return () => {
      window.removeEventListener('blur', handleWindowCleanup);
      window.removeEventListener('drop', handleWindowCleanup);
    };
  }, [resetFileDragState]);

  // Stop webcam unconditionally on tab switch / page hide
  useEffect(() => {
    if (!isWebcamOpen) return;

    const handleVisibilityChange = () => {
      if (document.hidden) {
        stopWebcam();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [isWebcamOpen, stopWebcam]);

  // Attach active stream once <video> mounts and always null srcObject on cleanup
  useEffect(() => {
    const video = videoRef.current;
    if (isWebcamOpen && isWebcamReady && video && activeStreamRef.current) {
      video.srcObject = activeStreamRef.current;
    }
    return () => {
      if (video) {
        video.srcObject = null;
      }
    };
  }, [isWebcamOpen, isWebcamReady]);

  const attachValidatedRasterBatch = useCallback(
    async (
      files: File[],
      sourceType: 'upload' | 'clipboard',
      originLabel: 'dropped' | 'selected'
    ) => {
      if (files.length === 0 || isBusyRef.current || isDisabled) return;

      const targetAvatarId = avatarId;
      const sessionSeq = avatarSessionSeqRef.current;
      const availableSlots = Math.max(0, remainingSlots);
      if (availableSlots <= 0) return;

      isBusyRef.current = true;
      setIsBusy(true);
      setErrorMessage(null);

      try {
        const validDataUris: string[] = [];
        let firstValidationError: string | null = null;
        let skippedForCapCount = 0;

        for (const file of files) {
          if (!isSessionCurrent(sessionSeq, targetAvatarId)) return;

          if (validDataUris.length >= availableSlots) {
            skippedForCapCount += 1;
            continue;
          }

          try {
            const { dataUri } = await readAndValidateRasterFile(file);
            if (!isSessionCurrent(sessionSeq, targetAvatarId)) return;
            validDataUris.push(dataUri);
          } catch (err) {
            if (!firstValidationError) {
              firstValidationError = getErrorMessage(
                err,
                'Failed to add photo to avatar.'
              );
            }
          }
        }

        let uploadedCount = 0;
        for (const dataUri of validDataUris) {
          if (!isSessionCurrent(sessionSeq, targetAvatarId)) return;

          const result = await attachAvatarPhoto(targetAvatarId, {
            sourceType,
            imageData: dataUri,
          });
          if (!isSessionCurrent(sessionSeq, targetAvatarId)) return;

          uploadedCount += 1;
          appendWarnings(result.warnings);
          onPhotoAdded(result.photo, result.warnings);
        }

        if (skippedForCapCount > 0 && uploadedCount > 0) {
          appendWarnings([
            `Uploaded ${uploadedCount} of ${files.length} ${originLabel} photos (avatar limit reached).`,
          ]);
        }

        if (firstValidationError) {
          setErrorMessage(firstValidationError);
        }
      } catch (err) {
        if (!isSessionCurrent(sessionSeq, targetAvatarId)) return;
        setErrorMessage(
          getErrorMessage(err, 'Failed to add photo to avatar.')
        );
      } finally {
        if (sessionSeq === avatarSessionSeqRef.current) {
          isBusyRef.current = false;
          if (mountedRef.current) {
            setIsBusy(false);
          }
        }
      }
    },
    [
      avatarId,
      remainingSlots,
      isDisabled,
      isSessionCurrent,
      appendWarnings,
      onPhotoAdded,
    ]
  );

  const attachValidatedRaster = useCallback(
    async (file: File, sourceType: 'upload' | 'clipboard') => {
      await attachValidatedRasterBatch([file], sourceType, 'selected');
    },
    [attachValidatedRasterBatch]
  );

  // Path 2: Upload File (supports multi-select)
  const handleFileChange = async (
    event: React.ChangeEvent<HTMLInputElement>
  ) => {
    const selectedFiles = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (selectedFiles.length === 0) return;
    await attachValidatedRasterBatch(selectedFiles, 'upload', 'selected');
  };

  // Native OS Desktop Drag-and-Drop handlers
  const handleDragEnter = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsFileDragOver(true);
  };

  const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = 'copy';
    }
  };

  const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
    if (dragDepthRef.current === 0) return;
    if (isInternalDragActive) {
      resetFileDragState();
      return;
    }
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsFileDragOver(false);
    }
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsFileDragOver(false);

    const droppedFiles = extractDroppedFiles(e.dataTransfer);
    if (droppedFiles.length === 0) return;
    void attachValidatedRasterBatch(droppedFiles, 'upload', 'dropped');
  };

  // Path 3: Ctrl+V Clipboard Paste
  useEffect(() => {
    if (
      !enableClipboardPaste ||
      isDisabled ||
      isPickerOpen ||
      isYouTubeModalOpen
    ) {
      return;
    }

    const handlePaste = (event: ClipboardEvent) => {
      if (isBusyRef.current || isEditableEventTarget(event.target)) {
        return;
      }

      const { file, error } = extractSafeClipboardImageFile(
        event.clipboardData
      );
      if (error) {
        event.preventDefault();
        setErrorMessage(error);
        return;
      }
      if (!file) {
        return;
      }

      event.preventDefault();
      void attachValidatedRaster(file, 'clipboard');
    };

    document.addEventListener('paste', handlePaste);
    return () => {
      document.removeEventListener('paste', handlePaste);
    };
  }, [
    enableClipboardPaste,
    isDisabled,
    isPickerOpen,
    isYouTubeModalOpen,
    attachValidatedRaster,
  ]);

  // Path 1: Pick Existing (SavedAssetPickerDrawer)
  const handleOpenPicker = () => {
    if (isDisabled || isBusyRef.current) return;
    if (isWebcamOpen) {
      stopWebcam();
    }
    setErrorMessage(null);
    setPendingSavedAssets([]);
    setIsPickerOpen(true);
  };

  const handlePickerDismiss = () => {
    setIsPickerOpen(false);
    setPendingSavedAssets([]);
  };

  const handlePickerConfirm = async () => {
    const targetAvatarId = avatarId;
    const sessionSeq = avatarSessionSeqRef.current;
    const chosen = pendingSavedAssets.slice(
      0,
      Math.min(MAX_PICKER_BATCH, Math.max(0, remainingSlots))
    );
    setIsPickerOpen(false);
    setPendingSavedAssets([]);

    if (chosen.length === 0 || isBusyRef.current) {
      return;
    }

    isBusyRef.current = true;
    setIsBusy(true);
    setErrorMessage(null);

    try {
      for (const item of chosen) {
        if (!isSessionCurrent(sessionSeq, targetAvatarId)) return;

        const result = await attachAvatarPhoto(targetAvatarId, {
          sourceType: item.source,
          sourceAssetId: item.id,
        });
        if (!isSessionCurrent(sessionSeq, targetAvatarId)) return;

        appendWarnings(result.warnings);
        onPhotoAdded(result.photo, result.warnings);
      }
    } catch (err) {
      if (!isSessionCurrent(sessionSeq, targetAvatarId)) return;
      setErrorMessage(
        getErrorMessage(err, 'Failed to attach one or more saved faces.')
      );
    } finally {
      if (sessionSeq === avatarSessionSeqRef.current) {
        isBusyRef.current = false;
        if (mountedRef.current) {
          setIsBusy(false);
        }
      }
    }
  };

  // Path 4: Webcam Snap
  const handleOpenWebcam = async () => {
    if (isDisabled || isBusyRef.current) return;
    if (isWebcamOpen) {
      stopWebcam();
      return;
    }

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      setErrorMessage('Webcam capture is not supported in this browser.');
      return;
    }

    const targetAvatarId = avatarId;
    const avatarSeq = avatarSessionSeqRef.current;
    const sessionId = webcamSessionIdRef.current + 1;
    webcamSessionIdRef.current = sessionId;
    setErrorMessage(null);
    setIsWebcamOpen(true);
    setIsWebcamStarting(true);
    setIsWebcamReady(false);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: DEFAULT_WEBCAM_WIDTH },
          height: { ideal: DEFAULT_WEBCAM_HEIGHT },
        },
      });

      // If unmounted, closed, switched avatar, or superseded mid-getUserMedia, stop tracks immediately
      if (
        !isSessionCurrent(avatarSeq, targetAvatarId) ||
        webcamSessionIdRef.current !== sessionId
      ) {
        stopMediaStreamTracks(stream);
        return;
      }

      activeStreamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
      setIsWebcamStarting(false);
      setIsWebcamReady(true);
    } catch (err) {
      if (
        !isSessionCurrent(avatarSeq, targetAvatarId) ||
        webcamSessionIdRef.current !== sessionId
      ) {
        return;
      }
      setIsWebcamOpen(false);
      setIsWebcamStarting(false);
      setIsWebcamReady(false);
      setErrorMessage(
        getErrorMessage(
          err,
          'Could not access webcam. Please check camera permissions.'
        )
      );
    }
  };

  const captureWebcamFrame = useCallback(async () => {
    if (isDisabled || isBusyRef.current || !videoRef.current) return;

    const targetAvatarId = avatarId;
    const sessionSeq = avatarSessionSeqRef.current;
    const video = videoRef.current;
    const width = video.videoWidth || DEFAULT_WEBCAM_WIDTH;
    const height = video.videoHeight || DEFAULT_WEBCAM_HEIGHT;

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      setErrorMessage('Unable to capture frame from webcam.');
      return;
    }

    ctx.drawImage(video, 0, 0, width, height);
    const imageData = canvas.toDataURL('image/jpeg', WEBCAM_JPEG_QUALITY);

    isBusyRef.current = true;
    setIsBusy(true);
    setErrorMessage(null);

    try {
      const result = await attachAvatarPhoto(targetAvatarId, {
        sourceType: 'webcam',
        imageData,
      });
      if (!isSessionCurrent(sessionSeq, targetAvatarId)) return;

      appendWarnings(result.warnings);
      onPhotoAdded(result.photo, result.warnings);
      stopWebcam();
    } catch (err) {
      if (!isSessionCurrent(sessionSeq, targetAvatarId)) return;
      setErrorMessage(
        getErrorMessage(err, 'Failed to save webcam photo.')
      );
    } finally {
      if (sessionSeq === avatarSessionSeqRef.current) {
        isBusyRef.current = false;
        if (mountedRef.current) {
          setIsBusy(false);
        }
      }
    }
  }, [
    avatarId,
    isDisabled,
    isSessionCurrent,
    appendWarnings,
    onPhotoAdded,
    stopWebcam,
  ]);

  const handleStartCountdownSnap = () => {
    if (
      !isWebcamReady ||
      isDisabled ||
      isBusyRef.current ||
      countdownTimerRef.current !== null
    ) {
      return;
    }

    const targetAvatarId = avatarId;
    const sessionSeq = avatarSessionSeqRef.current;
    let remaining = WEBCAM_COUNTDOWN_SECONDS;
    setCountdownSeconds(remaining);

    countdownTimerRef.current = setInterval(() => {
      if (!isSessionCurrent(sessionSeq, targetAvatarId)) {
        clearCountdownTimer();
        return;
      }

      remaining -= 1;
      if (remaining <= 0) {
        clearCountdownTimer();
        void captureWebcamFrame();
      } else if (mountedRef.current) {
        setCountdownSeconds(remaining);
      }
    }, 1000);
  };

  // Path 5: YouTube Auto-Import
  const handleYouTubeImported = (
    photos: FaceAvatarPhotoRecord[],
    importWarnings: string[]
  ) => {
    appendWarnings(importWarnings);
    photos.forEach((photo, index) => {
      const photoWarnings = index === photos.length - 1 ? importWarnings : [];
      onPhotoAdded(photo, photoWarnings);
    });
  };

  return (
    <div
      data-testid="avatar-intake-dropzone"
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`relative rounded-xl border-2 border-dashed p-3.5 space-y-3 transition-colors ${
        isFileDragOver
          ? 'border-indigo-500 bg-indigo-500/10 ring-2 ring-indigo-500/40'
          : 'border-slate-300 dark:border-slate-700/80 bg-slate-50/40 dark:bg-slate-950/30'
      }`}
    >
      {isFileDragOver && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-xl bg-indigo-950/80 backdrop-blur-[1px]">
          <div className="inline-flex items-center gap-2 rounded-full bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-lg ring-2 ring-indigo-300/60">
            <Upload className="w-4 h-4" aria-hidden="true" />
            <span>Drop photos to upload (JPG, PNG, WebP)</span>
          </div>
        </div>
      )}

      {!isDisabled && (
        <p className="text-xs text-slate-600 dark:text-slate-400">
          Drop photos here from your desktop, or click Upload File
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={handleOpenPicker}
          disabled={isDisabled || isBusy}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-100 transition-colors disabled:opacity-50"
        >
          <FolderOpen className="w-4 h-4 text-indigo-400" aria-hidden="true" />
          Pick Existing
        </button>

        <button
          type="button"
          onClick={() => fileInputRef.current?.click()}
          disabled={isDisabled || isBusy}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-indigo-600 hover:bg-indigo-500 text-white transition-colors disabled:opacity-50"
        >
          {isBusy ? (
            <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
          ) : (
            <Upload className="w-4 h-4" aria-hidden="true" />
          )}
          Upload File
        </button>

        <input
          id={fileInputId}
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/jpeg,image/png,image/webp"
          aria-label="Upload face photo"
          onChange={handleFileChange}
          disabled={isDisabled || isBusy}
          className="sr-only"
        />

        <button
          type="button"
          onClick={() => {
            void handleOpenWebcam();
          }}
          disabled={isDisabled || isBusy}
          aria-expanded={isWebcamOpen}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-100 transition-colors disabled:opacity-50"
        >
          <Camera className="w-4 h-4 text-emerald-400" aria-hidden="true" />
          Webcam Snap
        </button>

        <button
          type="button"
          onClick={() => {
            if (isWebcamOpen) {
              stopWebcam();
            }
            setErrorMessage(null);
            setIsYouTubeModalOpen(true);
          }}
          disabled={isDisabled || isBusy}
          className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-100 transition-colors disabled:opacity-50"
        >
          <Youtube className="w-4 h-4 text-red-400" aria-hidden="true" />
          YouTube Import
        </button>

        {enableClipboardPaste && !isDisabled && (
          <span className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-md text-[11px] text-gray-400 bg-gray-900/60 border border-gray-800">
            <ClipboardPaste className="w-3.5 h-3.5 text-gray-400" aria-hidden="true" />
            <span>or press Ctrl+V to paste</span>
          </span>
        )}
      </div>

      {isWebcamOpen && (
        <div className="rounded-xl border border-gray-700 bg-gray-900/90 p-3.5 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-gray-200 flex items-center gap-1.5">
              <Camera className="w-4 h-4 text-emerald-400" aria-hidden="true" />
              Webcam Capture
            </span>
            <button
              type="button"
              onClick={stopWebcam}
              aria-label="Close webcam"
              className="p-1 rounded-md text-gray-400 hover:text-white hover:bg-gray-800 transition-colors"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          <div className="relative aspect-square max-w-xs mx-auto rounded-lg overflow-hidden bg-black border border-gray-800">
            <video
              ref={videoRef}
              playsInline
              muted
              autoPlay
              aria-label="Webcam preview"
              className="w-full h-full object-cover"
            >
              <track kind="captions" />
            </video>
            {isWebcamStarting && (
              <div className="absolute inset-0 flex items-center justify-center bg-black/60 text-xs text-gray-200 gap-2">
                <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                <span>Starting camera...</span>
              </div>
            )}
            {countdownSeconds !== null && (
              <div
                aria-live="assertive"
                className="absolute inset-0 flex items-center justify-center bg-black/45 text-5xl font-bold text-white"
              >
                {countdownSeconds}
              </div>
            )}
          </div>

          <div className="flex items-center justify-center gap-2">
            <button
              type="button"
              onClick={handleStartCountdownSnap}
              disabled={!isWebcamReady || isBusy || countdownSeconds !== null}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-emerald-600 hover:bg-emerald-500 text-white transition-colors disabled:opacity-50"
            >
              <Timer className="w-4 h-4" aria-hidden="true" />
              3-2-1 Snap
            </button>
            <button
              type="button"
              onClick={() => {
                void captureWebcamFrame();
              }}
              disabled={!isWebcamReady || isBusy || countdownSeconds !== null}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-medium bg-gray-800 hover:bg-gray-700 border border-gray-700 text-gray-100 transition-colors disabled:opacity-50"
            >
              Snap Now
            </button>
          </div>
        </div>
      )}

      {warnings.length > 0 && (
        <div
          role="status"
          className="flex items-start justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-200"
        >
          <div className="flex items-start gap-2 min-w-0">
            <AlertTriangle
              className="w-4 h-4 flex-shrink-0 mt-0.5 text-amber-400"
              aria-hidden="true"
            />
            <ul className="space-y-0.5 list-disc list-inside">
              {warnings.map(warning => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
          </div>
          <button
            type="button"
            onClick={() => setWarnings([])}
            aria-label="Dismiss warnings"
            className="p-1 rounded text-amber-300 hover:bg-amber-500/20 flex-shrink-0"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      {errorMessage && (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2.5 text-xs text-red-200"
        >
          <div className="flex items-start gap-2 min-w-0">
            <AlertCircle
              className="w-4 h-4 flex-shrink-0 mt-0.5 text-red-400"
              aria-hidden="true"
            />
            <span>{errorMessage}</span>
          </div>
          <button
            type="button"
            onClick={() => setErrorMessage(null)}
            aria-label="Dismiss error"
            className="p-1 rounded text-red-300 hover:bg-red-500/20 flex-shrink-0"
          >
            <X className="w-3.5 h-3.5" aria-hidden="true" />
          </button>
        </div>
      )}

      <SavedAssetPickerDrawer
        isOpen={isPickerOpen}
        role={FACE_PICKER_ROLE}
        maxSelect={Math.min(MAX_PICKER_BATCH, Math.max(0, remainingSlots))}
        selected={pendingSavedAssets}
        onSelect={setPendingSavedAssets}
        onClose={handlePickerDismiss}
        onConfirm={() => {
          void handlePickerConfirm();
        }}
      />

      <YouTubeImportModal
        isOpen={isYouTubeModalOpen}
        avatarId={avatarId}
        remainingSlots={remainingSlots}
        onClose={() => setIsYouTubeModalOpen(false)}
        onImported={handleYouTubeImported}
      />
    </div>
  );
};

export default AvatarIntakePanel;
