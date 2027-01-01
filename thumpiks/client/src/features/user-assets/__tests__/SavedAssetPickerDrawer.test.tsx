import React, { useState } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import { Provider as TooltipProvider } from '@radix-ui/react-tooltip';
import {
  SavedAssetPickerDrawer,
  type SavedAssetSelection,
} from '../index';
import { isSafeAssetUrl } from '../utils/savedAssetPicker.utils';
import CreateThumbnail from '../../../components/CreateThumbnail';
import QuickEditAiGenerate from '../../../components/dashboard/quick-edit/QuickEditAiGenerate';
import QuickEditView from '../../../components/dashboard/quick-edit/QuickEditView';
import * as quickEditService from '../../../services/quickEditService';
import * as apiUtils from '../../../utils/api';
import * as assetImagePrep from '../../../utils/assetImagePrep';

jest.mock('../../../services/quickEditService', () => ({
  getUserAssets: jest.fn(),
  detectPlatform: jest.fn(),
  isValidUrl: jest.fn(),
  saveUrlHistory: jest.fn(),
  fetchVideoFramesStreaming: jest.fn(),
  uploadAsset: jest.fn(),
}));

jest.mock('../../../utils/api', () => ({
  authGet: jest.fn(),
  authPost: jest.fn(),
  createAIToolAbortController: jest.fn(() => ({
    controller: new AbortController(),
    timeoutId: setTimeout(() => {}, 10_000),
    didTimeout: () => false,
  })),
}));

jest.mock('../../../utils/assetImagePrep', () => {
  const actual = jest.requireActual('../../../utils/assetImagePrep');
  return {
    ...actual,
    prepareImageAsset: jest.fn(),
  };
});

jest.mock('../../../hooks/useSaveThumbnail', () => ({
  useSaveThumbnail: () => ({
    triggerSave: jest.fn(),
    SaveModal: null,
    isSaving: false,
  }),
}));

jest.mock('../../../hooks/useAITextGenerator', () => ({
  useAITextGenerator: () => ({
    clearVisionAnalysis: jest.fn(),
    clearSuggestions: jest.fn(),
  }),
}));

jest.mock('../../../components/ui/RecreateBetterModal', () => ({
  __esModule: true,
  default: () => null,
}));

const mockGetUserAssets = quickEditService.getUserAssets as jest.MockedFunction<
  typeof quickEditService.getUserAssets
>;
const mockAuthGet = apiUtils.authGet as jest.MockedFunction<typeof apiUtils.authGet>;
const mockAuthPost = apiUtils.authPost as jest.MockedFunction<typeof apiUtils.authPost>;
const mockCreateAIToolAbortController =
  apiUtils.createAIToolAbortController as jest.MockedFunction<
    typeof apiUtils.createAIToolAbortController
  >;
const mockPrepareImageAsset = assetImagePrep.prepareImageAsset as jest.MockedFunction<
  typeof assetImagePrep.prepareImageAsset
>;

class MockResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    Object.defineProperty(globalThis, 'ResizeObserver', {
      writable: true,
      configurable: true,
      value: MockResizeObserver,
    });
  }
});

function makeJsonResponse(body: unknown, ok = true, status = ok ? 200 : 500): Response {
  return {
    ok,
    status,
    json: async () => body,
  } as Response;
}

const SAMPLE_FACE_UPLOADS: quickEditService.UserAsset[] = [
  {
    id: 'ua-face-1',
    userId: 'user-1',
    type: 'face',
    url: 'https://cdn.example.com/face-1.png',
    publicId: 'faces/1',
    name: 'Host Smile',
    sizeBytes: 12000,
    mimeType: 'image/png',
    width: 512,
    height: 512,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'ua-face-2',
    userId: 'user-1',
    type: 'face',
    url: 'https://cdn.example.com/face-2.png',
    publicId: 'faces/2',
    name: 'Host Shocked',
    sizeBytes: 14000,
    mimeType: 'image/png',
    width: 512,
    height: 512,
    createdAt: '2026-01-02T00:00:00.000Z',
  },
];

