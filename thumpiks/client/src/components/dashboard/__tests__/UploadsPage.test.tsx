import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { Provider as TooltipProvider } from '@radix-ui/react-tooltip';

const mockAuthPost = jest.fn();
jest.mock('../../../utils/api', () => ({
  authGet: jest.fn(),
  authPost: (...args: unknown[]) => mockAuthPost(...args),
  authDelete: jest.fn(),
  authPatch: jest.fn(),
}));

const mockGetUserAssets = jest.fn();
const mockGetStorageUsage = jest.fn();
const mockUploadAsset = jest.fn();
const mockUploadAssetWithWarnings = jest.fn();
const mockDeleteAsset = jest.fn();
const mockRecategorizeAsset = jest.fn();

jest.mock('../../../services/quickEditService', () => ({
  getUserAssets: (...args: unknown[]) => mockGetUserAssets(...args),
  getStorageUsage: (...args: unknown[]) => mockGetStorageUsage(...args),
  uploadAsset: (...args: unknown[]) => mockUploadAsset(...args),
  uploadAssetWithWarnings: (...args: unknown[]) => mockUploadAssetWithWarnings(...args),
  deleteAsset: (...args: unknown[]) => mockDeleteAsset(...args),
  recategorizeAsset: (...args: unknown[]) => mockRecategorizeAsset(...args),
}));

jest.mock('../../account/AccountDropdown', () => ({
  __esModule: true,
  default: () => <div data-testid="account-dropdown" />,
}));

jest.mock('../../notifications/NotificationsDropdown', () => ({
  __esModule: true,
  default: () => <div data-testid="notifications-dropdown" />,
}));

jest.mock('../../search/SearchModal', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('../../../hooks/useCredits', () => ({
  useCredits: () => ({
    data: {
      subscription: {
        creditsBalance: 100,
        addonCreditsBalance: 0,
      },
    },
  }),
}));

jest.mock('../../../features/onboarding', () => ({
  OnboardingOverlay: () => null,
}));

jest.mock('../../../features/feedback', () => ({
  FeedbackWidget: () => null,
}));

jest.mock('../../../features/global-chat', () => ({
  GlobalChatWidget: () => null,
}));

jest.mock('../../../hooks/usePricingData', () => ({
  prefetchPricingData: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../MyThumbnailsPage', () => ({
  __esModule: true,
  default: () => null,
  prefetchMyThumbnailsData: jest.fn().mockResolvedValue(undefined),
}));

import UploadsPage, {
  invalidateUploadsCache,
  prefetchUploadsData,
} from '../UploadsPage';
import DashboardLayout from '../DashboardLayout';
import type { UserAsset } from '../../../services/quickEditService';

const SAMPLE_ASSET: UserAsset = {
  id: 'asset-1',
  userId: 'user-1',
  type: 'face',
  url: 'https://cdn.example.com/face.jpg',
  publicId: 'faces/asset-1',
  name: 'portrait.jpg',
  sizeBytes: 2048,
  mimeType: 'image/jpeg',
  width: 800,
  height: 800,
  createdAt: new Date().toISOString(),
};

function createFileWithBytes(
  bytes: Uint8Array,
  name: string,
  type: string
): File {
  const file = new File([bytes], name, { type });
  Object.defineProperty(file, 'arrayBuffer', {
    configurable: true,
    value: async () =>
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  });
  return file;
}

const VALID_JPEG_BYTES = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

const VALID_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

// RIFF????WEBP
const VALID_WEBP_BYTES = new Uint8Array([
  0x52, 0x49, 0x46, 0x46,
  0x1a, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50,
  0x56, 0x50, 0x38, 0x20,
]);

// ISO BMFF ftyp box with major brand 'heic'
const HEIC_FTYP_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18,
  0x66, 0x74, 0x79, 0x70, // 'ftyp'
  0x68, 0x65, 0x69, 0x63, // 'heic'
  0x00, 0x00, 0x00, 0x00,
]);

const SVG_BYTES = Uint8Array.from(
  Array.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', (ch) =>
    ch.charCodeAt(0)
  )
);

function renderUploadsPage() {
  return render(
    <TooltipProvider>
      <UploadsPage />
    </TooltipProvider>
  );
}

