import React from 'react';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import '@testing-library/jest-dom';
import {
  detectAllowedRasterMagicBytes,
  extractSafeClipboardImageFile,
  isEditableEventTarget,
  MAX_AVATAR_UPLOAD_BYTES,
  UNSUPPORTED_RASTER_MESSAGE,
} from '../pure/intake';
import * as apiUtils from '../../../utils/api';
import * as faceAvatarApi from '../services/faceAvatarApi';
import { AvatarIntakePanel } from '../components/AvatarIntakePanel';
import { YouTubeImportModal } from '../components/YouTubeImportModal';
import type { FaceAvatarPhotoRecord, YouTubeChannelPreview } from '../types';
import type {
  SavedAssetPickerDrawerProps,
  SavedAssetSelection,
} from '../../user-assets';

let latestDrawerProps: SavedAssetPickerDrawerProps | null = null;

jest.mock('../../user-assets', () => {
  const actual = jest.requireActual('../../user-assets');
  const reactActual = jest.requireActual<typeof import('react')>('react');
  const MockSavedAssetPickerDrawer = (props: SavedAssetPickerDrawerProps) => {
    latestDrawerProps = props;
    reactActual.useEffect(() => {
      if (!props.isOpen) return;
      const handleKeyDown = (e: KeyboardEvent) => {
        if (e.key === 'Escape') {
          props.onClose();
        }
      };
      document.addEventListener('keydown', handleKeyDown);
      return () => {
        document.removeEventListener('keydown', handleKeyDown);
      };
    }, [props.isOpen, props.onClose]);

    if (!props.isOpen) return null;
    return (
      <div role="dialog" aria-label="Mock Saved Asset Picker">
        <span data-testid="mock-picker-role">{props.role}</span>
        <span data-testid="mock-picker-max">{props.maxSelect}</span>
        <button
          type="button"
          aria-label="Close saved asset picker"
          onClick={props.onClose}
        >
          Close
        </button>
        <button
          type="button"
          onClick={() => {
            const chosen: SavedAssetSelection[] = [
              {
                source: 'user_asset',
                id: 'ua-face-1',
                url: 'https://cdn.example.com/face-1.png',
                name: 'Uploaded Face 1',
              },
              {
                source: 'brand_photo',
                id: 'bp-headshot-1',
                url: 'https://cdn.example.com/brand-1.jpg',
                name: 'Brand Headshot 1',
              },
            ];
            props.onSelect(chosen);
          }}
        >
          Select Mock Saved Assets
        </button>
        <button type="button" onClick={props.onConfirm ?? props.onClose}>
          Done
        </button>
      </div>
    );
  };
  return {
    ...actual,
    SavedAssetPickerDrawer: MockSavedAssetPickerDrawer,
  };
});

jest.mock('../services/faceAvatarApi', () => {
  const actual = jest.requireActual('../services/faceAvatarApi');
  return {
    ...actual,
    attachAvatarPhoto: jest.fn(),
    previewYouTubeChannel: jest.fn(),
    commitYouTubeVideo: jest.fn(),
  };
});

const mockAttachAvatarPhoto =
  faceAvatarApi.attachAvatarPhoto as jest.MockedFunction<
    typeof faceAvatarApi.attachAvatarPhoto
  >;
const mockPreviewYouTubeChannel =
  faceAvatarApi.previewYouTubeChannel as jest.MockedFunction<
    typeof faceAvatarApi.previewYouTubeChannel
  >;
const mockCommitYouTubeVideo =
  faceAvatarApi.commitYouTubeVideo as jest.MockedFunction<
    typeof faceAvatarApi.commitYouTubeVideo
  >;

const PNG_HEADER_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const JPEG_HEADER_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const WEBP_HEADER_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
]);
const WAV_HEADER_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
]);
const HEIC_HEADER_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63,
]);
const GIF_HEADER_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
const SVG_BYTES = Uint8Array.from(
  '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
  char => char.charCodeAt(0)
);