const SAMPLE_LOGO_UPLOADS: quickEditService.UserAsset[] = [
  {
    id: 'ua-logo-1',
    userId: 'user-1',
    type: 'logo',
    url: 'https://cdn.example.com/logo-1.png',
    publicId: 'logos/1',
    name: 'Channel Mark',
    sizeBytes: 8000,
    mimeType: 'image/png',
    width: 256,
    height: 256,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
  {
    id: 'ua-logo-2',
    userId: 'user-1',
    type: 'logo',
    url: 'https://cdn.example.com/logo-2.png',
    publicId: 'logos/2',
    name: 'Alt Emblem',
    sizeBytes: 9000,
    mimeType: 'image/png',
    width: 256,
    height: 256,
    createdAt: '2026-01-02T00:00:00.000Z',
  },
];

const SAMPLE_BG_UPLOADS: quickEditService.UserAsset[] = [
  {
    id: 'ua-bg-1',
    userId: 'user-1',
    type: 'background',
    url: 'https://cdn.example.com/screen-1.png',
    publicId: 'bg/1',
    name: 'Analytics Dashboard',
    sizeBytes: 22000,
    mimeType: 'image/png',
    width: 1280,
    height: 720,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

const SAMPLE_BRAND_KIT = {
  logos: [{ id: 'brand-logo-1', name: 'Do Not Emit Logo', url: 'https://cdn.example.com/bl.png' }],
  photos: [
    {
      id: 'bp-head-1',
      name: 'Studio Headshot',
      url: 'https://cdn.example.com/headshot-1.png',
      category: 'headshot',
      tags: ['studio'],
    },
    {
      id: 'bp-prod-1',
      name: 'Desk Product Shot',
      url: 'https://cdn.example.com/product-1.png',
      category: 'product',
      tags: ['gear'],
    },
  ],
};

function StatefulPickerHarness({
  pickerRole,
  maxSelect,
  initialSelected = [],
  onSelectSpy,
  onClose = jest.fn(),
}: {
  pickerRole: 'face' | 'logo' | 'screenshot';
  maxSelect: number;
  initialSelected?: SavedAssetSelection[];
  onSelectSpy?: jest.Mock;
  onClose?: jest.Mock;
}) {
  const [selected, setSelected] = useState<SavedAssetSelection[]>(initialSelected);
  return (
    <SavedAssetPickerDrawer
      isOpen
      role={pickerRole}
      maxSelect={maxSelect}
      selected={selected}
      onSelect={next => {
        setSelected(next);
        onSelectSpy?.(next);
      }}
      onClose={onClose}
    />
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockGetUserAssets.mockReset();
  mockAuthGet.mockReset();
  mockAuthPost.mockReset();
  sessionStorage.clear();
  mockGetUserAssets.mockImplementation(async type => {
    if (type === 'face') return SAMPLE_FACE_UPLOADS;
    if (type === 'logo') return SAMPLE_LOGO_UPLOADS;
    if (type === 'background') return SAMPLE_BG_UPLOADS;
    return [];
  });
  mockAuthGet.mockResolvedValue(makeJsonResponse(SAMPLE_BRAND_KIT));
});

describe('SavedAssetPickerDrawer', () => {
  it('renders My Uploads & Brand Kit tabs for role="face", switches tabs, filters headshots, and selects both sources', async () => {
    const onSelectSpy = jest.fn();
    render(<StatefulPickerHarness pickerRole="face" maxSelect={3} onSelectSpy={onSelectSpy} />);

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    const tablist = screen.getByRole('tablist');
    const uploadsTab = within(tablist).getByRole('tab', { name: /My Uploads/i });
    const brandKitTab = within(tablist).getByRole('tab', { name: /Brand Kit/i });
    expect(uploadsTab).toHaveAttribute('aria-selected', 'true');
    expect(brandKitTab).toHaveAttribute('aria-selected', 'false');

    // Lazy-fetches My Uploads first, not Brand Kit yet
    await waitFor(() => {
      expect(mockGetUserAssets).toHaveBeenCalledWith('face', {
        signal: expect.any(AbortSignal),
      });
    });
    expect(mockAuthGet).not.toHaveBeenCalled();

    const hostSmileBtn = await screen.findByRole('button', { name: /Host Smile/i });
    expect(hostSmileBtn).toHaveAttribute('aria-pressed', 'false');
    // Zero nested interactive elements inside asset card button
    expect(hostSmileBtn.querySelector('button, a, input, select')).toBeNull();

    fireEvent.click(hostSmileBtn);
    expect(hostSmileBtn).toHaveAttribute('aria-pressed', 'true');
    expect(onSelectSpy).toHaveBeenLastCalledWith([
      {
        source: 'user_asset',
        id: 'ua-face-1',
        url: 'https://cdn.example.com/face-1.png',
        name: 'Host Smile',
      },
    ]);

    // Switch to Brand Kit tab
    fireEvent.click(brandKitTab);
    expect(brandKitTab).toHaveAttribute('aria-selected', 'true');

    await waitFor(() => {
      expect(mockAuthGet).toHaveBeenCalledWith('/api/brand-kit', {
        signal: expect.any(AbortSignal),
      });
    });

    // Should filter to headshots when headshots exist
    const headshotBtn = await screen.findByRole('button', { name: /Studio Headshot/i });
    expect(screen.queryByRole('button', { name: /Desk Product Shot/i })).not.toBeInTheDocument();

    fireEvent.click(headshotBtn);
    expect(headshotBtn).toHaveAttribute('aria-pressed', 'true');
    expect(onSelectSpy).toHaveBeenLastCalledWith([
      {
        source: 'user_asset',
        id: 'ua-face-1',
        url: 'https://cdn.example.com/face-1.png',
        name: 'Host Smile',
      },
      {
        source: 'brand_photo',
        id: 'bp-head-1',
        url: 'https://cdn.example.com/headshot-1.png',
        name: 'Studio Headshot',
      },
    ]);

    // Toggling off an already-selected item removes it
    fireEvent.click(headshotBtn);
    expect(headshotBtn).toHaveAttribute('aria-pressed', 'false');
    expect(onSelectSpy).toHaveBeenLastCalledWith([
      {
        source: 'user_asset',
        id: 'ua-face-1',
        url: 'https://cdn.example.com/face-1.png',
        name: 'Host Smile',
      },
    ]);
  });

  it('falls back to all Brand Kit photos when none have category="headshot"', async () => {
    mockAuthGet.mockResolvedValueOnce(
      makeJsonResponse({
        photos: [
          {
            id: 'bp-life-1',
            name: 'Lifestyle Portrait',
            url: 'https://cdn.example.com/life-1.png',
            category: 'lifestyle',
            tags: [],
          },
        ],
      })
    );

    render(<StatefulPickerHarness pickerRole="face" maxSelect={3} />);
    await screen.findByRole('button', { name: /Host Smile/i });

    fireEvent.click(screen.getByRole('tab', { name: /Brand Kit/i }));
    expect(await screen.findByRole('button', { name: /Lifestyle Portrait/i })).toBeInTheDocument();
  });

  it('enforces maxSelect > 1 with inline notice and replaces selection when maxSelect === 1', async () => {
    const onSelectMulti = jest.fn();
    const { unmount } = render(
      <StatefulPickerHarness pickerRole="face" maxSelect={2} onSelectSpy={onSelectMulti} />
    );

    fireEvent.click(await screen.findByRole('button', { name: /Host Smile/i }));
    fireEvent.click(screen.getByRole('button', { name: /Host Shocked/i }));
    expect(onSelectMulti).toHaveBeenCalledTimes(2);

    // Switch to Brand Kit and try to select a 3rd item -> blocked with inline notice
    fireEvent.click(screen.getByRole('tab', { name: /Brand Kit/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Studio Headshot/i }));
    expect(onSelectMulti).toHaveBeenCalledTimes(2);
    expect(screen.getByText(/up to 2/i)).toBeInTheDocument();

    unmount();

    // maxSelect === 1 replaces current selection cleanly
    const onSelectSingle = jest.fn();
    render(<StatefulPickerHarness pickerRole="logo" maxSelect={1} onSelectSpy={onSelectSingle} />);
    expect(screen.queryByRole('tab', { name: /Brand Kit/i })).not.toBeInTheDocument();

    fireEvent.click(await screen.findByRole('button', { name: /Channel Mark/i }));
    expect(onSelectSingle).toHaveBeenLastCalledWith([
      {
        source: 'user_asset',
        id: 'ua-logo-1',
        url: 'https://cdn.example.com/logo-1.png',
        name: 'Channel Mark',
      },
    ]);

    fireEvent.click(screen.getByRole('button', { name: /Alt Emblem/i }));
    expect(onSelectSingle).toHaveBeenLastCalledWith([
      {
        source: 'user_asset',
        id: 'ua-logo-2',
        url: 'https://cdn.example.com/logo-2.png',
        name: 'Alt Emblem',
      },
    ]);
  });

  it('handles Escape close, fetch errors with Retry, and empty-state links', async () => {
    const onClose = jest.fn();
    mockGetUserAssets
      .mockRejectedValueOnce(new Error('Assets service unavailable'))
      .mockResolvedValueOnce([]);

    render(<StatefulPickerHarness pickerRole="face" maxSelect={3} onClose={onClose} />);

    expect(await screen.findByRole('alert')).toHaveTextContent(/Assets service unavailable/i);

    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    const uploadsLink = await screen.findByRole('link', { name: /uploads/i });
    expect(uploadsLink).toHaveAttribute('href', '/dashboard/uploads');

    // Empty Brand Kit state links to /dashboard/brand
    mockAuthGet.mockResolvedValueOnce(makeJsonResponse({ photos: [] }));
    fireEvent.click(screen.getByRole('tab', { name: /Brand Kit/i }));
    const brandLink = await screen.findByRole('link', { name: /brand kit/i });
    expect(brandLink).toHaveAttribute('href', '/dashboard/brand');

    // Escape closes the drawer once
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not show Brand Kit tab for role="screenshot" and queries background assets', async () => {
    render(<StatefulPickerHarness pickerRole="screenshot" maxSelect={1} />);
    await waitFor(() => {
      expect(mockGetUserAssets).toHaveBeenCalledWith('background', {
        signal: expect.any(AbortSignal),
      });
    });
    expect(screen.queryByRole('tablist')).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /Analytics Dashboard/i })).toBeInTheDocument();
  });

  it('filters unsafe asset URLs from user_asset and brand_photo responses and falls back to safe thumbnailUrl', async () => {
    mockGetUserAssets.mockResolvedValueOnce([
      {
        ...SAMPLE_FACE_UPLOADS[0],
        id: 'ua-js',
        name: 'Bad JS URL',
        url: 'javascript:alert(1)',
      },
      {
        ...SAMPLE_FACE_UPLOADS[0],
        id: 'ua-data',
        name: 'Bad Data SVG',
        url: 'data:image/svg+xml,<svg onload=alert(1)>',
      },
      {
        ...SAMPLE_FACE_UPLOADS[0],
        id: 'ua-proto-rel',
        name: 'Bad Protocol Relative',
        url: '//evil.test/face.png',
      },
      {
        ...SAMPLE_FACE_UPLOADS[0],
        id: 'ua-rel-ok',
        name: 'Safe Relative Face',
        url: '/uploads/safe-face.png',
      },
    ]);

    mockAuthGet.mockResolvedValueOnce(
      makeJsonResponse({
        photos: [
          {
            id: 'bp-unsafe-both',
            name: 'Unsafe Brand Photo',
            url: 'javascript:alert(2)',
            thumbnailUrl: 'data:image/svg+xml,<svg/>',
            category: 'headshot',
          },
          {
            id: 'bp-proto-rel',
            name: 'Protocol Rel Brand Photo',
            url: '//evil.test/headshot.png',
            category: 'headshot',
          },
          {
            id: 'bp-thumb-fallback',
            name: 'Safe Thumb Fallback',
            url: 'file:///etc/passwd',
            thumbnailUrl: 'https://cdn.example.com/safe-thumb.png',
            category: 'headshot',
          },
        ],
      })
    );

    render(<StatefulPickerHarness pickerRole="face" maxSelect={3} />);

    expect(await screen.findByRole('button', { name: /Safe Relative Face/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Bad JS URL/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Bad Data SVG/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Bad Protocol Relative/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /Brand Kit/i }));
    const fallbackBtn = await screen.findByRole('button', { name: /Safe Thumb Fallback/i });
    expect(fallbackBtn.querySelector('img')).toHaveAttribute(
      'src',
      'https://cdn.example.com/safe-thumb.png'
    );
    expect(screen.queryByRole('button', { name: /Unsafe Brand Photo/i })).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Protocol Rel Brand Photo/i })
    ).not.toBeInTheDocument();
  });

  it('rejects ASCII control characters in isSafeAssetUrl to block WHATWG protocol-relative bypasses', () => {
    expect(isSafeAssetUrl('/\t/evil.com')).toBe(false);
    expect(isSafeAssetUrl('/\n/evil.com')).toBe(false);
    expect(isSafeAssetUrl('/\r/evil.com')).toBe(false);
    expect(isSafeAssetUrl('/uploads/safe\u0000.png')).toBe(false);
    expect(isSafeAssetUrl('/uploads/safe.png')).toBe(true);
    expect(isSafeAssetUrl('https://res.cloudinary.com/demo/image/upload/v1/ok.png')).toBe(true);
  });

  it('aborts pending fetch, clears stale items, and ignores late stale responses on tab switch and close', async () => {
    let resolveSlowUploads!: (assets: quickEditService.UserAsset[]) => void;
    const signals: AbortSignal[] = [];
    const faceRole = 'face' as const;

    mockGetUserAssets.mockImplementationOnce((_type, opts?: { signal?: AbortSignal }) => {
      if (opts?.signal) signals.push(opts.signal);
      return new Promise<quickEditService.UserAsset[]>(resolve => {
        resolveSlowUploads = resolve;
      });
    });

    const { rerender } = render(
      <SavedAssetPickerDrawer
        isOpen
        role={faceRole}
        maxSelect={3}
        selected={[]}
        onSelect={jest.fn()}
        onClose={jest.fn()}
      />
    );

    await waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0].aborted).toBe(false);

    // Switch to Brand Kit before My Uploads resolves -> must abort slow uploads fetch
    fireEvent.click(screen.getByRole('tab', { name: /Brand Kit/i }));
    expect(signals[0].aborted).toBe(true);
    expect(await screen.findByRole('button', { name: /Studio Headshot/i })).toBeInTheDocument();

    // Late resolution from stale My Uploads fetch must NOT overwrite Brand Kit items
    resolveSlowUploads(SAMPLE_FACE_UPLOADS);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /Studio Headshot/i })).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: /Host Smile/i })).not.toBeInTheDocument();

    // Closing drawer aborts any in-flight request
    let closeSignal: AbortSignal | undefined;
    mockGetUserAssets.mockImplementationOnce((_type, opts?: { signal?: AbortSignal }) => {
      closeSignal = opts?.signal;
      return new Promise<quickEditService.UserAsset[]>(() => {});
    });
    fireEvent.click(screen.getByRole('tab', { name: /My Uploads/i }));
    await waitFor(() => expect(closeSignal).toBeDefined());
    // Stale Brand Kit item must already be cleared while My Uploads is loading
    expect(screen.queryByRole('button', { name: /Studio Headshot/i })).not.toBeInTheDocument();

    rerender(
      <SavedAssetPickerDrawer
        isOpen={false}
        role={faceRole}
        maxSelect={3}
        selected={[]}
        onSelect={jest.fn()}
        onClose={jest.fn()}
      />
    );
    expect(closeSignal?.aborted).toBe(true);
  });

  it('displays a clean user-facing error alert (not raw SyntaxError) on malformed /api/brand-kit JSON', async () => {
    mockAuthGet.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token < in JSON at position 0');
      },
    } as unknown as Response);

    render(<StatefulPickerHarness pickerRole="face" maxSelect={3} />);
    await screen.findByRole('button', { name: /Host Smile/i });

    fireEvent.click(screen.getByRole('tab', { name: /Brand Kit/i }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Failed to load Brand Kit photos/i);
    expect(alert.textContent).not.toMatch(/SyntaxError|Unexpected token/i);
  });

  it('supports WAI-ARIA tablist roving tabIndex and ArrowRight/ArrowLeft/Home/End keyboard navigation', async () => {
    render(<StatefulPickerHarness pickerRole="face" maxSelect={3} />);
    await screen.findByRole('button', { name: /Host Smile/i });

    const uploadsTab = screen.getByRole('tab', { name: /My Uploads/i });
    const brandKitTab = screen.getByRole('tab', { name: /Brand Kit/i });

    expect(uploadsTab).toHaveAttribute('tabindex', '0');
    expect(brandKitTab).toHaveAttribute('tabindex', '-1');

    uploadsTab.focus();
    fireEvent.keyDown(uploadsTab, { key: 'ArrowRight' });
    expect(brandKitTab).toHaveAttribute('aria-selected', 'true');
    expect(brandKitTab).toHaveAttribute('tabindex', '0');
    expect(uploadsTab).toHaveAttribute('tabindex', '-1');
    expect(brandKitTab).toHaveFocus();

    fireEvent.keyDown(brandKitTab, { key: 'ArrowLeft' });
    expect(uploadsTab).toHaveAttribute('aria-selected', 'true');
    expect(uploadsTab).toHaveAttribute('tabindex', '0');
    expect(uploadsTab).toHaveFocus();

    fireEvent.keyDown(uploadsTab, { key: 'End' });
    expect(brandKitTab).toHaveAttribute('aria-selected', 'true');
    expect(brandKitTab).toHaveFocus();

    fireEvent.keyDown(brandKitTab, { key: 'Home' });
    expect(uploadsTab).toHaveAttribute('aria-selected', 'true');
    expect(uploadsTab).toHaveFocus();
    expect(await screen.findByRole('button', { name: /Host Smile/i })).toBeInTheDocument();
  });

  it('calls onConfirm on Done when provided while Escape/X/backdrop call onClose, and falls back to onClose when onConfirm is omitted', async () => {
    const onClose = jest.fn();
    const onConfirm = jest.fn();
    const faceRole = 'face' as const;

    const { rerender } = render(
      <SavedAssetPickerDrawer
        isOpen
        role={faceRole}
        maxSelect={3}
        selected={[]}
        onSelect={jest.fn()}
        onClose={onClose}
        onConfirm={onConfirm}
      />
    );
    await screen.findByRole('button', { name: /Host Smile/i });

    // Done invokes onConfirm, not onClose
    fireEvent.click(screen.getByRole('button', { name: /^Done$/i }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    // X button invokes onClose, not onConfirm
    fireEvent.click(screen.getByRole('button', { name: /Close saved asset picker/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // Escape invokes onClose, not onConfirm
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // Backdrop click invokes onClose, not onConfirm
    const backdrop = screen.getByRole('dialog').parentElement;
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(backdrop!);
    fireEvent.click(backdrop!);
    expect(onClose).toHaveBeenCalledTimes(3);
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // Without onConfirm, Done falls back to onClose (backward-compatible)
    onClose.mockClear();
    rerender(
      <SavedAssetPickerDrawer
        isOpen
        role={faceRole}
        maxSelect={3}
        selected={[]}
        onSelect={jest.fn()}
        onClose={onClose}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /^Done$/i }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('CreateThumbnail saved asset integration', () => {
  it('submits faceAssetIds and brandPhotoIds when picking faces from both tabs', async () => {
    const onCreate = jest.fn().mockResolvedValue(undefined);
    render(
      <CreateThumbnail
        onClose={jest.fn()}
        onCreate={onCreate}
        projects={[{ id: 'proj-1', name: 'Main Project' }]}
      />
    );

    fireEvent.change(screen.getByLabelText(/Thumbnail Prompt/i), {
      target: { value: 'Founder reaction breakdown' },
    });

    fireEvent.click(screen.getByRole('button', { name: /Saved Faces/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Host Smile/i }));
    fireEvent.click(screen.getByRole('tab', { name: /Brand Kit/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Studio Headshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));

    // Removable chips visible
    expect(screen.getByRole('button', { name: /Remove saved face Host Smile/i })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /Remove saved face Studio Headshot/i })
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Generate 3 Bets/i }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate).toHaveBeenCalledWith(
      'Founder reaction breakdown',
      'bold',
      'proj-1',
      expect.objectContaining({
        assets: expect.objectContaining({
          faceAssetIds: ['ua-face-1'],
          brandPhotoIds: ['bp-head-1'],
        }),
      })
    );
  });

  it('clears inline logo when picking a saved logo so no conflicting logo fields are submitted', async () => {
    const onCreate = jest.fn().mockResolvedValue(undefined);
    mockPrepareImageAsset.mockResolvedValueOnce({
      dataUri: 'data:image/png;base64,INLINE_LOGO',
      name: 'inline-logo.png',
      mimeType: 'image/png',
      byteSize: 200,
    });

    render(
      <CreateThumbnail
        onClose={jest.fn()}
        onCreate={onCreate}
        projects={[{ id: 'proj-1', name: 'Main Project' }]}
      />
    );

    fireEvent.change(screen.getByLabelText(/Thumbnail Prompt/i), {
      target: { value: 'Brand reveal video' },
    });

    // Attach inline logo first
    const logoInput = screen.getByLabelText('Upload brand logo');
    const logoFile = new File(['logo'], 'inline-logo.png', { type: 'image/png' });
    fireEvent.change(logoInput, { target: { files: [logoFile] } });
    await screen.findByRole('button', { name: 'Remove Logo' });

    // Now pick a saved logo -> must clear inline logo
    fireEvent.click(screen.getByRole('button', { name: /Saved Logo/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Channel Mark/i }));
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));

    expect(screen.queryByRole('button', { name: 'Remove Logo' })).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /Remove saved logo Channel Mark/i })
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Generate 3 Bets/i }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    const submittedOptions = onCreate.mock.calls[0][3];
    expect(submittedOptions.assets).toEqual({ logoAssetId: 'ua-logo-1' });
    expect(submittedOptions.assets.logo).toBeUndefined();
  });

  it('caps combined inline + saved faces at 3', async () => {
    const onCreate = jest.fn().mockResolvedValue(undefined);
    mockPrepareImageAsset
      .mockResolvedValueOnce({
        dataUri: 'data:image/png;base64,FACE_INLINE_1',
        name: 'f1.png',
        mimeType: 'image/png',
        byteSize: 200,
      })
      .mockResolvedValueOnce({
        dataUri: 'data:image/png;base64,FACE_INLINE_2',
        name: 'f2.png',
        mimeType: 'image/png',
        byteSize: 200,
      });

    render(
      <CreateThumbnail
        onClose={jest.fn()}
        onCreate={onCreate}
        projects={[{ id: 'proj-1', name: 'Main Project' }]}
      />
    );

    // Upload 2 inline faces
    const faceInput = screen.getByLabelText('Upload face reference images');
    fireEvent.change(faceInput, {
      target: {
        files: [
          new File(['f1'], 'f1.png', { type: 'image/png' }),
          new File(['f2'], 'f2.png', { type: 'image/png' }),
        ],
      },
    });
    await screen.findByText('Face 2');

    // Open saved face picker: only 1 remaining slot allowed (maxSelect = 1)
    fireEvent.click(screen.getByRole('button', { name: /Saved Faces/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Host Smile/i }));
    // Clicking second saved face replaces the 1 slot rather than exceeding 3 total
    fireEvent.click(screen.getByRole('button', { name: /Host Shocked/i }));
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));

    expect(screen.getByRole('button', { name: /Face \(3\/3\)/i })).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/Thumbnail Prompt/i), {
      target: { value: 'Three face limit test' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Generate 3 Bets/i }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    const submittedAssets = onCreate.mock.calls[0][3].assets;
    expect(submittedAssets.faces).toHaveLength(2);
    expect(submittedAssets.faceAssetIds).toEqual(['ua-face-2']);
  });

  it('disables layered-only asset buttons in Baked Flat mode and omits logo/screenshot/inspire while preserving saved faces', async () => {
    const onCreate = jest.fn().mockResolvedValue(undefined);
    render(
      <CreateThumbnail
        onClose={jest.fn()}
        onCreate={onCreate}
        projects={[{ id: 'proj-1', name: 'Main Project' }]}
      />
    );

    fireEvent.change(screen.getByLabelText(/Thumbnail Prompt/i), {
      target: { value: 'Flat mode prompt https://youtu.be/dQw4w9WgXcQ' },
    });

    // Attach saved face, brand photo, saved logo, and saved screenshot while in Editable Layers mode
    fireEvent.click(screen.getByRole('button', { name: /Saved Faces/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Host Smile/i }));
    fireEvent.click(screen.getByRole('tab', { name: /Brand Kit/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Studio Headshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));

    fireEvent.click(screen.getByRole('button', { name: /Saved Logo/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Channel Mark/i }));
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));

    fireEvent.click(screen.getByRole('button', { name: /Saved Screenshot/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Analytics Dashboard/i }));
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));

    // Toggle to Baked Flat mode (layered = false)
    fireEvent.click(screen.getByRole('switch'));
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');

    // Layered-only buttons must be disabled in Baked Flat mode
    expect(screen.getByRole('button', { name: /^Logo$/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Saved Logo/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Screenshot$/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Saved Screenshot/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /^Inspire$/i })).toBeDisabled();

    // Saved Faces remains enabled
    expect(screen.getByRole('button', { name: /Saved Faces/i })).not.toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: /Generate 3 Bets/i }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    const submittedOptions = onCreate.mock.calls[0][3];
    expect(submittedOptions.layered).toBe(false);
    expect(submittedOptions.assets).toEqual({
      faceAssetIds: ['ua-face-1'],
      brandPhotoIds: ['bp-head-1'],
    });
    expect(submittedOptions.assets.logo).toBeUndefined();
    expect(submittedOptions.assets.logoAssetId).toBeUndefined();
    expect(submittedOptions.assets.screenshot).toBeUndefined();
    expect(submittedOptions.assets.screenshotAssetId).toBeUndefined();
    expect(submittedOptions.assets.inspire).toBeUndefined();
  });

  it('caps combined faces at 3 when saved faces are selected while a local face file is still preparing', async () => {
    const onCreate = jest.fn().mockResolvedValue(undefined);

    let resolveSlowFace1!: (asset: assetImagePrep.PreparedImageAsset) => void;
    let resolveSlowFace2!: (asset: assetImagePrep.PreparedImageAsset) => void;
    mockPrepareImageAsset
      .mockImplementationOnce(
        () =>
          new Promise<assetImagePrep.PreparedImageAsset>(resolve => {
            resolveSlowFace1 = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<assetImagePrep.PreparedImageAsset>(resolve => {
            resolveSlowFace2 = resolve;
          })
      );

    render(
      <CreateThumbnail
        onClose={jest.fn()}
        onCreate={onCreate}
        projects={[{ id: 'proj-1', name: 'Main Project' }]}
      />
    );

    // Start preparing 2 local face files (promises remain pending)
    const faceInput = screen.getByLabelText('Upload face reference images');
    fireEvent.change(faceInput, {
      target: {
        files: [
          new File(['f1'], 'slow-1.png', { type: 'image/png' }),
          new File(['f2'], 'slow-2.png', { type: 'image/png' }),
        ],
      },
    });

    // While local faces are still preparing, pick 2 saved faces
    fireEvent.click(screen.getByRole('button', { name: /Saved Faces/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Host Smile/i }));
    fireEvent.click(screen.getByRole('button', { name: /Host Shocked/i }));
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));

    // Now resolve the 2 slower local face preparations
    await act(async () => {
      resolveSlowFace1({
        dataUri: 'data:image/png;base64,SLOW_FACE_1',
        name: 'slow-1.png',
        mimeType: 'image/png',
        byteSize: 200,
      });
      resolveSlowFace2({
        dataUri: 'data:image/png;base64,SLOW_FACE_2',
        name: 'slow-2.png',
        mimeType: 'image/png',
        byteSize: 200,
      });
    });

    // Only 1 local face may be kept so total faces (local + saved) never exceeds 3
    await screen.findByText('Face 1');
    expect(screen.queryByText('Face 2')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Face \(3\/3\)/i })).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/Thumbnail Prompt/i), {
      target: { value: 'Concurrent face cap check' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Generate 3 Bets/i }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    const submittedAssets = onCreate.mock.calls[0][3].assets;
    expect(submittedAssets.faces).toHaveLength(1);
    expect(submittedAssets.faceAssetIds).toEqual(['ua-face-1', 'ua-face-2']);
  });

  it('keeps newer saved logo and screenshot when slower local overlay preparation resolves afterwards', async () => {
    const onCreate = jest.fn().mockResolvedValue(undefined);

    let resolveSlowLogo!: (asset: assetImagePrep.PreparedImageAsset) => void;
    let resolveSlowScreenshot!: (asset: assetImagePrep.PreparedImageAsset) => void;
    mockPrepareImageAsset
      .mockImplementationOnce(
        () =>
          new Promise<assetImagePrep.PreparedImageAsset>(resolve => {
            resolveSlowLogo = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<assetImagePrep.PreparedImageAsset>(resolve => {
            resolveSlowScreenshot = resolve;
          })
      );

    render(
      <CreateThumbnail
        onClose={jest.fn()}
        onCreate={onCreate}
        projects={[{ id: 'proj-1', name: 'Main Project' }]}
      />
    );

    // Kick off slow local logo & screenshot prep
    const logoInput = screen.getByLabelText('Upload brand logo');
    fireEvent.change(logoInput, {
      target: { files: [new File(['logo'], 'slow-logo.png', { type: 'image/png' })] },
    });

    const screenshotInput = screen.getByLabelText('Upload UI screenshot');
    fireEvent.change(screenshotInput, {
      target: { files: [new File(['screen'], 'slow-screen.png', { type: 'image/png' })] },
    });

    // Select newer saved logo and saved screenshot before local prep resolves
    fireEvent.click(screen.getByRole('button', { name: /Saved Logo/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Channel Mark/i }));
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));

    fireEvent.click(screen.getByRole('button', { name: /Saved Screenshot/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Analytics Dashboard/i }));
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));

    // Now resolve the stale local preparations
    await act(async () => {
      resolveSlowLogo({
        dataUri: 'data:image/png;base64,STALE_LOCAL_LOGO',
        name: 'slow-logo.png',
        mimeType: 'image/png',
        byteSize: 200,
      });
      resolveSlowScreenshot({
        dataUri: 'data:image/png;base64,STALE_LOCAL_SCREENSHOT',
        name: 'slow-screen.png',
        mimeType: 'image/png',
        byteSize: 200,
      });
    });

    // Newer saved logo and saved screenshot must remain active; stale local chips must NOT appear
    expect(screen.queryByRole('button', { name: 'Remove Logo' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove Screenshot' })).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /Remove saved logo Channel Mark/i })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /Remove saved screenshot Analytics Dashboard/i })
    ).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Thumbnail Prompt/i), {
      target: { value: 'Stale local overlay race test' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Generate 3 Bets/i }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    const submittedAssets = onCreate.mock.calls[0][3].assets;
    expect(submittedAssets).toEqual({
      logoAssetId: 'ua-logo-1',
      screenshotAssetId: 'ua-bg-1',
    });
  });
});

