import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import { MemoryRouter } from 'react-router-dom';
import { Provider as TooltipProvider } from '@radix-ui/react-tooltip';
import { loadPersistedState, savePersistedState } from '../persistence';
import QuickEditView from '../QuickEditView';
import type { PersistedState } from '../types';
import * as quickEditService from '../../../../services/quickEditService';
import * as apiUtils from '../../../../utils/api';

jest.mock('../../../../services/quickEditService', () => ({
  getUserAssets: jest.fn(),
  detectPlatform: jest.fn(),
  isValidUrl: jest.fn(),
  saveUrlHistory: jest.fn(),
  fetchVideoFramesStreaming: jest.fn(),
  uploadAsset: jest.fn(),
}));

jest.mock('../../../../utils/api', () => ({
  authGet: jest.fn(),
  authPost: jest.fn(),
  createAIToolAbortController: jest.fn(() => ({
    controller: new AbortController(),
    timeoutId: setTimeout(() => {}, 10_000),
    didTimeout: () => false,
  })),
}));

jest.mock('../../../../hooks/useSaveThumbnail', () => ({
  useSaveThumbnail: () => ({
    triggerSave: jest.fn(),
    SaveModal: null,
    isSaving: false,
  }),
}));

jest.mock('../../../../hooks/useAITextGenerator', () => ({
  useAITextGenerator: () => ({
    clearVisionAnalysis: jest.fn(),
    clearSuggestions: jest.fn(),
  }),
}));

jest.mock('../../../ui/RecreateBetterModal', () => ({
  __esModule: true,
  default: () => null,
}));

const mockGetUserAssets = quickEditService.getUserAssets as jest.MockedFunction<
  typeof quickEditService.getUserAssets
>;
const mockAuthPost = apiUtils.authPost as jest.MockedFunction<typeof apiUtils.authPost>;

function makeBasePersistedState(): PersistedState {
  return {
    view: 'ai-generate',
    urlInput: '',
    videoTitle: '',
    selectedFrameIdx: null,
    resultImageUrl: null,
    originalImageUrl: null,
    videoFrames: [],
    aiPrompt: 'Reaction thumbnail',
    selectedStyle: 'bold',
  };
}