function makeMockPhoto(
  overrides: Partial<FaceAvatarPhotoRecord> = {}
): FaceAvatarPhotoRecord {
  return {
    id: 'photo-1',
    avatarId: 'avatar-1',
    sourceType: 'upload',
    sourceAssetRefId: null,
    rawUrl: 'https://res.cloudinary.com/demo/image/upload/v1/face.png',
    bakedUrl: null,
    angle: 'front',
    expression: 'neutral',
    qualityScore: 0.92,
    isPrimary: true,
    sortOrder: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeBinaryFile(bytes: Uint8Array, name: string, type: string): File {
  const file = new File([bytes], name, { type });
  Object.defineProperty(file, 'arrayBuffer', {
    configurable: true,
    value: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  });
  Object.defineProperty(file, 'slice', {
    configurable: true,
    value: (start = 0, end = bytes.length) => {
      const sliced = bytes.subarray(start, end);
      return {
        arrayBuffer: async () =>
          sliced.buffer.slice(
            sliced.byteOffset,
            sliced.byteOffset + sliced.byteLength
          ),
      };
    },
  });
  return file;
}

function makeMockClipboardData(
  items: Array<{ kind: string; type: string; file?: File | null }>
): DataTransfer {
  const dataTransferItems = items.map(entry => ({
    kind: entry.kind,
    type: entry.type,
    getAsFile: () => entry.file ?? null,
  }));
  const files = items
    .map(entry => entry.file)
    .filter((f): f is File => Boolean(f));
  return {
    items: dataTransferItems,
    files,
  } as unknown as DataTransfer;
}

describe('pure/intake helpers', () => {
  describe('detectAllowedRasterMagicBytes', () => {
    it('detects JPEG, PNG, and WebP magic bytes', () => {
      expect(detectAllowedRasterMagicBytes(JPEG_HEADER_BYTES)).toBe('image/jpeg');
      expect(detectAllowedRasterMagicBytes(PNG_HEADER_BYTES)).toBe('image/png');
      expect(detectAllowedRasterMagicBytes(WEBP_HEADER_BYTES)).toBe('image/webp');
    });

    it('rejects HEIC, SVG, GIF, RIFF....WAVE, and empty/arbitrary bytes', () => {
      expect(detectAllowedRasterMagicBytes(HEIC_HEADER_BYTES)).toBeNull();
      expect(detectAllowedRasterMagicBytes(SVG_BYTES)).toBeNull();
      expect(detectAllowedRasterMagicBytes(GIF_HEADER_BYTES)).toBeNull();
      expect(detectAllowedRasterMagicBytes(WAV_HEADER_BYTES)).toBeNull();
      expect(detectAllowedRasterMagicBytes(new Uint8Array([]))).toBeNull();
      expect(detectAllowedRasterMagicBytes(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    });
  });

  describe('isEditableEventTarget', () => {
    it('returns true for input, textarea, select, and contenteditable targets', () => {
      const input = document.createElement('input');
      const textarea = document.createElement('textarea');
      const select = document.createElement('select');
      const editableDiv = document.createElement('div');
      editableDiv.setAttribute('contenteditable', 'true');
      const childSpan = document.createElement('span');
      editableDiv.appendChild(childSpan);

      expect(isEditableEventTarget(input)).toBe(true);
      expect(isEditableEventTarget(textarea)).toBe(true);
      expect(isEditableEventTarget(select)).toBe(true);
      expect(isEditableEventTarget(editableDiv)).toBe(true);
      expect(isEditableEventTarget(childSpan)).toBe(true);
    });

    it('returns false for non-editable elements and null', () => {
      const div = document.createElement('div');
      const button = document.createElement('button');
      expect(isEditableEventTarget(div)).toBe(false);
      expect(isEditableEventTarget(button)).toBe(false);
      expect(isEditableEventTarget(null)).toBe(false);
    });
  });

  describe('extractSafeClipboardImageFile', () => {
    it('accepts PNG, JPEG, and WebP files under the size cap', () => {
      const pngFile = makeBinaryFile(PNG_HEADER_BYTES, 'clip.png', 'image/png');
      const jpegFile = makeBinaryFile(JPEG_HEADER_BYTES, 'clip.jpg', 'image/jpeg');
      const webpFile = makeBinaryFile(WEBP_HEADER_BYTES, 'clip.webp', 'image/webp');

      expect(
        extractSafeClipboardImageFile(
          makeMockClipboardData([{ kind: 'file', type: 'image/png', file: pngFile }])
        )
      ).toEqual({ file: pngFile, error: null });

      expect(
        extractSafeClipboardImageFile(
          makeMockClipboardData([{ kind: 'file', type: 'image/jpeg', file: jpegFile }])
        )
      ).toEqual({ file: jpegFile, error: null });

      expect(
        extractSafeClipboardImageFile(
          makeMockClipboardData([{ kind: 'file', type: 'image/webp', file: webpFile }])
        )
      ).toEqual({ file: webpFile, error: null });
    });

    it('rejects image/svg+xml clipboard items explicitly', () => {
      const svgFile = makeBinaryFile(SVG_BYTES, 'vector.svg', 'image/svg+xml');
      const result = extractSafeClipboardImageFile(
        makeMockClipboardData([
          { kind: 'file', type: 'image/svg+xml', file: svgFile },
        ])
      );
      expect(result.file).toBeNull();
      expect(result.error).toMatch(/svg/i);
    });

    it('accepts files up to 7 MiB and rejects files larger than 7 MiB', () => {
      expect(MAX_AVATAR_UPLOAD_BYTES).toBe(7 * 1024 * 1024);

      const exactMaxFile = makeBinaryFile(PNG_HEADER_BYTES, 'exact7.png', 'image/png');
      Object.defineProperty(exactMaxFile, 'size', {
        value: MAX_AVATAR_UPLOAD_BYTES,
      });
      expect(
        extractSafeClipboardImageFile(
          makeMockClipboardData([
            { kind: 'file', type: 'image/png', file: exactMaxFile },
          ])
        )
      ).toEqual({ file: exactMaxFile, error: null });

      const oversizedFile = makeBinaryFile(PNG_HEADER_BYTES, 'huge.png', 'image/png');
      Object.defineProperty(oversizedFile, 'size', {
        value: MAX_AVATAR_UPLOAD_BYTES + 1,
      });
      const result = extractSafeClipboardImageFile(
        makeMockClipboardData([
          { kind: 'file', type: 'image/png', file: oversizedFile },
        ])
      );
      expect(result.file).toBeNull();
      expect(result.error).toBe('Image must be 7 MB or smaller.');
    });

    it('ignores plain text clipboard items without error', () => {
      const result = extractSafeClipboardImageFile(
        makeMockClipboardData([{ kind: 'string', type: 'text/plain' }])
      );
      expect(result).toEqual({ file: null, error: null });
    });
  });
});

describe('AvatarIntakePanel', () => {
  const originalMediaDevices = navigator.mediaDevices;

  beforeEach(() => {
    jest.clearAllMocks();
    latestDrawerProps = null;
  });

  afterEach(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: originalMediaDevices,
    });
  });

  it('attaches selected user_asset and brand_photo items from Pick Existing drawer', async () => {
    const onPhotoAdded = jest.fn();
    mockAttachAvatarPhoto
      .mockResolvedValueOnce({
        photo: makeMockPhoto({ id: 'p-ua', sourceType: 'user_asset' }),
        warnings: [],
      })
      .mockResolvedValueOnce({
        photo: makeMockPhoto({ id: 'p-bp', sourceType: 'brand_photo' }),
        warnings: ['Low lighting detected'],
      });

    render(
      <AvatarIntakePanel
        avatarId="avatar-1"
        remainingSlots={5}
        onPhotoAdded={onPhotoAdded}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /pick existing/i }));
    expect(screen.getByTestId('mock-picker-role')).toHaveTextContent('face');
    expect(screen.getByTestId('mock-picker-max')).toHaveTextContent('3');
    expect(latestDrawerProps?.isOpen).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: /select mock saved assets/i }));
    fireEvent.click(screen.getByRole('button', { name: /^done$/i }));

    await waitFor(() => {
      expect(mockAttachAvatarPhoto).toHaveBeenCalledTimes(2);
    });

    expect(mockAttachAvatarPhoto).toHaveBeenNthCalledWith(1, 'avatar-1', {
      sourceType: 'user_asset',
      sourceAssetId: 'ua-face-1',
    });
    expect(mockAttachAvatarPhoto).toHaveBeenNthCalledWith(2, 'avatar-1', {
      sourceType: 'brand_photo',
      sourceAssetId: 'bp-headshot-1',
    });
    expect(onPhotoAdded).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('status')).toHaveTextContent('Low lighting detected');
  });

  it('does NOT attach pending saved assets when dismissing Pick Existing via Escape or Close/X, while Done DOES attach', async () => {
    const onPhotoAdded = jest.fn();
    mockAttachAvatarPhoto.mockResolvedValue({
      photo: makeMockPhoto({ id: 'p-ua', sourceType: 'user_asset' }),
      warnings: [],
    });

    render(
      <AvatarIntakePanel
        avatarId="avatar-1"
        remainingSlots={5}
        onPhotoAdded={onPhotoAdded}
      />
    );

    // 1. Open picker, select items, then dismiss via Escape -> zero uploads!
    fireEvent.click(screen.getByRole('button', { name: /pick existing/i }));
    fireEvent.click(
      screen.getByRole('button', { name: /select mock saved assets/i })
    );
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockAttachAvatarPhoto).not.toHaveBeenCalled();

    // 2. Open picker, select items, then dismiss via X/Close button -> zero uploads!
    fireEvent.click(screen.getByRole('button', { name: /pick existing/i }));
    fireEvent.click(
      screen.getByRole('button', { name: /select mock saved assets/i })
    );
    fireEvent.click(
      screen.getByRole('button', { name: /close saved asset picker/i })
    );

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mockAttachAvatarPhoto).not.toHaveBeenCalled();

    // 3. Open picker, select items, then click Done -> attaches both!
    fireEvent.click(screen.getByRole('button', { name: /pick existing/i }));
    fireEvent.click(
      screen.getByRole('button', { name: /select mock saved assets/i })
    );
    fireEvent.click(screen.getByRole('button', { name: /^done$/i }));

    await waitFor(() => {
      expect(mockAttachAvatarPhoto).toHaveBeenCalledTimes(2);
    });
    expect(onPhotoAdded).toHaveBeenCalledTimes(2);
  });

  it('rejects .heic and .svg uploads with the Option A message and accepts valid PNG upload', async () => {
    const onPhotoAdded = jest.fn();
    mockAttachAvatarPhoto.mockResolvedValueOnce({
      photo: makeMockPhoto({ id: 'p-upload', sourceType: 'upload' }),
      warnings: [],
    });

    const { container } = render(
      <AvatarIntakePanel
        avatarId="avatar-1"
        remainingSlots={4}
        onPhotoAdded={onPhotoAdded}
      />
    );

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).not.toBeNull();

    const heicFile = makeBinaryFile(HEIC_HEADER_BYTES, 'iphone.heic', 'image/heic');
    fireEvent.change(fileInput, { target: { files: [heicFile] } });

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(UNSUPPORTED_RASTER_MESSAGE);
    });
    expect(mockAttachAvatarPhoto).not.toHaveBeenCalled();

    const svgFile = makeBinaryFile(SVG_BYTES, 'face.svg', 'image/svg+xml');
    fireEvent.change(fileInput, { target: { files: [svgFile] } });

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(UNSUPPORTED_RASTER_MESSAGE);
    });
    expect(mockAttachAvatarPhoto).not.toHaveBeenCalled();

    const pngFile = makeBinaryFile(PNG_HEADER_BYTES, 'face.png', 'image/png');
    fireEvent.change(fileInput, { target: { files: [pngFile] } });

    await waitFor(() => {
      expect(mockAttachAvatarPhoto).toHaveBeenCalledWith(
        'avatar-1',
        expect.objectContaining({
          sourceType: 'upload',
          imageData: expect.stringMatching(/^data:image\/png;base64,/),
        })
      );
    });
    expect(onPhotoAdded).toHaveBeenCalledTimes(1);
  });

  it('handles Ctrl+V clipboard paste: attaches PNG, ignores editable inputs, and rejects SVG', async () => {
    const onPhotoAdded = jest.fn();
    mockAttachAvatarPhoto.mockResolvedValue({
      photo: makeMockPhoto({ id: 'p-clip', sourceType: 'clipboard' }),
      warnings: [],
    });

    render(
      <div>
        <input aria-label="Avatar Name Field" />
        <AvatarIntakePanel
          avatarId="avatar-1"
          remainingSlots={4}
          onPhotoAdded={onPhotoAdded}
        />
      </div>
    );

    const pngFile = makeBinaryFile(PNG_HEADER_BYTES, 'pasted.png', 'image/png');

    // 1. Paste inside editable <input> MUST be ignored
    const nameInput = screen.getByLabelText('Avatar Name Field');
    const inputPasteEvent = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(inputPasteEvent, 'clipboardData', {
      value: makeMockClipboardData([{ kind: 'file', type: 'image/png', file: pngFile }]),
    });
    await act(async () => {
      nameInput.dispatchEvent(inputPasteEvent);
    });
    expect(mockAttachAvatarPhoto).not.toHaveBeenCalled();

    // 2. Paste image/svg+xml on document MUST be rejected with alert
    const svgFile = makeBinaryFile(SVG_BYTES, 'bad.svg', 'image/svg+xml');
    const svgPasteEvent = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(svgPasteEvent, 'clipboardData', {
      value: makeMockClipboardData([{ kind: 'file', type: 'image/svg+xml', file: svgFile }]),
    });
    await act(async () => {
      document.dispatchEvent(svgPasteEvent);
    });
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/svg/i);
    });
    expect(mockAttachAvatarPhoto).not.toHaveBeenCalled();

    // 3. Paste valid PNG on document attaches via clipboard sourceType
    const pngPasteEvent = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(pngPasteEvent, 'clipboardData', {
      value: makeMockClipboardData([{ kind: 'file', type: 'image/png', file: pngFile }]),
    });
    await act(async () => {
      document.dispatchEvent(pngPasteEvent);
    });

    await waitFor(() => {
      expect(mockAttachAvatarPhoto).toHaveBeenCalledWith(
        'avatar-1',
        expect.objectContaining({
          sourceType: 'clipboard',
          imageData: expect.stringMatching(/^data:image\/png;base64,/),
        })
      );
    });
  });

  it('starts webcam via getUserMedia and stops all tracks on Close, on Unmount, and when unmounted mid-getUserMedia', async () => {
    const onPhotoAdded = jest.fn();

    // Scenario A: Open -> Close stops tracks
    const stopCloseTrack = jest.fn();
    const closeStream = {
      getTracks: () => [{ stop: stopCloseTrack }],
    } as unknown as MediaStream;

    const getUserMediaMock = jest.fn().mockResolvedValueOnce(closeStream);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: { getUserMedia: getUserMediaMock },
    });

    const { unmount } = render(
      <AvatarIntakePanel
        avatarId="avatar-1"
        remainingSlots={4}
        onPhotoAdded={onPhotoAdded}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /webcam/i }));
    await waitFor(() => {
      expect(getUserMediaMock).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByRole('button', { name: /close webcam/i }));
    expect(stopCloseTrack).toHaveBeenCalledTimes(1);

    // Scenario B: Open -> Unmount stops tracks
    const stopUnmountTrack = jest.fn();
    const unmountStream = {
      getTracks: () => [{ stop: stopUnmountTrack }],
    } as unknown as MediaStream;
    getUserMediaMock.mockResolvedValueOnce(unmountStream);

    fireEvent.click(screen.getByRole('button', { name: /webcam/i }));
    await waitFor(() => {
      expect(getUserMediaMock).toHaveBeenCalledTimes(2);
    });

    unmount();
    expect(stopUnmountTrack).toHaveBeenCalledTimes(1);

    // Scenario C: Unmount while getUserMedia is still pending stops tracks immediately upon resolution
    let resolvePendingStream: ((stream: MediaStream) => void) | null = null;
    const pendingPromise = new Promise<MediaStream>(resolve => {
      resolvePendingStream = resolve;
    });
    const stopPendingTrack = jest.fn();
    const pendingStream = {
      getTracks: () => [{ stop: stopPendingTrack }],
    } as unknown as MediaStream;

    getUserMediaMock.mockReturnValueOnce(pendingPromise);

    const secondRender = render(
      <AvatarIntakePanel
        avatarId="avatar-1"
        remainingSlots={4}
        onPhotoAdded={onPhotoAdded}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /webcam/i }));
    expect(getUserMediaMock).toHaveBeenCalledTimes(3);

    secondRender.unmount();

    await act(async () => {
      resolvePendingStream?.(pendingStream);
      await pendingPromise;
    });

    expect(stopPendingTrack).toHaveBeenCalledTimes(1);
  });

  it('displays server warnings in a dismissible role="status" banner', async () => {
    const onPhotoAdded = jest.fn();
    mockAttachAvatarPhoto.mockResolvedValueOnce({
      photo: makeMockPhoto({ id: 'p-warn' }),
      warnings: ['Face resolution is slightly low; results may be softer.'],
    });

    const { container } = render(
      <AvatarIntakePanel
        avatarId="avatar-1"
        remainingSlots={4}
        onPhotoAdded={onPhotoAdded}
      />
    );

    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    const pngFile = makeBinaryFile(PNG_HEADER_BYTES, 'lowres.png', 'image/png');
    fireEvent.change(fileInput, { target: { files: [pngFile] } });

    const statusBanner = await screen.findByRole('status');
    expect(statusBanner).toHaveTextContent(
      'Face resolution is slightly low; results may be softer.'
    );

    fireEvent.click(
      within(statusBanner).getByRole('button', { name: /dismiss/i })
    );
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('uploads multiple dropped desktop image files and clears drag highlight on drop or window blur', async () => {
    const onPhotoAdded = jest.fn();
    mockAttachAvatarPhoto
      .mockResolvedValueOnce({
        photo: makeMockPhoto({ id: 'p-drop-1', sourceType: 'upload' }),
        warnings: [],
      })
      .mockResolvedValueOnce({
        photo: makeMockPhoto({ id: 'p-drop-2', sourceType: 'upload' }),
        warnings: [],
      });

    render(
      <AvatarIntakePanel
        avatarId="avatar-1"
        remainingSlots={5}
        onPhotoAdded={onPhotoAdded}
      />
    );

    const dropzone = screen.getByTestId('avatar-intake-dropzone');
    expect(
      screen.getByText(/Drop photos here from your desktop/i)
    ).toBeInTheDocument();

    // Drag enter -> highlight overlay appears
    fireEvent.dragEnter(dropzone, {
      dataTransfer: { types: ['Files'], files: [] },
    });
    expect(screen.getByText(/Drop photos to upload/i)).toBeInTheDocument();

    // Nested child dragEnter + dragLeave must NOT prematurely clear highlight (depth counter)
    const uploadBtn = screen.getByRole('button', { name: /Upload File/i });
    fireEvent.dragEnter(uploadBtn, {
      dataTransfer: { types: ['Files'], files: [] },
    });
    fireEvent.dragLeave(uploadBtn, {
      dataTransfer: { types: ['Files'], files: [] },
    });
    expect(screen.getByText(/Drop photos to upload/i)).toBeInTheDocument();

    // Window blur clears stuck highlight cleanly
    fireEvent(window, new Event('blur'));
    expect(screen.queryByText(/Drop photos to upload/i)).not.toBeInTheDocument();

    // Re-enter and drop 2 valid files (PNG + JPEG)
    const pngFile = makeBinaryFile(PNG_HEADER_BYTES, 'desk-1.png', 'image/png');
    const jpgFile = makeBinaryFile(JPEG_HEADER_BYTES, 'desk-2.jpg', 'image/jpeg');
    const dataTransfer = {
      types: ['Files'],
      files: [pngFile, jpgFile],
      dropEffect: 'none',
    };

    fireEvent.dragEnter(dropzone, { dataTransfer });
    fireEvent.dragOver(dropzone, { dataTransfer });
    expect(dataTransfer.dropEffect).toBe('copy');

    fireEvent.drop(dropzone, { dataTransfer });

    await waitFor(() => {
      expect(mockAttachAvatarPhoto).toHaveBeenCalledTimes(2);
    });
    expect(mockAttachAvatarPhoto).toHaveBeenNthCalledWith(
      1,
      'avatar-1',
      expect.objectContaining({
        sourceType: 'upload',
        imageData: expect.stringMatching(/^data:image\/png;base64,/),
      })
    );
    expect(mockAttachAvatarPhoto).toHaveBeenNthCalledWith(
      2,
      'avatar-1',
      expect.objectContaining({
        sourceType: 'upload',
        imageData: expect.stringMatching(/^data:image\/jpeg;base64,/),
      })
    );
    expect(onPhotoAdded).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Drop photos to upload/i)).not.toBeInTheDocument();
  });

  it('ignores non-file drags and ignores file drags while isInternalDragActive is true', async () => {
    const onPhotoAdded = jest.fn();
    const { rerender } = render(
      <AvatarIntakePanel
        avatarId="avatar-1"
        remainingSlots={5}
        onPhotoAdded={onPhotoAdded}
        isInternalDragActive={false}
      />
    );

    const dropzone = screen.getByTestId('avatar-intake-dropzone');
    const pngFile = makeBinaryFile(PNG_HEADER_BYTES, 'desk.png', 'image/png');

    // Non-file drag (e.g., text/plain) must NOT activate dropzone or upload
    fireEvent.dragEnter(dropzone, {
      dataTransfer: { types: ['text/plain'], files: [] },
    });
    expect(screen.queryByText(/Drop photos to upload/i)).not.toBeInTheDocument();
    fireEvent.drop(dropzone, {
      dataTransfer: { types: ['text/plain'], files: [pngFile] },
    });
    expect(mockAttachAvatarPhoto).not.toHaveBeenCalled();

    // While internal photo card sort is active, OS file dropzone must NEVER activate
    rerender(
      <AvatarIntakePanel
        avatarId="avatar-1"
        remainingSlots={5}
        onPhotoAdded={onPhotoAdded}
        isInternalDragActive={true}
      />
    );

    fireEvent.dragEnter(dropzone, {
      dataTransfer: { types: ['Files'], files: [pngFile] },
    });
    expect(screen.queryByText(/Drop photos to upload/i)).not.toBeInTheDocument();
    fireEvent.drop(dropzone, {
      dataTransfer: { types: ['Files'], files: [pngFile] },
    });
    expect(mockAttachAvatarPhoto).not.toHaveBeenCalled();
  });

  it('enforces remainingSlots on multi-file desktop drop and shows a non-blocking cap warning', async () => {
    const onPhotoAdded = jest.fn();
    mockAttachAvatarPhoto
      .mockResolvedValueOnce({
        photo: makeMockPhoto({ id: 'p-cap-1', sourceType: 'upload' }),
        warnings: [],
      })
      .mockResolvedValueOnce({
        photo: makeMockPhoto({ id: 'p-cap-2', sourceType: 'upload' }),
        warnings: [],
      });

    const { container } = render(
      <AvatarIntakePanel
        avatarId="avatar-1"
        remainingSlots={2}
        onPhotoAdded={onPhotoAdded}
      />
    );

    // File input also supports multiple selection
    const fileInput = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(fileInput).toHaveAttribute('multiple');

    const dropzone = screen.getByTestId('avatar-intake-dropzone');
    const files = [
      makeBinaryFile(PNG_HEADER_BYTES, 'f1.png', 'image/png'),
      makeBinaryFile(JPEG_HEADER_BYTES, 'f2.jpg', 'image/jpeg'),
      makeBinaryFile(WEBP_HEADER_BYTES, 'f3.webp', 'image/webp'),
      makeBinaryFile(PNG_HEADER_BYTES, 'f4.png', 'image/png'),
    ];

    fireEvent.drop(dropzone, {
      dataTransfer: { types: ['Files'], files },
    });

    await waitFor(() => {
      expect(mockAttachAvatarPhoto).toHaveBeenCalledTimes(2);
    });
    expect(onPhotoAdded).toHaveBeenCalledTimes(2);
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Uploaded 2 of 4 dropped photos (avatar limit reached).'
    );
  });
});