describe('QuickEditAiGenerate & QuickEditView saved asset wiring', () => {
  it('renders saved Face and Logo buttons, opens drawer, and displays removable chips in QuickEditAiGenerate', async () => {
    render(
      <TooltipProvider>
        <QuickEditAiGenerate
          aiPrompt="Epic reaction"
          setAiPrompt={jest.fn()}
          selectedStyle={null}
          setSelectedStyle={jest.fn()}
          loading={false}
          onGenerate={jest.fn()}
          onBack={jest.fn()}
        />
      </TooltipProvider>
    );

    fireEvent.click(screen.getByRole('button', { name: /Saved Face/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Host Smile/i }));
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));

    const removeFaceBtn = screen.getByRole('button', { name: /Remove saved face Host Smile/i });
    expect(removeFaceBtn).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Saved Logo/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Channel Mark/i }));
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));

    const removeLogoBtn = screen.getByRole('button', { name: /Remove saved logo Channel Mark/i });
    expect(removeLogoBtn).toBeInTheDocument();

    fireEvent.click(removeFaceBtn);
    expect(
      screen.queryByRole('button', { name: /Remove saved face Host Smile/i })
    ).not.toBeInTheDocument();
  });

  it('posts to /api/thumbnails/generate-variants with Idempotency-Key when saved assets are selected in QuickEditView', async () => {
    mockAuthPost.mockResolvedValueOnce(
      makeJsonResponse({
        variants: [{ id: 'thumb-1', imageUrl: 'https://cdn.example.com/generated-variant.png' }],
      })
    );

    render(
      <TooltipProvider>
        <MemoryRouter
          future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
          initialEntries={[{ pathname: '/dashboard/quick-edit', state: { initialView: 'ai-generate' } }]}
        >
          <QuickEditView />
        </MemoryRouter>
      </TooltipProvider>
    );

    fireEvent.change(screen.getByPlaceholderText(/person reacting/i), {
      target: { value: 'Shocked face with channel logo' },
    });

    // Pick 1 face from My Uploads + 1 headshot from Brand Kit
    fireEvent.click(screen.getByRole('button', { name: /Saved Face/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Host Smile/i }));
    fireEvent.click(screen.getByRole('tab', { name: /Brand Kit/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Studio Headshot/i }));
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));

    // Pick 1 saved logo
    fireEvent.click(screen.getByRole('button', { name: /Saved Logo/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Channel Mark/i }));
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));

    fireEvent.click(screen.getByRole('button', { name: /Generate Thumbnail/i }));

    await waitFor(() => expect(mockAuthPost).toHaveBeenCalledTimes(1));
    expect(mockCreateAIToolAbortController).toHaveBeenCalledWith('generate-variants');
    expect(mockAuthPost).toHaveBeenCalledWith(
      '/api/thumbnails/generate-variants',
      {
        prompt: 'Shocked face with channel logo',
        variants: 1,
        tier: 'standard',
        layered: true,
        persist: false,
        assets: {
          faceAssetIds: ['ua-face-1'],
          brandPhotoIds: ['bp-head-1'],
          logoAssetId: 'ua-logo-1',
        },
      },
      expect.objectContaining({
        headers: expect.objectContaining({
          'Idempotency-Key': expect.any(String),
        }),
      })
    );
    await waitFor(() => {
      const imgs = screen.getAllByRole('img');
      expect(
        imgs.some(
          img => img.getAttribute('src') === 'https://cdn.example.com/generated-variant.png'
        )
      ).toBe(true);
    });
  });

  it('keeps legacy /api/thumbnails/ai/generate when no saved assets are selected in QuickEditView', async () => {
    mockAuthPost.mockResolvedValueOnce(
      makeJsonResponse({
        images: ['https://cdn.example.com/legacy-result.png'],
      })
    );

    render(
      <TooltipProvider>
        <MemoryRouter
          future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
          initialEntries={[{ pathname: '/dashboard/quick-edit', state: { initialView: 'ai-generate' } }]}
        >
          <QuickEditView />
        </MemoryRouter>
      </TooltipProvider>
    );

    fireEvent.change(screen.getByPlaceholderText(/person reacting/i), {
      target: { value: 'Plain prompt without saved assets' },
    });

    fireEvent.click(screen.getByRole('button', { name: /Generate Thumbnail/i }));

    await waitFor(() => expect(mockAuthPost).toHaveBeenCalledTimes(1));
    expect(mockCreateAIToolAbortController).toHaveBeenCalledWith('generate');
    expect(mockAuthPost).toHaveBeenCalledWith(
      '/api/thumbnails/ai/generate',
      { prompt: 'Plain prompt without saved assets', count: 1 },
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
  });

  it('reuses the same Idempotency-Key on retry after failure and rotates it after success in QuickEditView', async () => {
    mockAuthPost
      .mockResolvedValueOnce(makeJsonResponse({ error: 'Temporary server hiccup' }, false, 503))
      .mockResolvedValueOnce(
        makeJsonResponse({
          variants: [{ id: 'thumb-retry-1', imageUrl: 'https://cdn.example.com/retry-ok.png' }],
        })
      )
      .mockResolvedValueOnce(
        makeJsonResponse({
          variants: [{ id: 'thumb-next-2', imageUrl: 'https://cdn.example.com/next-ok.png' }],
        })
      );

    render(
      <TooltipProvider>
        <MemoryRouter
          future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
          initialEntries={[{ pathname: '/dashboard/quick-edit', state: { initialView: 'ai-generate' } }]}
        >
          <QuickEditView />
        </MemoryRouter>
      </TooltipProvider>
    );

    fireEvent.change(screen.getByPlaceholderText(/person reacting/i), {
      target: { value: 'Retry idempotency test' },
    });

    fireEvent.click(screen.getByRole('button', { name: /Saved Face/i }));
    fireEvent.click(await screen.findByRole('button', { name: /Host Smile/i }));
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));

    // 1st attempt fails
    fireEvent.click(screen.getByRole('button', { name: /Generate Thumbnail/i }));
    expect(await screen.findByText(/Temporary server hiccup/i)).toBeInTheDocument();

    // 2nd attempt (retry with same inputs) succeeds -> MUST reuse exact same Idempotency-Key
    fireEvent.click(screen.getByRole('button', { name: /Generate Thumbnail/i }));
    await waitFor(() => expect(mockAuthPost).toHaveBeenCalledTimes(2));

    const firstKey = (mockAuthPost.mock.calls[0][2]?.headers as Record<string, string>)[
      'Idempotency-Key'
    ];
    const retryKey = (mockAuthPost.mock.calls[1][2]?.headers as Record<string, string>)[
      'Idempotency-Key'
    ];
    expect(firstKey).toBeTruthy();
    expect(retryKey).toBe(firstKey);

    // Wait for result screen, navigate back to AI Generate via Start Over -> Generate with AI, and run again
    await waitFor(() => {
      expect(
        screen
          .getAllByRole('img')
          .some(img => img.getAttribute('src') === 'https://cdn.example.com/retry-ok.png')
      ).toBe(true);
    });

    fireEvent.click(screen.getByRole('button', { name: /Start Over/i }));
    fireEvent.click(screen.getByRole('button', { name: /AI Generate/i }));
    fireEvent.click(screen.getByRole('button', { name: /Generate Thumbnail/i }));
    await waitFor(() => expect(mockAuthPost).toHaveBeenCalledTimes(3));

    const rotatedKey = (mockAuthPost.mock.calls[2][2]?.headers as Record<string, string>)[
      'Idempotency-Key'
    ];
    expect(rotatedKey).toBeTruthy();
    expect(rotatedKey).not.toBe(firstKey);
  });
});