describe('UploadsPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserAssets.mockReset();
    mockGetStorageUsage.mockReset();
    invalidateUploadsCache();
    sessionStorage.clear();
    mockGetUserAssets.mockResolvedValue([]);
    mockGetStorageUsage.mockResolvedValue({
      usage: { totalBytes: 0, count: 0 },
      counts: {},
    });
  });

  it('restricts file input accept attribute to JPEG, PNG, and WebP (Option A)', async () => {
    const { container } = renderUploadsPage();
    await waitFor(() => expect(mockGetUserAssets).toHaveBeenCalled());

    const input = container.querySelector('input[type="file"]');
    expect(input).not.toBeNull();
    expect(input).toHaveAttribute('accept', 'image/jpeg,image/png,image/webp');
  });

  it('rejects .heic and .svg files client-side with a friendly message and zero upload calls', async () => {
    const { container } = renderUploadsPage();
    await waitFor(() => expect(mockGetUserAssets).toHaveBeenCalled());

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;

    const heicFile = createFileWithBytes(HEIC_FTYP_BYTES, 'IMG_001.HEIC', 'image/heic');
    fireEvent.change(input, { target: { files: [heicFile] } });

    expect(
      await screen.findByText('Please upload a JPG, PNG, or WebP image.')
    ).toBeInTheDocument();
    expect(mockUploadAssetWithWarnings).not.toHaveBeenCalled();

    const svgFile = createFileWithBytes(SVG_BYTES, 'logo.svg', 'image/svg+xml');
    fireEvent.change(input, { target: { files: [svgFile] } });

    expect(
      await screen.findByText('Please upload a JPG, PNG, or WebP image.')
    ).toBeInTheDocument();
    expect(mockUploadAssetWithWarnings).not.toHaveBeenCalled();
  });

  it('rejects a spoofed .jpg file containing HEIC ftyp magic bytes client-side', async () => {
    const { container } = renderUploadsPage();
    await waitFor(() => expect(mockGetUserAssets).toHaveBeenCalled());

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const spoofedJpg = createFileWithBytes(HEIC_FTYP_BYTES, 'renamed-photo.jpg', 'image/jpeg');

    fireEvent.change(input, { target: { files: [spoofedJpg] } });

    expect(
      await screen.findByText('Please upload a JPG, PNG, or WebP image.')
    ).toBeInTheDocument();
    expect(mockUploadAssetWithWarnings).not.toHaveBeenCalled();
  });

  it('rejects a spoofed .jpg containing SVG bytes via base64 fallback when arrayBuffer is unavailable', async () => {
    const { container } = renderUploadsPage();
    await waitFor(() => expect(mockGetUserAssets).toHaveBeenCalled());

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const spoofedSvgAsJpg = new File([SVG_BYTES], 'fake.jpg', { type: 'image/jpeg' });
    Object.defineProperty(spoofedSvgAsJpg, 'arrayBuffer', {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(spoofedSvgAsJpg, 'slice', {
      configurable: true,
      value: undefined,
    });

    fireEvent.change(input, { target: { files: [spoofedSvgAsJpg] } });

    expect(
      await screen.findByText('Please upload a JPG, PNG, or WebP image.')
    ).toBeInTheDocument();
    expect(mockUploadAssetWithWarnings).not.toHaveBeenCalled();
  });

  it('uploads a valid JPEG via uploadAssetWithWarnings, renders dismissible face/blur warnings, and refreshes the asset list', async () => {
    mockGetUserAssets
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([SAMPLE_ASSET]);
    mockGetStorageUsage
      .mockResolvedValueOnce({ usage: { totalBytes: 0, count: 0 }, counts: {} })
      .mockResolvedValueOnce({ usage: { totalBytes: 2048, count: 1 }, counts: { face: 1 } });

    mockUploadAssetWithWarnings.mockResolvedValueOnce({
      asset: SAMPLE_ASSET,
      warnings: [
        'Image looks slightly blurry — sharper photos produce better face swaps.',
        'Face appears small in frame — closer portraits work best.',
      ],
    });

    const { container } = renderUploadsPage();
    await waitFor(() => expect(mockGetUserAssets).toHaveBeenCalledTimes(1));

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const validJpeg = createFileWithBytes(VALID_JPEG_BYTES, 'portrait.jpg', 'image/jpeg');

    fireEvent.change(input, { target: { files: [validJpeg] } });

    await waitFor(() => {
      expect(mockUploadAssetWithWarnings).toHaveBeenCalledTimes(1);
    });
    expect(mockUploadAssetWithWarnings).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'face',
        name: 'portrait.jpg',
        imageData: expect.stringMatching(/^data:image\/jpeg;base64,/),
      })
    );

    const statusBanner = await screen.findByRole('status');
    expect(statusBanner).toHaveTextContent(
      'Image looks slightly blurry — sharper photos produce better face swaps.'
    );
    expect(statusBanner).toHaveTextContent(
      'Face appears small in frame — closer portraits work best.'
    );

    // Newly uploaded asset should appear immediately (cache invalidated)
    expect(await screen.findByText('portrait.jpg')).toBeInTheDocument();

    // Dismissing the warning banner removes it from the DOM
    const dismissButton = screen.getByRole('button', { name: /dismiss.*warning/i });
    fireEvent.click(dismissButton);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('renders My Uploads heading, search bar, and Upload New cleanly below Beta banner inside DashboardLayout', async () => {
    const { container } = render(
      <TooltipProvider>
        <MemoryRouter
          initialEntries={['/dashboard/uploads']}
          future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
        >
          <Routes>
            <Route path="/dashboard" element={<DashboardLayout />}>
              <Route path="uploads" element={<UploadsPage />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </TooltipProvider>
    );

    await waitFor(() => expect(mockGetUserAssets).toHaveBeenCalled());

    const header = container.querySelector('header');
    const main = container.querySelector('main');
    expect(header).not.toBeNull();
    expect(main).not.toBeNull();

    // Header stays in sticky flow (never fixed) inside flex-col above main without trapping fixed z-50 modals in a z-0 stacking context
    expect(header!.className).toContain('sticky');
    expect(header!.className).not.toContain('fixed');
    expect(header!.className).toContain('z-40');

    expect(header!.parentElement?.className ?? '').toContain('flex-col');
    expect(main!.className).not.toContain('z-0');
    expect(main!.className).toMatch(/\b(py-8|pt-8)\b/);

    // Beta banner lives inside <header>, not overlapping <main>
    expect(header!).toHaveTextContent('ThumPiks is in Beta');

    // UploadsPage controls render inside <main> without negative top margins or fixed traps
    const heading = screen.getByRole('heading', { name: 'My Uploads' });
    const searchInput = screen.getByPlaceholderText('Search uploads...');
    const uploadButton = screen.getByRole('button', { name: /upload new/i });

    expect(main!).toContainElement(heading);
    expect(main!).toContainElement(searchInput);
    expect(main!).toContainElement(uploadButton);

    const headerContainer = heading.closest('div')?.parentElement;
    expect(headerContainer?.className ?? '').not.toMatch(/-mt-|fixed/);
  });

  it('uploads valid PNG and WebP files cleanly', async () => {
    mockUploadAssetWithWarnings.mockResolvedValue({
      asset: SAMPLE_ASSET,
      warnings: [],
    });

    const { container } = renderUploadsPage();
    await waitFor(() => expect(mockGetUserAssets).toHaveBeenCalledTimes(1));

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;

    const validPng = createFileWithBytes(VALID_PNG_BYTES, 'avatar.png', 'image/png');
    fireEvent.change(input, { target: { files: [validPng] } });

    await waitFor(() => {
      expect(mockUploadAssetWithWarnings).toHaveBeenCalledTimes(1);
    });
    expect(mockUploadAssetWithWarnings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: 'avatar.png',
        imageData: expect.stringMatching(/^data:image\/png;base64,/),
      })
    );

    const validWebp = createFileWithBytes(VALID_WEBP_BYTES, 'hero.webp', 'image/webp');
    fireEvent.change(input, { target: { files: [validWebp] } });

    await waitFor(() => {
      expect(mockUploadAssetWithWarnings).toHaveBeenCalledTimes(2);
    });
    expect(mockUploadAssetWithWarnings).toHaveBeenLastCalledWith(
      expect.objectContaining({
        name: 'hero.webp',
        imageData: expect.stringMatching(/^data:image\/webp;base64,/),
      })
    );
  });

  it('uploads via base64 fallback when arrayBuffer/slice are unavailable and normalizes mismatched raster MIME prefix', async () => {
    mockUploadAssetWithWarnings.mockResolvedValueOnce({
      asset: SAMPLE_ASSET,
      warnings: [],
    });

    const { container } = renderUploadsPage();
    await waitFor(() => expect(mockGetUserAssets).toHaveBeenCalledTimes(1));

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    // PNG bytes saved with .jpg extension & image/jpeg declared MIME, without arrayBuffer/slice
    const renamedPng = new File([VALID_PNG_BYTES], 'actually-png.jpg', { type: 'image/jpeg' });
    Object.defineProperty(renamedPng, 'arrayBuffer', {
      configurable: true,
      value: undefined,
    });
    Object.defineProperty(renamedPng, 'slice', {
      configurable: true,
      value: undefined,
    });

    fireEvent.change(input, { target: { files: [renamedPng] } });

    await waitFor(() => {
      expect(mockUploadAssetWithWarnings).toHaveBeenCalledTimes(1);
    });
    expect(mockUploadAssetWithWarnings).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'actually-png.jpg',
        imageData: expect.stringMatching(/^data:image\/png;base64,/),
      })
    );
  });

  it('rejects oversized files (>10MB) client-side with zero upload calls', async () => {
    const { container } = renderUploadsPage();
    await waitFor(() => expect(mockGetUserAssets).toHaveBeenCalled());

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const hugeFile = createFileWithBytes(VALID_JPEG_BYTES, 'huge.jpg', 'image/jpeg');
    Object.defineProperty(hugeFile, 'size', {
      configurable: true,
      value: 10 * 1024 * 1024 + 1,
    });

    fireEvent.change(input, { target: { files: [hugeFile] } });

    expect(await screen.findByText(/file too large/i)).toBeInTheDocument();
    expect(mockUploadAssetWithWarnings).not.toHaveBeenCalled();
  });

  it('resets isUploading and shows error when uploadAssetWithWarnings rejects', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    mockUploadAssetWithWarnings.mockRejectedValueOnce(new Error('Server rejected upload'));

    const { container } = renderUploadsPage();
    await waitFor(() => expect(mockGetUserAssets).toHaveBeenCalled());

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const validJpeg = createFileWithBytes(VALID_JPEG_BYTES, 'fail.jpg', 'image/jpeg');
    fireEvent.change(input, { target: { files: [validJpeg] } });

    expect(await screen.findByText('Server rejected upload')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /upload new/i })).not.toBeDisabled();
    consoleErrorSpy.mockRestore();
  });

  it('handles FileReader error and abort cleanly without hanging isUploading', async () => {
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const originalFileReader = global.FileReader;

    class MockErrorFileReader {
      result: string | ArrayBuffer | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      readAsDataURL() {
        queueMicrotask(() => {
          this.onerror?.();
        });
      }
    }

    class MockAbortFileReader {
      result: string | ArrayBuffer | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onabort: (() => void) | null = null;
      readAsDataURL() {
        queueMicrotask(() => {
          this.onabort?.();
        });
      }
    }

    try {
      const { container } = renderUploadsPage();
      await waitFor(() => expect(mockGetUserAssets).toHaveBeenCalled());
      const input = container.querySelector('input[type="file"]') as HTMLInputElement;

      global.FileReader = MockErrorFileReader as unknown as typeof FileReader;
      fireEvent.change(input, {
        target: { files: [createFileWithBytes(VALID_JPEG_BYTES, 'err.jpg', 'image/jpeg')] },
      });
      expect(await screen.findByText('Failed to read file')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /upload new/i })).not.toBeDisabled();

      global.FileReader = MockAbortFileReader as unknown as typeof FileReader;
      fireEvent.change(input, {
        target: { files: [createFileWithBytes(VALID_JPEG_BYTES, 'abort.jpg', 'image/jpeg')] },
      });
      expect(await screen.findByText('File read aborted')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /upload new/i })).not.toBeDisabled();
    } finally {
      global.FileReader = originalFileReader;
      consoleErrorSpy.mockRestore();
    }
  });

  it('ignores stale in-flight prefetch results after invalidateUploadsCache()', async () => {
    let resolveStaleAssets!: (value: UserAsset[]) => void;
    let resolveStaleStorage!: (value: {
      usage: { totalBytes: number; count: number };
      counts: Record<string, number>;
    }) => void;

    const staleAssetsPromise = new Promise<UserAsset[]>((resolve) => {
      resolveStaleAssets = resolve;
    });
    const staleStoragePromise = new Promise<{
      usage: { totalBytes: number; count: number };
      counts: Record<string, number>;
    }>((resolve) => {
      resolveStaleStorage = resolve;
    });

    const freshAsset: UserAsset = { ...SAMPLE_ASSET, id: 'fresh-1', name: 'fresh-face.jpg' };

    mockGetUserAssets
      .mockReturnValueOnce(staleAssetsPromise)
      .mockResolvedValueOnce([freshAsset]);
    mockGetStorageUsage
      .mockReturnValueOnce(staleStoragePromise)
      .mockResolvedValueOnce({ usage: { totalBytes: 2048, count: 1 }, counts: { face: 1 } });

    const prefetchPromise = prefetchUploadsData();

    // Invalidate while prefetch is still in flight
    invalidateUploadsCache();

    // Mount page — triggers fresh fetch at newer cache generation
    const { unmount } = renderUploadsPage();
    expect(await screen.findByText('fresh-face.jpg')).toBeInTheDocument();

    // Now resolve the stale prefetch with empty/outdated data
    resolveStaleAssets([]);
    resolveStaleStorage({ usage: { totalBytes: 0, count: 0 }, counts: {} });
    await prefetchPromise;

    unmount();

    // Re-mounting should still serve the fresh cached data, not the stale prefetch
    renderUploadsPage();
    expect(await screen.findByText('fresh-face.jpg')).toBeInTheDocument();
  });

  it('allows selecting an Upload as category with keyboard without opening the file input or nesting buttons', async () => {
    const { container } = renderUploadsPage();
    await waitFor(() => expect(mockGetUserAssets).toHaveBeenCalled());

    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const clickSpy = jest.spyOn(input, 'click').mockImplementation(() => {});

    const imageCategoryBtn = screen.getByRole('button', { name: 'Image' });
    // Category button must NOT be nested inside another [role="button"]
    expect(imageCategoryBtn.parentElement?.closest('[role="button"]')).toBeNull();

    fireEvent.keyDown(imageCategoryBtn, { key: 'Enter' });
    fireEvent.click(imageCategoryBtn);
    expect(imageCategoryBtn).toHaveAttribute('aria-pressed', 'true');
    expect(clickSpy).not.toHaveBeenCalled();

    const brandCategoryBtn = screen.getByRole('button', { name: 'Brand Logo' });
    fireEvent.keyDown(brandCategoryBtn, { key: ' ' });
    fireEvent.click(brandCategoryBtn);
    expect(brandCategoryBtn).toHaveAttribute('aria-pressed', 'true');
    expect(clickSpy).not.toHaveBeenCalled();

    clickSpy.mockRestore();
  });

  it('ignores an older slower GET /api/user-assets response that resolves after a newer filter switch', async () => {
    let resolveSlowInitial!: (assets: UserAsset[]) => void;
    const signals: Array<AbortSignal | undefined> = [];

    const staleAsset: UserAsset = {
      ...SAMPLE_ASSET,
      id: 'stale-asset',
      name: 'stale-old.jpg',
    };
    const freshAsset: UserAsset = {
      ...SAMPLE_ASSET,
      id: 'fresh-asset',
      name: 'fresh-face.jpg',
    };

    mockGetUserAssets
      .mockImplementationOnce((_type?: unknown, opts?: unknown) => {
        const signal = (opts as { signal?: AbortSignal } | undefined)?.signal;
        signals.push(signal);
        return new Promise<UserAsset[]>((resolve) => {
          resolveSlowInitial = resolve;
        });
      })
      .mockImplementationOnce((_type?: unknown, opts?: unknown) => {
        const signal = (opts as { signal?: AbortSignal } | undefined)?.signal;
        signals.push(signal);
        return Promise.resolve([freshAsset]);
      });

    renderUploadsPage();
    await waitFor(() => expect(mockGetUserAssets).toHaveBeenCalledTimes(1));
    expect(signals[0]).toBeDefined();
    expect(signals[0]?.aborted).toBe(false);

    // Switch filter tab before the initial slow request resolves
    fireEvent.click(screen.getByRole('button', { name: /Faces \(/i }));

    // Initial in-flight request must be aborted and newer fresh data must render
    await waitFor(() => expect(signals[0]?.aborted).toBe(true));
    expect(await screen.findByText('fresh-face.jpg')).toBeInTheDocument();

    // Now resolve the older slower fetch -> must NOT overwrite the newer assets list
    resolveSlowInitial([staleAsset]);
    await Promise.resolve();
    await Promise.resolve();

    expect(screen.getByText('fresh-face.jpg')).toBeInTheDocument();
    expect(screen.queryByText('stale-old.jpg')).not.toBeInTheDocument();
  });

  it('ignores an older slower GET /api/user-assets response that resolves after an upload mutation', async () => {
    let resolveSlowInitial!: (assets: UserAsset[]) => void;
    const signals: Array<AbortSignal | undefined> = [];
    const staleAsset: UserAsset = { ...SAMPLE_ASSET, id: 'stale-1', name: 'stale-pre-upload.jpg' };
    const uploadedAsset: UserAsset = { ...SAMPLE_ASSET, id: 'uploaded-1', name: 'just-uploaded.jpg' };

    mockGetUserAssets
      .mockImplementationOnce((_type?: unknown, opts?: unknown) => {
        signals.push((opts as { signal?: AbortSignal } | undefined)?.signal);
        return new Promise<UserAsset[]>((resolve) => {
          resolveSlowInitial = resolve;
        });
      })
      .mockResolvedValueOnce([uploadedAsset]);

    mockUploadAssetWithWarnings.mockResolvedValueOnce({
      asset: uploadedAsset,
      warnings: [],
    });

    const { container } = renderUploadsPage();
    await waitFor(() => expect(mockGetUserAssets).toHaveBeenCalledTimes(1));
    expect(signals[0]?.aborted).toBe(false);

    // Upload a file while initial GET /api/user-assets is still in-flight
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    const validJpeg = createFileWithBytes(VALID_JPEG_BYTES, 'just-uploaded.jpg', 'image/jpeg');
    fireEvent.change(input, { target: { files: [validJpeg] } });

    expect(await screen.findByText('just-uploaded.jpg')).toBeInTheDocument();
    expect(signals[0]?.aborted).toBe(true);

    // Older slower GET resolves afterwards -> must NOT overwrite the post-upload asset list
    resolveSlowInitial([staleAsset]);
    await Promise.resolve();
    await Promise.resolve();

    expect(screen.getByText('just-uploaded.jpg')).toBeInTheDocument();
    expect(screen.queryByText('stale-pre-upload.jpg')).not.toBeInTheDocument();
  });
});