describe('YouTubeImportModal', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAttachAvatarPhoto.mockReset();
    mockPreviewYouTubeChannel.mockReset();
    mockCommitYouTubeVideo.mockReset();
  });

  it('previews @handle, renders i.ytimg.com thumbnails + YouTube ToS / Google Privacy links, and commits { videoId, previewToken, crop? } without raw URLs', async () => {
    const preview: YouTubeChannelPreview = {
      channelId: 'UC1234567890abcdef123456',
      channelTitle: 'Creator Studio',
      channelThumbnailUrl: 'https://yt3.ggpht.com/avatar.jpg',
      previewToken: 'signed-yt-preview-token-1',
      videos: [
        {
          videoId: 'dQw4w9WgXcQ',
          title: 'First Video Title',
          previewUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
          publishedAt: '2026-01-01T00:00:00Z',
        },
        {
          videoId: 'abc123XYZ89',
          title: 'Unsafe Preview Video',
          previewUrl: 'javascript:alert(1)',
          publishedAt: '2026-01-02T00:00:00Z',
        },
      ],
    };

    mockPreviewYouTubeChannel.mockResolvedValueOnce(preview);
    mockCommitYouTubeVideo.mockResolvedValueOnce({
      photo: makeMockPhoto({
        id: 'p-yt-1',
        sourceType: 'youtube_import',
      }),
      warnings: ['Cropped region was slightly narrow.'],
    });

    const onImported = jest.fn();
    const onClose = jest.fn();

    render(
      <YouTubeImportModal
        isOpen={true}
        avatarId="avatar-1"
        remainingSlots={3}
        onClose={onClose}
        onImported={onImported}
      />
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    // Verify YouTube ToS and Google Privacy Policy attribution links
    const tosLink = screen.getByRole('link', { name: /youtube terms of service/i });
    expect(tosLink).toHaveAttribute('href', 'https://www.youtube.com/t/terms');
    expect(tosLink).toHaveAttribute('rel', expect.stringContaining('noopener'));

    const privacyLink = screen.getByRole('link', { name: /google privacy policy/i });
    expect(privacyLink).toHaveAttribute('href', 'https://policies.google.com/privacy');
    expect(privacyLink).toHaveAttribute('rel', expect.stringContaining('noopener'));

    // Fetch channel preview
    const input = screen.getByLabelText(/youtube channel/i);
    fireEvent.change(input, { target: { value: '@creatorstudio' } });
    fireEvent.click(screen.getByRole('button', { name: /fetch thumbnails/i }));

    await waitFor(() => {
      expect(mockPreviewYouTubeChannel).toHaveBeenCalledWith('@creatorstudio', {
        signal: expect.any(AbortSignal),
      });
    });

    // Safe i.ytimg.com thumbnail renders; unsafe javascript: URL does NOT render
    const safeImg = await screen.findByAltText('First Video Title');
    expect(safeImg).toHaveAttribute(
      'src',
      'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg'
    );
    expect(screen.queryByAltText('Unsafe Preview Video')).not.toBeInTheDocument();

    // Select video and choose Center Face Crop preset
    fireEvent.click(screen.getByRole('button', { name: /first video title/i }));
    fireEvent.click(screen.getByRole('button', { name: /center face crop/i }));

    fireEvent.click(screen.getByRole('button', { name: /import selected/i }));

    await waitFor(() => {
      expect(mockCommitYouTubeVideo).toHaveBeenCalledTimes(1);
    });

    const [calledAvatarId, calledPayload] = mockCommitYouTubeVideo.mock.calls[0];
    expect(calledAvatarId).toBe('avatar-1');
    expect(calledPayload).toEqual({
      videoId: 'dQw4w9WgXcQ',
      previewToken: 'signed-yt-preview-token-1',
      crop: expect.objectContaining({
        x: expect.any(Number),
        y: expect.any(Number),
        width: expect.any(Number),
        height: expect.any(Number),
      }),
    });
    // Must NEVER send raw URLs to commit
    expect(Object.keys(calledPayload).sort()).toEqual([
      'crop',
      'previewToken',
      'videoId',
    ]);
    expect(JSON.stringify(calledPayload)).not.toContain('i.ytimg.com');
    expect(JSON.stringify(calledPayload)).not.toContain('http');

    expect(onImported).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'p-yt-1', sourceType: 'youtube_import' })],
      ['Cropped region was slightly narrow.']
    );
  });
});