describe('QuickEdit persistence for savedFaces & savedLogo', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
  });

  it('round-trips valid savedFaces and savedLogo through sessionStorage', () => {
    const state: PersistedState = {
      ...makeBasePersistedState(),
      savedFaces: [
        {
          source: 'user_asset',
          id: 'ua-face-1',
          url: 'https://cdn.example.com/face-1.png',
          name: 'Host Smile',
        },
        {
          source: 'brand_photo',
          id: 'bp-head-1',
          url: '/uploads/headshot-1.png',
          name: 'Studio Headshot',
        },
      ],
      savedLogo: {
        source: 'user_asset',
        id: 'ua-logo-1',
        url: 'https://cdn.example.com/logo-1.png',
        name: 'Channel Mark',
      },
    };

    savePersistedState(state);
    const loaded = loadPersistedState();

    expect(loaded.savedFaces).toEqual(state.savedFaces);
    expect(loaded.savedLogo).toEqual(state.savedLogo);
  });

  it('sanitizes persisted savedFaces and savedLogo: rejects unsafe URLs, control chars, invalid sources, duplicates, and caps faces to 3', () => {
    sessionStorage.setItem(
      'quickedit_state',
      JSON.stringify({
        ...makeBasePersistedState(),
        savedFaces: [
          {
            source: 'user_asset',
            id: 'ua-ok-1',
            url: 'https://cdn.example.com/1.png',
            name: 'Valid 1',
          },
          // Duplicate of ua-ok-1 -> must be deduplicated
          {
            source: 'user_asset',
            id: 'ua-ok-1',
            url: 'https://cdn.example.com/1.png',
            name: 'Valid 1 Dup',
          },
          // Unsafe javascript: URL -> rejected
          {
            source: 'user_asset',
            id: 'ua-xss',
            url: 'javascript:alert(1)',
            name: 'Bad XSS',
          },
          // Control char URL -> rejected
          {
            source: 'user_asset',
            id: 'ua-ctrl',
            url: '/\t/evil.com/x.png',
            name: 'Bad Control',
          },
          // Invalid source -> rejected
          {
            source: 'external_evil',
            id: 'ext-1',
            url: 'https://cdn.example.com/ext.png',
            name: 'Bad Source',
          },
          // Empty ID -> rejected
          {
            source: 'user_asset',
            id: '   ',
            url: 'https://cdn.example.com/empty-id.png',
            name: 'Empty ID',
          },
          // Oversized ID (>128 chars) -> rejected
          {
            source: 'user_asset',
            id: 'a'.repeat(129),
            url: 'https://cdn.example.com/long-id.png',
            name: 'Long ID',
          },
          {
            source: 'brand_photo',
            id: 'bp-ok-2',
            url: 'https://cdn.example.com/2.png',
            name: 'Valid 2',
          },
          {
            source: 'user_asset',
            id: 'ua-ok-3',
            url: '/uploads/3.png',
            name: 'Valid 3',
          },
          // 4th valid face -> must be capped to 3
          {
            source: 'user_asset',
            id: 'ua-ok-4',
            url: 'https://cdn.example.com/4.png',
            name: 'Overflow 4',
          },
        ],
        // brand_photo is NOT allowed for savedLogo (must be user_asset)
        savedLogo: {
          source: 'brand_photo',
          id: 'bp-logo-bad',
          url: 'https://cdn.example.com/logo.png',
          name: 'Invalid Logo Source',
        },
      })
    );

    const loaded = loadPersistedState();
    expect(loaded.savedFaces).toEqual([
      {
        source: 'user_asset',
        id: 'ua-ok-1',
        url: 'https://cdn.example.com/1.png',
        name: 'Valid 1',
      },
      {
        source: 'brand_photo',
        id: 'bp-ok-2',
        url: 'https://cdn.example.com/2.png',
        name: 'Valid 2',
      },
      {
        source: 'user_asset',
        id: 'ua-ok-3',
        url: '/uploads/3.png',
        name: 'Valid 3',
      },
    ]);
    expect(loaded.savedLogo).toBeNull();
  });

  it('rejects savedLogo with unsafe URL even when source is user_asset', () => {
    sessionStorage.setItem(
      'quickedit_state',
      JSON.stringify({
        ...makeBasePersistedState(),
        savedLogo: {
          source: 'user_asset',
          id: 'ua-logo-bad',
          url: 'javascript:alert(1)',
          name: 'XSS Logo',
        },
      })
    );

    const loaded = loadPersistedState();
    expect(loaded.savedLogo).toBeNull();
  });
});

describe('QuickEditView saved attachments persistence & persist: false generation', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
    mockGetUserAssets.mockResolvedValue([]);
  });

  it('restores savedFaces and savedLogo from sessionStorage and sends persist: false to generate-variants', async () => {
    savePersistedState({
      ...makeBasePersistedState(),
      aiPrompt: 'Restored saved attachments prompt',
      selectedStyle: null,
      savedFaces: [
        {
          source: 'user_asset',
          id: 'ua-face-restored',
          url: 'https://cdn.example.com/face-restored.png',
          name: 'Restored Face',
        },
      ],
      savedLogo: {
        source: 'user_asset',
        id: 'ua-logo-restored',
        url: 'https://cdn.example.com/logo-restored.png',
        name: 'Restored Logo',
      },
    });

    mockAuthPost.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        variants: [{ id: 'temp-1', imageUrl: 'https://cdn.example.com/preview.png' }],
      }),
    } as Response);

    render(
      <TooltipProvider>
        <MemoryRouter
          future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
          initialEntries={[
            { pathname: '/dashboard/quick-edit', state: { initialView: 'ai-generate' } },
          ]}
        >
          <QuickEditView />
        </MemoryRouter>
      </TooltipProvider>
    );

    // Restored chips must render immediately on mount
    expect(
      screen.getByRole('button', { name: /Remove saved face Restored Face/i })
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /Remove saved logo Restored Logo/i })
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Generate Thumbnail/i }));

    await waitFor(() => expect(mockAuthPost).toHaveBeenCalledTimes(1));
    expect(mockAuthPost).toHaveBeenCalledWith(
      '/api/thumbnails/generate-variants',
      {
        prompt: 'Restored saved attachments prompt',
        variants: 1,
        tier: 'standard',
        layered: true,
        persist: false,
        assets: {
          faceAssetIds: ['ua-face-restored'],
          logoAssetId: 'ua-logo-restored',
        },
      },
      expect.objectContaining({
        headers: expect.objectContaining({
          'Idempotency-Key': expect.any(String),
        }),
      })
    );
  });
});