describe('quickEditService uploadAssetWithWarnings', () => {
  const actualService = jest.requireActual(
    '../../../services/quickEditService'
  ) as typeof import('../../../services/quickEditService');

  beforeEach(() => {
    mockAuthPost.mockReset();
  });

  it('returns asset and filters non-string and blank warnings from POST /api/user-assets', async () => {
    mockAuthPost.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        asset: SAMPLE_ASSET,
        warnings: ['Low resolution warning', 42, null, '   ', '', 'Blurry image warning'],
      }),
    });

    const result = await actualService.uploadAssetWithWarnings({
      type: 'face',
      imageData: 'data:image/jpeg;base64,/9j/4A==',
      name: 'portrait.jpg',
    });

    expect(result.asset).toEqual(SAMPLE_ASSET);
    expect(result.warnings).toEqual([
      'Low resolution warning',
      'Blurry image warning',
    ]);
  });

  it('throws server JSON error message or fallback when POST /api/user-assets fails', async () => {
    mockAuthPost.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: 'Unsupported format from server' }),
    });
    await expect(
      actualService.uploadAssetWithWarnings({
        type: 'face',
        imageData: 'data:image/jpeg;base64,/9j/4A==',
      })
    ).rejects.toThrow('Unsupported format from server');

    mockAuthPost.mockResolvedValueOnce({
      ok: false,
      json: async () => null,
    });
    await expect(
      actualService.uploadAssetWithWarnings({
        type: 'face',
        imageData: 'data:image/jpeg;base64,/9j/4A==',
      })
    ).rejects.toThrow('Upload failed');

    mockAuthPost.mockResolvedValueOnce({
      ok: false,
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
    });
    await expect(
      actualService.uploadAssetWithWarnings({
        type: 'face',
        imageData: 'data:image/jpeg;base64,/9j/4A==',
      })
    ).rejects.toThrow('Upload failed');
  });

  it('delegates uploadAsset to uploadAssetWithWarnings and returns asset', async () => {
    mockAuthPost.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        asset: SAMPLE_ASSET,
        warnings: ['Minor warning'],
      }),
    });

    const asset = await actualService.uploadAsset({
      type: 'face',
      imageData: 'data:image/jpeg;base64,/9j/4A==',
      name: 'portrait.jpg',
    });

    expect(asset).toEqual(SAMPLE_ASSET);
  });
});