describe('faceAvatarApi service helpers', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('forwards AbortSignal and encodes path parameters safely', async () => {
    const controller = new AbortController();
    const authGetSpy = jest
      .spyOn(apiUtils, 'authGet')
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ avatars: [] }),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          avatar: {
            id: 'av/1 2',
            userId: 'u-1',
            name: 'Host',
            isDefault: true,
            framingPreset: '85mm_portrait',
            preserveTraitsJson: {},
            bakedRecipeJson: {},
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            photos: [],
          },
        }),
      } as Response);

    const list = await faceAvatarApi.listFaceAvatars({ signal: controller.signal });
    expect(list).toEqual([]);
    expect(authGetSpy).toHaveBeenNthCalledWith(1, '/api/face-avatars', {
      signal: controller.signal,
    });

    const single = await faceAvatarApi.getFaceAvatar('av/1 2', {
      signal: controller.signal,
    });
    expect(single.id).toBe('av/1 2');
    expect(authGetSpy).toHaveBeenNthCalledWith(
      2,
      '/api/face-avatars/av%2F1%202',
      { signal: controller.signal }
    );
  });

  it('guards non-JSON HTML error responses without throwing SyntaxError', async () => {
    jest.spyOn(apiUtils, 'authGet').mockResolvedValueOnce({
      ok: false,
      status: 502,
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON');
      },
    } as unknown as Response);

    let thrown: unknown;
    try {
      await faceAvatarApi.listFaceAvatars();
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(faceAvatarApi.FaceAvatarApiError);
    expect(thrown).not.toBeInstanceOf(SyntaxError);
    expect((thrown as faceAvatarApi.FaceAvatarApiError).status).toBe(502);
    expect((thrown as faceAvatarApi.FaceAvatarApiError).message).toBe(
      'Failed to load face avatars.'
    );
  });
});

describe('AvatarIntakePanel webcam snap and tab-switch cleanup', () => {
  const originalMediaDevices = navigator.mediaDevices;

  beforeEach(() => {
    jest.clearAllMocks();
    mockAttachAvatarPhoto.mockReset();
    mockPreviewYouTubeChannel.mockReset();
    mockCommitYouTubeVideo.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: originalMediaDevices,
    });
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: false,
    });
  });

  it('captures a webcam frame via canvas and stops tracks on snap and on tab switch', async () => {
    const onPhotoAdded = jest.fn();
    const stopTrack1 = jest.fn();
    const stopTrack2 = jest.fn();
    const stream1 = {
      getTracks: () => [{ stop: stopTrack1 }],
    } as unknown as MediaStream;
    const stream2 = {
      getTracks: () => [{ stop: stopTrack2 }],
    } as unknown as MediaStream;

    const getUserMediaMock = jest
      .fn()
      .mockResolvedValueOnce(stream1)
      .mockResolvedValueOnce(stream2);

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: { getUserMedia: getUserMediaMock },
    });

    const drawImageMock = jest.fn();
    jest
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({
        drawImage: drawImageMock,
      } as unknown as CanvasRenderingContext2D);
    jest
      .spyOn(HTMLCanvasElement.prototype, 'toDataURL')
      .mockReturnValue('data:image/jpeg;base64,/9j/4AAQ');

    mockAttachAvatarPhoto.mockResolvedValueOnce({
      photo: makeMockPhoto({ id: 'p-cam', sourceType: 'webcam' }),
      warnings: [],
    });

    render(
      <AvatarIntakePanel
        avatarId="avatar-1"
        remainingSlots={4}
        onPhotoAdded={onPhotoAdded}
      />
    );

    // 1. Capture frame via Snap Now
    fireEvent.click(screen.getByRole('button', { name: /webcam/i }));
    const snapBtn = await screen.findByRole('button', { name: /snap now/i });
    await waitFor(() => expect(snapBtn).not.toBeDisabled());
    fireEvent.click(snapBtn);

    await waitFor(() => {
      expect(mockAttachAvatarPhoto).toHaveBeenCalledWith('avatar-1', {
        sourceType: 'webcam',
        imageData: 'data:image/jpeg;base64,/9j/4AAQ',
      });
    });
    expect(drawImageMock).toHaveBeenCalledTimes(1);
    expect(stopTrack1).toHaveBeenCalledTimes(1);

    // 2. Tab switch (visibilitychange -> hidden) stops tracks unconditionally
    fireEvent.click(screen.getByRole('button', { name: /webcam/i }));
    await waitFor(() => {
      expect(getUserMediaMock).toHaveBeenCalledTimes(2);
    });

    Object.defineProperty(document, 'hidden', {
      configurable: true,
      value: true,
    });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });

    expect(stopTrack2).toHaveBeenCalledTimes(1);
  });

  it('runs 3-2-1 countdown snap once even on rapid double-click and clears video.srcObject on unmount', async () => {
    jest.useFakeTimers();
    try {
      const onPhotoAdded = jest.fn();
      const stopTrack = jest.fn();
      const stream = {
        getTracks: () => [{ stop: stopTrack }],
      } as unknown as MediaStream;

      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        writable: true,
        value: { getUserMedia: jest.fn().mockResolvedValue(stream) },
      });

      jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
        drawImage: jest.fn(),
      } as unknown as CanvasRenderingContext2D);
      jest
        .spyOn(HTMLCanvasElement.prototype, 'toDataURL')
        .mockReturnValue('data:image/jpeg;base64,/9j/countdown');

      mockAttachAvatarPhoto.mockResolvedValue({
        photo: makeMockPhoto({ id: 'p-countdown', sourceType: 'webcam' }),
        warnings: [],
      });

      const { unmount } = render(
        <AvatarIntakePanel
          avatarId="avatar-1"
          remainingSlots={4}
          onPhotoAdded={onPhotoAdded}
        />
      );

      fireEvent.click(screen.getByRole('button', { name: /webcam/i }));
      const countdownBtn = await screen.findByRole('button', {
        name: /3-2-1 snap/i,
      });
      await waitFor(() => expect(countdownBtn).not.toBeDisabled());

      const videoEl = screen.getByLabelText('Webcam preview') as HTMLVideoElement;
      expect(videoEl.srcObject).toBe(stream);

      // Rapid double-click must NOT spawn a second interval
      fireEvent.click(countdownBtn);
      fireEvent.click(countdownBtn);

      await act(async () => {
        jest.advanceTimersByTime(3000);
      });

      await waitFor(() => {
        expect(mockAttachAvatarPhoto).toHaveBeenCalledTimes(1);
      });
      expect(mockAttachAvatarPhoto).toHaveBeenCalledWith('avatar-1', {
        sourceType: 'webcam',
        imageData: 'data:image/jpeg;base64,/9j/countdown',
      });

      // Open webcam again and unmount directly to verify video.srcObject is nulled
      fireEvent.click(screen.getByRole('button', { name: /webcam/i }));
      const videoEl2 = await screen.findByLabelText('Webcam preview') as HTMLVideoElement;
      await waitFor(() => expect(videoEl2.srcObject).toBe(stream));

      unmount();
      expect(videoEl2.srcObject).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('Reviewer hardening: pure intake parity, stale avatarId races, YouTube abort/Escape/partial dedup', () => {
  const originalMediaDevices = navigator.mediaDevices;

  beforeEach(() => {
    jest.clearAllMocks();
    mockAttachAvatarPhoto.mockReset();
    mockPreviewYouTubeChannel.mockReset();
    mockCommitYouTubeVideo.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      writable: true,
      value: originalMediaDevices,
    });
  });

  it('treats contenteditable="plaintext-only" as editable and rejects spoofed .svg in clipboardData.items', () => {
    const plainEditable = document.createElement('div');
    plainEditable.setAttribute('contenteditable', 'plaintext-only');
    expect(isEditableEventTarget(plainEditable)).toBe(true);

    // Spoofed/empty MIME on a .svg file inside clipboardData.items
    const spoofedSvg = makeBinaryFile(SVG_BYTES, 'evil.svg', '');
    const res = extractSafeClipboardImageFile(
      makeMockClipboardData([{ kind: 'file', type: '', file: spoofedSvg }])
    );
    expect(res.file).toBeNull();
    expect(res.error).toMatch(/svg/i);
  });

  it('discards stale upload completion and cancels webcam countdown when avatarId changes mid-flight', async () => {
    jest.useFakeTimers();
    try {
      const onPhotoAdded = jest.fn();
      let resolveUpload:
        | ((value: { photo: FaceAvatarPhotoRecord; warnings: string[] }) => void)
        | null = null;
      mockAttachAvatarPhoto.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveUpload = resolve;
          })
      );

      const { container, rerender } = render(
        <AvatarIntakePanel
          avatarId="avatar-A"
          remainingSlots={4}
          onPhotoAdded={onPhotoAdded}
        />
      );

      // 1. Start upload for avatar-A, switch to avatar-B before it resolves
      const fileInput = container.querySelector(
        'input[type="file"]'
      ) as HTMLInputElement;
      const pngFile = makeBinaryFile(PNG_HEADER_BYTES, 'face.png', 'image/png');
      fireEvent.change(fileInput, { target: { files: [pngFile] } });

      await waitFor(() => {
        expect(mockAttachAvatarPhoto).toHaveBeenCalledTimes(1);
      });

      rerender(
        <AvatarIntakePanel
          avatarId="avatar-B"
          remainingSlots={4}
          onPhotoAdded={onPhotoAdded}
        />
      );

      await act(async () => {
        resolveUpload?.({
          photo: makeMockPhoto({ id: 'stale-photo', avatarId: 'avatar-A' }),
          warnings: ['Stale warning for avatar A'],
        });
      });

      expect(onPhotoAdded).not.toHaveBeenCalled();
      expect(screen.queryByRole('status')).not.toBeInTheDocument();

      // 2. Start webcam 3-2-1 countdown on avatar-B, switch to avatar-C mid-countdown
      const stopTrack = jest.fn();
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        writable: true,
        value: {
          getUserMedia: jest.fn().mockResolvedValue({
            getTracks: () => [{ stop: stopTrack }],
          } as unknown as MediaStream),
        },
      });

      fireEvent.click(screen.getByRole('button', { name: /webcam/i }));
      const countdownBtn = await screen.findByRole('button', {
        name: /3-2-1 snap/i,
      });
      await waitFor(() => expect(countdownBtn).not.toBeDisabled());
      fireEvent.click(countdownBtn);

      rerender(
        <AvatarIntakePanel
          avatarId="avatar-C"
          remainingSlots={4}
          onPhotoAdded={onPhotoAdded}
        />
      );

      expect(stopTrack).toHaveBeenCalledTimes(1);

      await act(async () => {
        jest.advanceTimersByTime(4000);
      });

      // Countdown must NOT have fired capture for old avatar-B
      expect(mockAttachAvatarPhoto).toHaveBeenCalledTimes(1);
      expect(onPhotoAdded).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  it('aborts in-flight YouTube preview on new search or close and discards stale preview responses', async () => {
    const signals: Array<AbortSignal | undefined> = [];
    let resolveFirst: ((value: YouTubeChannelPreview) => void) | null = null;
    let resolveSecond: ((value: YouTubeChannelPreview) => void) | null = null;

    mockPreviewYouTubeChannel
      .mockImplementationOnce((_input, options) => {
        signals.push(options?.signal);
        return new Promise(resolve => {
          resolveFirst = resolve;
        });
      })
      .mockImplementationOnce((_input, options) => {
        signals.push(options?.signal);
        return new Promise(resolve => {
          resolveSecond = resolve;
        });
      });

    const onClose = jest.fn();
    const { rerender } = render(
      <YouTubeImportModal
        isOpen={true}
        avatarId="avatar-1"
        remainingSlots={3}
        onClose={onClose}
        onImported={jest.fn()}
      />
    );

    const input = screen.getByLabelText(/youtube channel/i);
    fireEvent.change(input, { target: { value: '@channelA' } });
    fireEvent.click(screen.getByRole('button', { name: /fetch thumbnails/i }));

    expect(mockPreviewYouTubeChannel).toHaveBeenCalledTimes(1);
    expect(signals[0]?.aborted).toBe(false);

    // Close modal while Channel A preview is in flight -> must abort and unlock on reopen
    rerender(
      <YouTubeImportModal
        isOpen={false}
        avatarId="avatar-1"
        remainingSlots={3}
        onClose={onClose}
        onImported={jest.fn()}
      />
    );
    expect(signals[0]?.aborted).toBe(true);

    // Reopen modal and search Channel B
    rerender(
      <YouTubeImportModal
        isOpen={true}
        avatarId="avatar-1"
        remainingSlots={3}
        onClose={onClose}
        onImported={jest.fn()}
      />
    );

    const input2 = screen.getByLabelText(/youtube channel/i);
    fireEvent.change(input2, { target: { value: '@channelB' } });
    fireEvent.click(screen.getByRole('button', { name: /fetch thumbnails/i }));
    expect(mockPreviewYouTubeChannel).toHaveBeenCalledTimes(2);

    // Resolve Channel B first, then stale Channel A late -> Channel B must remain displayed!
    await act(async () => {
      resolveSecond?.({
        channelId: 'UC_B',
        channelTitle: 'Channel B Winner',
        channelThumbnailUrl: 'javascript:alert(1)',
        previewToken: 'signed-yt-preview-token-b',
        videos: [
          {
            videoId: 'bbbbbbbbbbb',
            title: 'Channel B Video',
            previewUrl: 'https://i.ytimg.com/vi/bbbbbbbbbbb/hqdefault.jpg',
          },
        ],
      });
    });

    expect(await screen.findByText('Channel B Winner')).toBeInTheDocument();
    // Unsafe channelThumbnailUrl must NOT render an img with alt="Channel B Winner"
    expect(screen.queryByAltText('Channel B Winner')).not.toBeInTheDocument();

    await act(async () => {
      resolveFirst?.({
        channelId: 'UC_A',
        channelTitle: 'Channel A Stale',
        channelThumbnailUrl: null,
        previewToken: 'signed-yt-preview-token-a',
        videos: [],
      });
    });

    expect(screen.getByText('Channel B Winner')).toBeInTheDocument();
    expect(screen.queryByText('Channel A Stale')).not.toBeInTheDocument();
  });

  it('handles Escape cleanly (closes when idle, blocks propagation during active import), dedups partial import retries, and guards avatarId change mid-commit', async () => {
    const preview: YouTubeChannelPreview = {
      channelId: 'UC123',
      channelTitle: 'Creator',
      channelThumbnailUrl: null,
      previewToken: 'signed-yt-preview-token-retry',
      videos: [
        {
          videoId: 'vid00000001',
          title: 'Video One',
          previewUrl: 'https://i.ytimg.com/vi/vid00000001/hqdefault.jpg',
        },
        {
          videoId: 'vid00000002',
          title: 'Video Two',
          previewUrl: 'https://i.ytimg.com/vi/vid00000002/hqdefault.jpg',
        },
      ],
    };

    mockPreviewYouTubeChannel.mockResolvedValueOnce(preview);

    let resolveFirstCommit:
      | ((v: { photo: FaceAvatarPhotoRecord; warnings: string[] }) => void)
      | null = null;
    mockCommitYouTubeVideo
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveFirstCommit = resolve;
          })
      )
      .mockRejectedValueOnce(new Error('Transient network failure'))
      .mockResolvedValueOnce({
        photo: makeMockPhoto({ id: 'p-vid-2', sourceType: 'youtube_import' }),
        warnings: [],
      });

    const onClose = jest.fn();
    const onImported = jest.fn();
    const outerEscapeListener = jest.fn();
    document.addEventListener('keydown', outerEscapeListener);

    try {
      const { rerender } = render(
        <YouTubeImportModal
          isOpen={true}
          avatarId="avatar-1"
          remainingSlots={3}
          onClose={onClose}
          onImported={onImported}
        />
      );

      // Escape closes when idle
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(onClose).toHaveBeenCalledTimes(1);

      // Fetch and select both videos
      fireEvent.change(screen.getByLabelText(/youtube channel/i), {
        target: { value: '@creator' },
      });
      fireEvent.click(screen.getByRole('button', { name: /fetch thumbnails/i }));
      await screen.findByAltText('Video One');

      fireEvent.click(screen.getByRole('button', { name: /video one/i }));
      fireEvent.click(screen.getByRole('button', { name: /video two/i }));
      fireEvent.click(screen.getByRole('button', { name: /import selected/i }));

      // During active import: Escape must NOT close modal AND must NOT leak to outer listener
      outerEscapeListener.mockClear();
      onClose.mockClear();
      const escEvent = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      });
      act(() => {
        document.dispatchEvent(escEvent);
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(escEvent.defaultPrevented).toBe(true);

      // Resolve video 1, fail video 2 -> partial failure
      await act(async () => {
        resolveFirstCommit?.({
          photo: makeMockPhoto({ id: 'p-vid-1', sourceType: 'youtube_import' }),
          warnings: [],
        });
      });

      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Transient network failure'
      );
      expect(onImported).toHaveBeenCalledTimes(1);

      // Retry Import Selected -> MUST commit ONLY video 2 (video 1 was pruned!)
      fireEvent.click(screen.getByRole('button', { name: /import selected/i }));
      await waitFor(() => {
        expect(mockCommitYouTubeVideo).toHaveBeenCalledTimes(3);
      });
      expect(mockCommitYouTubeVideo).toHaveBeenNthCalledWith(3, 'avatar-1', {
        videoId: 'vid00000002',
        previewToken: 'signed-yt-preview-token-retry',
      });

      // Now test avatarId change mid-commit discards stale onImported
      let resolveStaleCommit:
        | ((v: { photo: FaceAvatarPhotoRecord; warnings: string[] }) => void)
        | null = null;
      mockPreviewYouTubeChannel.mockResolvedValueOnce(preview);
      mockCommitYouTubeVideo.mockImplementationOnce(
        () =>
          new Promise(resolve => {
            resolveStaleCommit = resolve;
          })
      );

      onImported.mockClear();
      fireEvent.change(screen.getByLabelText(/youtube channel/i), {
        target: { value: '@creator' },
      });
      fireEvent.click(screen.getByRole('button', { name: /fetch thumbnails/i }));
      await screen.findByAltText('Video One');
      fireEvent.click(screen.getByRole('button', { name: /video one/i }));
      fireEvent.click(screen.getByRole('button', { name: /import selected/i }));

      rerender(
        <YouTubeImportModal
          isOpen={true}
          avatarId="avatar-2"
          remainingSlots={3}
          onClose={onClose}
          onImported={onImported}
        />
      );

      await act(async () => {
        resolveStaleCommit?.({
          photo: makeMockPhoto({ id: 'stale-yt', avatarId: 'avatar-1' }),
          warnings: [],
        });
      });

      expect(onImported).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('keydown', outerEscapeListener);
    }
  });
});
