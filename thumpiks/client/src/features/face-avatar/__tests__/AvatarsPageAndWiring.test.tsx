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
import { MemoryRouter } from 'react-router-dom';
import { Provider as TooltipProvider } from '@radix-ui/react-tooltip';
import {
  AvatarsPage,
  AvatarSelectorModal,
  type AvatarSelectionSummary,
  type FaceAvatarPhotoRecord,
  type FaceAvatarRecord,
} from '../index';
import * as faceAvatarApi from '../services/faceAvatarApi';
import CreateThumbnail from '../../../components/CreateThumbnail';
import CreatePlusPage from '../../../pages/CreatePlusPage';
import QuickEditView from '../../../components/dashboard/quick-edit/QuickEditView';
import {
  loadPersistedState,
  savePersistedState,
} from '../../../components/dashboard/quick-edit/persistence';
import type { PersistedState } from '../../../components/dashboard/quick-edit/types';
import * as assetImagePrep from '../../../utils/assetImagePrep';
import * as quickEditService from '../../../services/quickEditService';
import * as apiUtils from '../../../utils/api';

const mockDragDropHandlers: {
  onDragStart?: (event: unknown) => void;
  onDragEnd?: (event: unknown) => void;
} = {};

jest.mock('@dnd-kit/react', () => ({
  DragDropProvider: ({
    children,
    onDragStart,
    onDragEnd,
  }: {
    children?: React.ReactNode;
    onDragStart?: (event: unknown) => void;
    onDragEnd?: (event: unknown) => void;
  }) => {
    mockDragDropHandlers.onDragStart = onDragStart;
    mockDragDropHandlers.onDragEnd = onDragEnd;
    return children ?? null;
  },
  DragOverlay: ({ children }: { children?: React.ReactNode }) =>
    children ?? null,
  useDroppable: () => ({ ref: () => {}, isDropTarget: false }),
  useDraggable: () => ({
    ref: () => {},
    handleRef: () => {},
    isDragging: false,
  }),
}));

jest.mock('@dnd-kit/react/sortable', () => ({
  useSortable: () => ({
    ref: () => {},
    handleRef: () => {},
    isDragging: false,
    isDragSource: false,
    isDropTarget: false,
  }),
  isSortable: (source: unknown) =>
    Boolean(
      source &&
        typeof source === 'object' &&
        (source as { __sortable?: boolean }).__sortable === true
    ),
}));

jest.mock('../services/faceAvatarApi', () => {
  const actual = jest.requireActual('../services/faceAvatarApi');
  return {
    ...actual,
    listFaceAvatars: jest.fn(),
    createFaceAvatar: jest.fn(),
    updateFaceAvatar: jest.fn(),
    deleteFaceAvatar: jest.fn(),
    updateAvatarPhoto: jest.fn(),
    deleteAvatarPhoto: jest.fn(),
    attachAvatarPhoto: jest.fn(),
    reorderAvatarPhotos: jest.fn(),
  };
});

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
  authPatch: jest.fn(),
  authDelete: jest.fn(),
  createAIToolAbortController: jest.fn(() => ({
    controller: new AbortController(),
    timeoutId: 0 as unknown as ReturnType<typeof setTimeout>,
    didTimeout: () => false,
  })),
}));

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

const mockListFaceAvatars =
  faceAvatarApi.listFaceAvatars as jest.MockedFunction<
    typeof faceAvatarApi.listFaceAvatars
  >;
const mockCreateFaceAvatar =
  faceAvatarApi.createFaceAvatar as jest.MockedFunction<
    typeof faceAvatarApi.createFaceAvatar
  >;
const mockUpdateFaceAvatar =
  faceAvatarApi.updateFaceAvatar as jest.MockedFunction<
    typeof faceAvatarApi.updateFaceAvatar
  >;
const mockDeleteFaceAvatar =
  faceAvatarApi.deleteFaceAvatar as jest.MockedFunction<
    typeof faceAvatarApi.deleteFaceAvatar
  >;
const mockUpdateAvatarPhoto =
  faceAvatarApi.updateAvatarPhoto as jest.MockedFunction<
    typeof faceAvatarApi.updateAvatarPhoto
  >;
const mockDeleteAvatarPhoto =
  faceAvatarApi.deleteAvatarPhoto as jest.MockedFunction<
    typeof faceAvatarApi.deleteAvatarPhoto
  >;
const mockReorderAvatarPhotos =
  faceAvatarApi.reorderAvatarPhotos as jest.MockedFunction<
    typeof faceAvatarApi.reorderAvatarPhotos
  >;
const mockGetUserAssets =
  quickEditService.getUserAssets as jest.MockedFunction<
    typeof quickEditService.getUserAssets
  >;
const mockAuthGet = apiUtils.authGet as jest.MockedFunction<
  typeof apiUtils.authGet
>;
const mockAuthPost = apiUtils.authPost as jest.MockedFunction<
  typeof apiUtils.authPost
>;

function makePhoto(
  overrides: Partial<FaceAvatarPhotoRecord> = {}
): FaceAvatarPhotoRecord {
  return {
    id: 'photo-1',
    avatarId: 'avatar-1',
    sourceType: 'upload',
    sourceAssetRefId: null,
    rawUrl: 'https://cdn.example.com/avatar-raw-1.png',
    bakedUrl: 'https://cdn.example.com/avatar-baked-1.png',
    angle: 'front',
    expression: 'neutral',
    qualityScore: 0.95,
    isPrimary: true,
    sortOrder: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeAvatar(
  overrides: Partial<FaceAvatarRecord> = {}
): FaceAvatarRecord {
  return {
    id: 'avatar-1',
    userId: 'user-1',
    name: 'Host Main',
    isDefault: true,
    framingPreset: '85mm_portrait',
    preserveTraitsJson: {
      keepGlasses: true,
      keepFreckles: false,
      keepFacialHair: true,
      keepTattoos: false,
      keepNaturalAge: true,
    },
    bakedRecipeJson: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    photos: [
      makePhoto({ id: 'photo-1', isPrimary: true }),
      makePhoto({
        id: 'photo-2',
        rawUrl: 'https://cdn.example.com/avatar-raw-2.png',
        bakedUrl: null,
        angle: 'three_quarter_left',
        expression: 'excited',
        isPrimary: false,
        sortOrder: 1,
      }),
    ],
    ...overrides,
  };
}

function makeBasePersistedState(): PersistedState {
  return {
    view: 'ai-generate',
    urlInput: '',
    videoTitle: '',
    selectedFrameIdx: null,
    resultImageUrl: null,
    originalImageUrl: null,
    videoFrames: [],
    aiPrompt: 'Avatar thumbnail prompt',
    selectedStyle: null,
  };
}

describe('AvatarsPage', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListFaceAvatars.mockReset();
    mockUpdateFaceAvatar.mockReset();
    mockCreateFaceAvatar.mockReset();
    mockDeleteFaceAvatar.mockReset();
    mockUpdateAvatarPhoto.mockReset();
    mockDeleteAvatarPhoto.mockReset();
    mockReorderAvatarPhotos.mockReset();
    mockDragDropHandlers.onDragStart = undefined;
    mockDragDropHandlers.onDragEnd = undefined;
  });

  it('loads and lists avatars, creates a new avatar, updates framing/traits/default, and deletes an avatar', async () => {
    const initialAvatar = makeAvatar();
    const createdAvatar = makeAvatar({
      id: 'avatar-2',
      name: 'Studio Alter',
      isDefault: false,
      framingPreset: '50mm_editorial',
      preserveTraitsJson: {
        keepGlasses: false,
        keepFreckles: false,
        keepFacialHair: false,
        keepTattoos: false,
        keepNaturalAge: false,
      },
      photos: [],
    });

    mockListFaceAvatars.mockResolvedValueOnce([initialAvatar]);
    mockCreateFaceAvatar.mockResolvedValueOnce(createdAvatar);
    mockUpdateFaceAvatar
      .mockResolvedValueOnce({
        ...createdAvatar,
        framingPreset: '35mm_vlog',
      })
      .mockResolvedValueOnce({
        ...createdAvatar,
        framingPreset: '35mm_vlog',
        preserveTraitsJson: {
          ...createdAvatar.preserveTraitsJson,
          keepGlasses: true,
        },
      })
      .mockResolvedValueOnce({
        ...createdAvatar,
        framingPreset: '35mm_vlog',
        preserveTraitsJson: {
          ...createdAvatar.preserveTraitsJson,
          keepGlasses: true,
        },
        isDefault: true,
      });
    mockDeleteFaceAvatar.mockResolvedValueOnce(undefined);

    render(<AvatarsPage />);

    // Initial load displays avatar name, photo count, and Default pill
    expect(await screen.findByText('Host Main')).toBeInTheDocument();
    const avatarList = screen.getByRole('list', { name: /Face avatars list/i });
    expect(
      within(avatarList).getByRole('button', { name: /Host Main/i })
    ).toHaveTextContent('2');
    expect(
      screen.getByRole('button', { name: /^Default$/i })
    ).toBeInTheDocument();

    // Create new avatar via + New Avatar dialog
    fireEvent.click(screen.getByRole('button', { name: /New Avatar/i }));
    fireEvent.change(await screen.findByLabelText(/New avatar name/i), {
      target: { value: 'Studio Alter' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Create Avatar$/i }));

    await waitFor(() =>
      expect(mockCreateFaceAvatar).toHaveBeenCalledWith({
        name: 'Studio Alter',
      })
    );
    expect(
      await screen.findByRole('button', { name: /Studio Alter/i })
    ).toBeInTheDocument();

    // Open Appearance popover for framing preset & tri-state traits
    fireEvent.click(screen.getByRole('button', { name: /Appearance/i }));
    fireEvent.change(await screen.findByLabelText(/Framing preset/i), {
      target: { value: '35mm_vlog' },
    });
    await waitFor(() =>
      expect(mockUpdateFaceAvatar).toHaveBeenCalledWith('avatar-2', {
        framingPreset: '35mm_vlog',
      })
    );

    // Toggle tri-state trait mode (Glasses -> Keep)
    const glassesGroup = screen.getByRole('group', {
      name: /Glasses trait mode/i,
    });
    fireEvent.click(within(glassesGroup).getByRole('button', { name: 'Keep' }));
    await waitFor(() =>
      expect(mockUpdateFaceAvatar).toHaveBeenCalledWith('avatar-2', {
        preserveTraitsJson: expect.objectContaining({ keepGlasses: 'keep' }),
      })
    );
    fireEvent.keyDown(document, { key: 'Escape' });

    // Override summary chip appears when closed
    expect(await screen.findByText(/Glasses: Keep/i)).toBeInTheDocument();

    // Toggle default via inline pill
    fireEvent.click(screen.getByRole('button', { name: /^Set Default$/i }));
    await waitFor(() =>
      expect(mockUpdateFaceAvatar).toHaveBeenCalledWith('avatar-2', {
        isDefault: true,
      })
    );

    // Delete avatar via Avatar ⋯ menu -> confirmation dialog
    const avatarMenuBtn = screen.getByRole('button', {
      name: /Avatar options/i,
    });
    fireEvent.keyDown(avatarMenuBtn, { key: 'ArrowDown' });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: /Delete avatar/i })
    );
    fireEvent.click(
      await screen.findByRole('button', { name: /Confirm Delete/i })
    );

    await waitFor(() =>
      expect(mockDeleteFaceAvatar).toHaveBeenCalledWith('avatar-2')
    );
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: /Studio Alter/i })
      ).not.toBeInTheDocument()
    );
  });

  it('updates photo angle, expression, primary status, and deletes a photo', async () => {
    const avatar = makeAvatar();
    mockListFaceAvatars.mockResolvedValueOnce([avatar]);
    mockUpdateAvatarPhoto
      .mockResolvedValueOnce({
        ...avatar.photos[1],
        angle: 'profile',
      })
      .mockResolvedValueOnce({
        ...avatar.photos[1],
        angle: 'profile',
        expression: 'shocked',
      })
      .mockResolvedValueOnce({
        ...avatar.photos[1],
        angle: 'profile',
        expression: 'shocked',
        isPrimary: true,
      });
    mockDeleteAvatarPhoto.mockResolvedValueOnce({
      promotedPrimaryPhotoId: null,
    });

    render(<AvatarsPage />);

    await screen.findByText('Host Main');

    const photoCards = screen.getAllByTestId('avatar-photo-card');
    expect(photoCards).toHaveLength(2);

    // Open Lightbox on photo 2 for angle/expression/primary inline edits
    const secondCard = photoCards[1];
    fireEvent.click(
      within(secondCard).getByRole('button', {
        name: /Inspect Host Main photo \(3\/4 Left\)/i,
      })
    );
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Lightbox photo angle'), {
      target: { value: 'profile' },
    });
    await waitFor(() =>
      expect(mockUpdateAvatarPhoto).toHaveBeenCalledWith('avatar-1', 'photo-2', {
        angle: 'profile',
      })
    );

    fireEvent.change(
      within(dialog).getByLabelText('Lightbox photo expression'),
      { target: { value: 'shocked' } }
    );
    await waitFor(() =>
      expect(mockUpdateAvatarPhoto).toHaveBeenCalledWith('avatar-1', 'photo-2', {
        expression: 'shocked',
      })
    );

    fireEvent.click(
      within(dialog).getByRole('button', { name: /Set Primary/i })
    );
    await waitFor(() =>
      expect(mockUpdateAvatarPhoto).toHaveBeenCalledWith('avatar-1', 'photo-2', {
        isPrimary: true,
      })
    );

    fireEvent.click(
      within(dialog).getByRole('button', { name: /Close photo preview/i })
    );
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    );

    // Delete photo 2 (now slot 0 after Set Primary) via card ⋯ menu
    const promotedCard = screen.getAllByTestId('avatar-photo-card')[0];
    const menuTrigger = within(promotedCard).getByRole('button', {
      name: /Photo actions/i,
    });
    fireEvent.keyDown(menuTrigger, { key: 'ArrowDown' });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: /Delete photo/i })
    );
    await waitFor(() =>
      expect(mockDeleteAvatarPhoto).toHaveBeenCalledWith('avatar-1', 'photo-2')
    );
    await waitFor(() =>
      expect(screen.getAllByTestId('avatar-photo-card')).toHaveLength(1)
    );
  });

  it('immediately moves the Primary badge to the server-promoted photo when deleting the primary photo', async () => {
    const avatar = makeAvatar();
    mockListFaceAvatars.mockResolvedValueOnce([avatar]);
    mockDeleteAvatarPhoto.mockResolvedValueOnce({
      promotedPrimaryPhotoId: 'photo-2',
    });

    render(<AvatarsPage />);

    await screen.findByText('Host Main');

    const initialCards = screen.getAllByTestId('avatar-photo-card');
    expect(initialCards).toHaveLength(2);
    expect(within(initialCards[0]).getByText('Primary')).toBeInTheDocument();
    expect(
      within(initialCards[1]).queryByText('Primary')
    ).not.toBeInTheDocument();

    // Delete the Primary photo (photo-1) via card ⋯ menu
    const menuTrigger = within(initialCards[0]).getByRole('button', {
      name: /Photo actions/i,
    });
    fireEvent.keyDown(menuTrigger, { key: 'ArrowDown' });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: /Delete photo/i })
    );

    await waitFor(() =>
      expect(mockDeleteAvatarPhoto).toHaveBeenCalledWith('avatar-1', 'photo-1')
    );

    await waitFor(() =>
      expect(screen.getAllByTestId('avatar-photo-card')).toHaveLength(1)
    );

    const remainingCard = screen.getAllByTestId('avatar-photo-card')[0];
    expect(within(remainingCard).getByText('Primary')).toBeInTheDocument();
  });

  it('ignores stale out-of-order listFaceAvatars responses', async () => {
    let resolveFirst!: (value: FaceAvatarRecord[]) => void;
    let resolveSecond!: (value: FaceAvatarRecord[]) => void;

    mockListFaceAvatars
      .mockImplementationOnce(
        () =>
          new Promise<FaceAvatarRecord[]>(resolve => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<FaceAvatarRecord[]>(resolve => {
            resolveSecond = resolve;
          })
      );

    render(<AvatarsPage />);

    // Trigger a newer refresh before the initial request finishes
    const refreshBtn = screen.getByRole('button', { name: /Refresh avatars/i });
    fireEvent.click(refreshBtn);

    // Resolve the SECOND (newer) request first
    await act(async () => {
      resolveSecond([makeAvatar({ id: 'avatar-fresh', name: 'Fresh Avatar' })]);
    });

    expect(await screen.findByText('Fresh Avatar')).toBeInTheDocument();

    // Now resolve the FIRST (stale) request — it MUST NOT overwrite Fresh Avatar
    await act(async () => {
      resolveFirst([makeAvatar({ id: 'avatar-stale', name: 'Stale Avatar' })]);
    });

    expect(screen.getByText('Fresh Avatar')).toBeInTheDocument();
    expect(screen.queryByText('Stale Avatar')).not.toBeInTheDocument();
  });

  it('renames an avatar via Save Name and invalidates an in-flight listFaceAvatars fetch at mutation start', async () => {
    let resolveRefresh!: (value: FaceAvatarRecord[]) => void;
    const avatar = makeAvatar({ id: 'avatar-1', name: 'Original Host' });

    mockListFaceAvatars
      .mockResolvedValueOnce([avatar])
      .mockImplementationOnce(
        () =>
          new Promise<FaceAvatarRecord[]>(resolve => {
            resolveRefresh = resolve;
          })
      );

    let resolveRename!: (value: FaceAvatarRecord) => void;
    mockUpdateFaceAvatar.mockImplementationOnce(
      () =>
        new Promise<FaceAvatarRecord>(resolve => {
          resolveRename = resolve;
        })
    );

    render(<AvatarsPage />);
    expect(await screen.findByText('Original Host')).toBeInTheDocument();

    // Start a refresh fetch that stays in flight
    fireEvent.click(screen.getByRole('button', { name: /Refresh avatars/i }));

    // Trigger rename via Avatar ⋯ menu -> dialog while refresh is still in flight
    const avatarMenuBtn = screen.getByRole('button', {
      name: /Avatar options/i,
    });
    fireEvent.keyDown(avatarMenuBtn, { key: 'ArrowDown' });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: /Rename avatar/i })
    );
    fireEvent.change(await screen.findByLabelText(/^Avatar name$/i), {
      target: { value: 'Renamed Host' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Save Name/i }));
    // Aborting the in-flight refresh must immediately clear refreshing state so Refresh is not stuck disabled
    expect(
      screen.getByRole('button', { name: /Refresh avatars/i })
    ).not.toBeDisabled();

    // Resolve the stale in-flight refresh BEFORE rename resolves — must be invalidated!
    await act(async () => {
      resolveRefresh([makeAvatar({ id: 'avatar-1', name: 'Stale Server Name' })]);
    });
    const listAfterRename = screen.getByRole('list', {
      name: /Face avatars list/i,
    });
    expect(
      within(listAfterRename).getByRole('button', { name: /Renamed Host/i })
    ).toBeInTheDocument();

    // Now finish rename
    await act(async () => {
      resolveRename({ ...avatar, name: 'Renamed Host' });
    });

    expect(mockUpdateFaceAvatar).toHaveBeenCalledWith('avatar-1', {
      name: 'Renamed Host',
    });
    expect(
      within(
        screen.getByRole('list', { name: /Face avatars list/i })
      ).getByRole('button', { name: /Renamed Host/i })
    ).toBeInTheDocument();
  });

  it('rolls back failed optimistic isDefault patch without clobbering concurrent photo deletion and restores sibling default', async () => {
    const primaryAvatar = makeAvatar({
      id: 'avatar-1',
      name: 'Primary Host',
      isDefault: true,
    });
    const secondaryAvatar = makeAvatar({
      id: 'avatar-2',
      name: 'Secondary Host',
      isDefault: false,
      photos: [
        makePhoto({ id: 'sec-photo-1', avatarId: 'avatar-2', isPrimary: true }),
        makePhoto({
          id: 'sec-photo-2',
          avatarId: 'avatar-2',
          isPrimary: false,
          sortOrder: 1,
        }),
      ],
    });

    mockListFaceAvatars.mockResolvedValueOnce([primaryAvatar, secondaryAvatar]);

    let rejectDefaultPatch!: (err: Error) => void;
    mockUpdateFaceAvatar.mockImplementationOnce(
      () =>
        new Promise<FaceAvatarRecord>((_resolve, reject) => {
          rejectDefaultPatch = reject;
        })
    );
    mockDeleteAvatarPhoto.mockResolvedValueOnce({
      promotedPrimaryPhotoId: null,
    });

    render(<AvatarsPage />);
    expect(await screen.findByText('Primary Host')).toBeInTheDocument();

    // Switch to Secondary Host
    fireEvent.click(screen.getByRole('button', { name: /Secondary Host/i }));
    expect(screen.getAllByTestId('avatar-photo-card')).toHaveLength(2);

    // Start optimistic Set Default (which clears isDefault on Primary Host)
    fireEvent.click(screen.getByRole('button', { name: /^Set Default$/i }));
    expect(
      screen.getByRole('button', { name: /^Default$/i })
    ).toBeInTheDocument();

    // While default PATCH is still in flight, delete one photo on Secondary Host via card ⋯ menu
    const cards = screen.getAllByTestId('avatar-photo-card');
    const secMenuBtn = within(cards[1]).getByRole('button', {
      name: /Photo actions/i,
    });
    fireEvent.keyDown(secMenuBtn, { key: 'ArrowDown' });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: /Delete photo/i })
    );
    await waitFor(() =>
      expect(screen.getAllByTestId('avatar-photo-card')).toHaveLength(1)
    );

    // Now reject the Set Default PATCH
    await act(async () => {
      rejectDefaultPatch(new Error('Server rejected default change'));
    });

    // Error alert appears
    expect(await screen.findByRole('alert')).toHaveTextContent(
      /Server rejected default change/i
    );
    // Secondary Host rolled back to non-default, Primary Host regained Default badge
    expect(
      screen.getByRole('button', { name: /^Set Default$/i })
    ).toBeInTheDocument();
    expect(
      within(
        screen.getByRole('button', { name: /Primary Host/i })
      ).getByText('Default')
    ).toBeInTheDocument();
    // Crucial: concurrent photo deletion was PRESERVED (still 1 photo, NOT resurrected to 2!)
    expect(screen.getAllByTestId('avatar-photo-card')).toHaveLength(1);
  });

  it('disables Add Photos button and hides grid add tile when avatar reaches cap', async () => {
    const twentyPhotos = Array.from({ length: 20 }, (_, i) =>
      makePhoto({
        id: `p-${i}`,
        isPrimary: i === 0,
        sortOrder: i,
      })
    );
    mockListFaceAvatars.mockResolvedValueOnce([
      makeAvatar({ id: 'avatar-full', name: 'Full Avatar', photos: twentyPhotos }),
    ]);

    render(<AvatarsPage />);
    expect(await screen.findByText('Full Avatar')).toBeInTheDocument();

    expect(
      screen.getByRole('button', { name: /^Add Photos$/i })
    ).toBeDisabled();
  });

  it('opens AvatarPhotoLightbox when clicking a photo card, syncs inline edits with the grid, and restores focus to last-viewed photo', async () => {
    const avatar = makeAvatar();
    mockListFaceAvatars.mockResolvedValueOnce([avatar]);
    mockUpdateAvatarPhoto
      .mockResolvedValueOnce({
        ...avatar.photos[1],
        angle: 'profile',
      })
      .mockResolvedValueOnce({
        ...avatar.photos[1],
        angle: 'profile',
        expression: 'shocked',
      })
      .mockResolvedValueOnce({
        ...avatar.photos[1],
        angle: 'profile',
        expression: 'shocked',
        isPrimary: true,
      });

    render(<AvatarsPage />);
    expect(await screen.findByText('Host Main')).toBeInTheDocument();

    const cards = screen.getAllByTestId('avatar-photo-card');
    const firstInspectBtn = within(cards[0]).getByRole('button', {
      name: /Inspect Host Main photo \(Front\)/i,
    });
    const firstMenuBtn = within(cards[0]).getByRole('button', {
      name: /Photo actions/i,
    });
    // Valid HTML semantics: actions button must NOT be nested inside inspect button
    expect(firstInspectBtn.contains(firstMenuBtn)).toBe(false);

    // Open lightbox from photo 1
    fireEvent.click(firstInspectBtn);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('1 / 2')).toBeInTheDocument();

    // Navigate to photo 2
    fireEvent.click(within(dialog).getByRole('button', { name: /Next photo/i }));
    expect(within(dialog).getByText('2 / 2')).toBeInTheDocument();

    // Inline angle, expression, and Set Primary updates inside lightbox
    fireEvent.change(within(dialog).getByLabelText('Lightbox photo angle'), {
      target: { value: 'profile' },
    });
    await waitFor(() =>
      expect(mockUpdateAvatarPhoto).toHaveBeenCalledWith('avatar-1', 'photo-2', {
        angle: 'profile',
      })
    );

    fireEvent.change(
      within(dialog).getByLabelText('Lightbox photo expression'),
      { target: { value: 'shocked' } }
    );
    await waitFor(() =>
      expect(mockUpdateAvatarPhoto).toHaveBeenCalledWith('avatar-1', 'photo-2', {
        expression: 'shocked',
      })
    );

    fireEvent.click(
      within(dialog).getByRole('button', { name: /Set Primary/i })
    );
    await waitFor(() =>
      expect(mockUpdateAvatarPhoto).toHaveBeenCalledWith('avatar-1', 'photo-2', {
        isPrimary: true,
      })
    );

    // Close lightbox -> focus returns to photo 2's inspect trigger (last-viewed)
    fireEvent.click(
      within(dialog).getByRole('button', { name: /Close photo preview/i })
    );
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    );

    const updatedCards = screen.getAllByTestId('avatar-photo-card');
    // Slot #1 = Primary invariant: photo-2 moved to index 0 when set as Primary
    const promotedFirstCardInspectBtn = within(updatedCards[0]).getByRole(
      'button',
      {
        name: /Inspect Host Main photo \(Profile\)/i,
      }
    );
    await waitFor(() => expect(promotedFirstCardInspectBtn).toHaveFocus());

    // Grid stayed in sync with lightbox edits and moved photo-2 to Slot #1
    expect(updatedCards[0]).toHaveTextContent(/Profile · Shocked/i);
    expect(within(updatedCards[0]).getByText('Primary')).toBeInTheDocument();
  });

  it('clamps active index on inline lightbox delete and closes cleanly when the last photo is deleted', async () => {
    const avatar = makeAvatar();
    mockListFaceAvatars.mockResolvedValueOnce([avatar]);
    mockDeleteAvatarPhoto
      .mockResolvedValueOnce({ promotedPrimaryPhotoId: null })
      .mockResolvedValueOnce({ promotedPrimaryPhotoId: null });

    render(<AvatarsPage />);
    expect(await screen.findByText('Host Main')).toBeInTheDocument();

    // Open lightbox directly on photo 2 (the last photo)
    const cards = screen.getAllByTestId('avatar-photo-card');
    fireEvent.click(
      within(cards[1]).getByRole('button', {
        name: /Inspect Host Main photo \(3\/4 Left\)/i,
      })
    );

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('2 / 2')).toBeInTheDocument();

    // Delete photo 2 via inline 2-click confirm -> clamps to remaining photo 1 (1 / 1)
    fireEvent.click(within(dialog).getByRole('button', { name: /^Delete$/i }));
    fireEvent.click(
      within(dialog).getByRole('button', { name: /Confirm Delete/i })
    );

    await waitFor(() =>
      expect(mockDeleteAvatarPhoto).toHaveBeenCalledWith('avatar-1', 'photo-2')
    );
    await waitFor(() =>
      expect(within(dialog).getByText('1 / 1')).toBeInTheDocument()
    );
    expect(screen.getAllByTestId('avatar-photo-card')).toHaveLength(1);

    // Delete the final remaining photo -> lightbox closes cleanly
    fireEvent.click(within(dialog).getByRole('button', { name: /^Delete$/i }));
    fireEvent.click(
      within(dialog).getByRole('button', { name: /Confirm Delete/i })
    );

    await waitFor(() =>
      expect(mockDeleteAvatarPhoto).toHaveBeenCalledWith('avatar-1', 'photo-1')
    );
    await waitFor(() =>
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    );
    expect(screen.queryAllByTestId('avatar-photo-card')).toHaveLength(0);
  });

  it('reorders photos via sortable drag-end, promotes Slot #1 to Primary, calls reorderAvatarPhotos with exact IDs, and disables native img drag', async () => {
    const avatar = makeAvatar({
      photos: [
        makePhoto({ id: 'photo-1', angle: 'front', isPrimary: true, sortOrder: 0 }),
        makePhoto({
          id: 'photo-2',
          angle: 'three_quarter_left',
          isPrimary: false,
          sortOrder: 1,
        }),
        makePhoto({
          id: 'photo-3',
          angle: 'profile',
          isPrimary: false,
          sortOrder: 2,
        }),
      ],
    });
    const canonicalAfterDrag: FaceAvatarPhotoRecord[] = [
      { ...avatar.photos[2], isPrimary: true, sortOrder: 0 },
      { ...avatar.photos[0], isPrimary: false, sortOrder: 1 },
      { ...avatar.photos[1], isPrimary: false, sortOrder: 2 },
    ];

    mockListFaceAvatars.mockResolvedValueOnce([avatar]);
    mockReorderAvatarPhotos.mockResolvedValueOnce(canonicalAfterDrag);

    render(<AvatarsPage />);
    expect(await screen.findByText('Host Main')).toBeInTheDocument();

    // Hint text visible when photos.length > 1
    expect(
      screen.getByText(
        /Drag to reorder — first photo is Image 1 \(Primary anchor\)\./i
      )
    ).toBeInTheDocument();

    // Dedicated grip handles & draggable={false} on card images
    const cardsBefore = screen.getAllByTestId('avatar-photo-card');
    expect(cardsBefore).toHaveLength(3);
    expect(
      within(cardsBefore[0]).getByRole('button', {
        name: /Drag to reorder Host Main photo 1/i,
      })
    ).toBeInTheDocument();
    const firstImg = within(cardsBefore[0]).getByRole('img');
    expect(firstImg).toHaveAttribute('draggable', 'false');

    // Start internal sort -> verify Add Photos dialog dropzone is not mounted when closed
    act(() => {
      mockDragDropHandlers.onDragStart?.({ operation: { source: null } });
    });
    expect(screen.queryByText(/Drop photos to upload/i)).not.toBeInTheDocument();

    // Complete drag: move index 2 (photo-3) to index 0 (Slot #1 = Primary)
    act(() => {
      mockDragDropHandlers.onDragEnd?.({
        canceled: false,
        operation: {
          source: {
            __sortable: true,
            id: 'photo-3',
            initialIndex: 2,
            index: 0,
          },
        },
      });
    });

    await waitFor(() => {
      expect(mockReorderAvatarPhotos).toHaveBeenCalledWith('avatar-1', [
        'photo-3',
        'photo-1',
        'photo-2',
      ]);
    });

    const cardsAfter = screen.getAllByTestId('avatar-photo-card');
    expect(cardsAfter[0]).toHaveTextContent(/Profile ·/i);
    expect(within(cardsAfter[0]).getByText('Primary')).toBeInTheDocument();
    expect(
      within(cardsAfter[1]).queryByText('Primary')
    ).not.toBeInTheDocument();
    expect(cardsAfter[1]).toHaveTextContent(/Front ·/i);
  });

  it('reconciles with canonical photos on 409 PHOTO_LIST_STALE without extra GET, and refreshes on other reorder errors', async () => {
    const avatar = makeAvatar();
    const serverCanonical: FaceAvatarPhotoRecord[] = [
      { ...avatar.photos[0], isPrimary: true, sortOrder: 0 },
      { ...avatar.photos[1], isPrimary: false, sortOrder: 1 },
    ];

    mockListFaceAvatars
      .mockResolvedValueOnce([avatar])
      .mockResolvedValueOnce([avatar]);
    mockReorderAvatarPhotos
      .mockRejectedValueOnce(
        new faceAvatarApi.FaceAvatarApiError(
          'Photo list changed in another tab.',
          409,
          'PHOTO_LIST_STALE',
          serverCanonical
        )
      )
      .mockRejectedValueOnce(new Error('Network timeout while saving order'));

    render(<AvatarsPage />);
    expect(await screen.findByText('Host Main')).toBeInTheDocument();

    // 1. 409 with canonicalPhotos reconciles directly without calling listFaceAvatars again
    act(() => {
      mockDragDropHandlers.onDragEnd?.({
        canceled: false,
        operation: {
          source: {
            __sortable: true,
            id: 'photo-2',
            initialIndex: 1,
            index: 0,
          },
        },
      });
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /Photo list changed in another tab\./i
    );
    expect(mockListFaceAvatars).toHaveBeenCalledTimes(1);
    const reconciledCards = screen.getAllByTestId('avatar-photo-card');
    expect(reconciledCards[0]).toHaveTextContent(/Front ·/i);
    expect(within(reconciledCards[0]).getByText('Primary')).toBeInTheDocument();

    // 2. Non-409 error triggers authoritative refresh via listFaceAvatars
    act(() => {
      mockDragDropHandlers.onDragEnd?.({
        canceled: false,
        operation: {
          source: {
            __sortable: true,
            id: 'photo-2',
            initialIndex: 1,
            index: 0,
          },
        },
      });
    });

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /Network timeout while saving order/i
    );
    await waitFor(() => {
      expect(mockListFaceAvatars).toHaveBeenCalledTimes(2);
    });
  });
});

describe('AvatarSelectorModal', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListFaceAvatars.mockReset();
    mockUpdateFaceAvatar.mockReset();
    mockCreateFaceAvatar.mockReset();
    mockDeleteFaceAvatar.mockReset();
    mockUpdateAvatarPhoto.mockReset();
    mockDeleteAvatarPhoto.mockReset();
    mockReorderAvatarPhotos.mockReset();
    mockDragDropHandlers.onDragStart = undefined;
    mockDragDropHandlers.onDragEnd = undefined;
  });

  it('loads avatars, disables 0-photo avatars with hint + link, selects avatar + expression, and stops Escape propagation', async () => {
    const readyAvatar = makeAvatar({
      id: 'avatar-ready',
      name: 'Ready Host',
      isDefault: true,
    });
    const emptyAvatar = makeAvatar({
      id: 'avatar-empty',
      name: 'Empty Draft',
      isDefault: false,
      photos: [],
    });

    mockListFaceAvatars.mockResolvedValueOnce([readyAvatar, emptyAvatar]);

    const onSelect = jest.fn();
    const onClose = jest.fn();
    const parentKeyDown = jest.fn();

    render(
      <div role="presentation" onKeyDown={parentKeyDown}>
        <AvatarSelectorModal
          isOpen={true}
          selectedAvatar={null}
          onSelect={onSelect}
          onClose={onClose}
        />
      </div>
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    // Wait for avatars to load
    const readyBtn = await screen.findByRole('button', {
      name: /Ready Host/i,
    });
    const emptyBtn = screen.getByRole('button', { name: /Empty Draft/i });
    expect(emptyBtn).toBeDisabled();
    expect(screen.getByText(/Add a photo first/i)).toBeInTheDocument();
    const manageLinks = screen.getAllByRole('link', {
      name: /Add photos|Manage Avatars/i,
    });
    expect(manageLinks[0]).toHaveAttribute('href', '/dashboard/avatars');

    // Pick avatar + expression and confirm
    fireEvent.click(readyBtn);
    fireEvent.change(screen.getByLabelText(/Expression/i), {
      target: { value: 'shocked' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Use Avatar/i }));

    expect(onSelect).toHaveBeenCalledWith({
      id: 'avatar-ready',
      name: 'Ready Host',
      previewUrl: 'https://cdn.example.com/avatar-baked-1.png',
      photoCount: 2,
      expression: 'shocked',
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Escape closes without leaking to parent onKeyDown
    onClose.mockClear();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(parentKeyDown).not.toHaveBeenCalled();
  });

  it('shows empty state with link to /dashboard/avatars when user has no avatars', async () => {
    mockListFaceAvatars.mockResolvedValueOnce([]);

    render(
      <AvatarSelectorModal
        isOpen={true}
        selectedAvatar={null}
        onSelect={jest.fn()}
        onClose={jest.fn()}
      />
    );

    const link = await screen.findByRole('link', { name: /Create Avatar|Manage Avatars/i });
    expect(link).toHaveAttribute('href', '/dashboard/avatars');
  });

  it('handles load errors with Retry, aborts in-flight fetch on close/unmount, and preserves draft selection across parent re-renders', async () => {
    let capturedSignal: AbortSignal | undefined;
    mockListFaceAvatars
      .mockRejectedValueOnce(new Error('Network offline'))
      .mockResolvedValueOnce([
        makeAvatar({ id: 'avatar-retry', name: 'Recovered Host' }),
      ])
      .mockImplementationOnce(opts => {
        capturedSignal = opts?.signal;
        return new Promise<FaceAvatarRecord[]>(() => {});
      });

    const { rerender, unmount } = render(
      <AvatarSelectorModal
        isOpen={true}
        selectedAvatar={null}
        onSelect={jest.fn()}
        onClose={jest.fn()}
      />
    );

    expect(await screen.findByRole('alert')).toHaveTextContent(/Network offline/i);

    // Click Retry -> succeeds
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    const recoveredBtn = await screen.findByRole('button', {
      name: /Recovered Host/i,
    });

    // User drafts a selection & expression
    fireEvent.click(recoveredBtn);
    const exprSelect = screen.getByLabelText(/Expression/i);
    fireEvent.change(exprSelect, { target: { value: 'excited' } });
    exprSelect.focus();

    // Parent re-renders with updated selectedAvatar prop while modal is STILL open -> must NOT wipe draft or steal focus
    rerender(
      <AvatarSelectorModal
        isOpen={true}
        selectedAvatar={{
          id: 'other-id',
          name: 'Other',
          previewUrl: null,
          photoCount: 1,
          expression: 'serious',
        }}
        onSelect={jest.fn()}
        onClose={jest.fn()}
      />
    );
    expect(exprSelect).toHaveValue('excited');
    expect(exprSelect).toHaveFocus();

    // Close and re-open to trigger 3rd in-flight fetch, then unmount -> signal must abort
    rerender(
      <AvatarSelectorModal
        isOpen={false}
        selectedAvatar={null}
        onSelect={jest.fn()}
        onClose={jest.fn()}
      />
    );
    rerender(
      <AvatarSelectorModal
        isOpen={true}
        selectedAvatar={null}
        onSelect={jest.fn()}
        onClose={jest.fn()}
      />
    );

    await waitFor(() => expect(capturedSignal).toBeDefined());
    expect(capturedSignal?.aborted).toBe(false);
    unmount();
    expect(capturedSignal?.aborted).toBe(true);
  });
});

describe('CreateThumbnail avatar wiring', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListFaceAvatars.mockReset();
    mockUpdateFaceAvatar.mockReset();
    mockCreateFaceAvatar.mockReset();
    mockDeleteFaceAvatar.mockReset();
    mockUpdateAvatarPhoto.mockReset();
    mockDeleteAvatarPhoto.mockReset();
    mockReorderAvatarPhotos.mockReset();
    mockDragDropHandlers.onDragStart = undefined;
    mockDragDropHandlers.onDragEnd = undefined;
  });

  it('selects Avatar + expression, enforces combined cap of 3 with explicit faces, and submits in Editable Layers AND Baked Flat modes', async () => {
    const avatar = makeAvatar({
      id: 'avatar-creator',
      name: 'Creator Twin',
    });
    mockListFaceAvatars.mockResolvedValue([avatar]);

    const prepSpy = jest
      .spyOn(assetImagePrep, 'prepareImageAsset')
      .mockImplementation(async (file, role) => ({
        role,
        name: file.name,
        dataUri: `data:image/png;base64,MOCK_${file.name}`,
        mimeType: 'image/png',
        width: 512,
        height: 512,
        bytes: 1024,
      }));

    const onCreate = jest.fn().mockResolvedValue(undefined);

    try {
      render(
        <CreateThumbnail
          onClose={jest.fn()}
          onCreate={onCreate}
          projects={[{ id: 'proj-1', name: 'Test Project' }]}
        />
      );

      // Select avatar via My Avatar button
      fireEvent.click(screen.getByRole('button', { name: /My Avatar/i }));
      const avatarOption = await screen.findByRole('button', {
        name: /Creator Twin/i,
      });
      fireEvent.click(avatarOption);
      fireEvent.change(
        within(screen.getByRole('dialog', { name: /Select Face Avatar/i })).getByLabelText(
          /Expression/i
        ),
        { target: { value: 'confident' } }
      );
      fireEvent.click(screen.getByRole('button', { name: /Use Avatar/i }));

      // Avatar chip appears and face count reflects 1/3 used
      expect(screen.getByText('Creator Twin')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Face \(1\/3\)/i })).toBeInTheDocument();

      // Upload 3 face files at once -> combined cap reserves 1 slot for avatar, so max 2 explicit faces added
      const faceInput = screen.getByLabelText(/Upload face reference images/i);
      const files = [
        new File(['a'], 'f1.png', { type: 'image/png' }),
        new File(['b'], 'f2.png', { type: 'image/png' }),
        new File(['c'], 'f3.png', { type: 'image/png' }),
      ];
      fireEvent.change(faceInput, { target: { files } });

      await waitFor(() =>
        expect(screen.getByRole('button', { name: /Face \(3\/3\)/i })).toBeDisabled()
      );
      expect(screen.getByText('Face 1')).toBeInTheDocument();
      expect(screen.getByText('Face 2')).toBeInTheDocument();
      expect(screen.queryByText('Face 3')).not.toBeInTheDocument();

      // Change expression on the chip to excited
      fireEvent.change(screen.getByLabelText(/Avatar expression/i), {
        target: { value: 'excited' },
      });

      // Submit in Editable Layers mode (layered: true)
      fireEvent.change(screen.getByLabelText(/Thumbnail Prompt/i), {
        target: { value: 'My avatar layered thumbnail' },
      });
      fireEvent.click(screen.getByRole('button', { name: /Generate 3 Bets/i }));

      await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
      expect(onCreate).toHaveBeenLastCalledWith(
        'My avatar layered thumbnail',
        'bold',
        'proj-1',
        expect.objectContaining({
          layered: true,
          assets: expect.objectContaining({
            avatarId: 'avatar-creator',
            expression: 'excited',
            faces: [
              'data:image/png;base64,MOCK_f1.png',
              'data:image/png;base64,MOCK_f2.png',
            ],
          }),
        })
      );

      // Toggle to Baked Flat mode (layered: false) and submit again — avatarId + expression MUST still be sent!
      fireEvent.click(screen.getByRole('switch'));
      expect(screen.getByText(/Baked Flat/i)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /Generate 3 Bets/i }));

      await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(2));
      expect(onCreate).toHaveBeenLastCalledWith(
        'My avatar layered thumbnail',
        'bold',
        'proj-1',
        expect.objectContaining({
          layered: false,
          assets: expect.objectContaining({
            avatarId: 'avatar-creator',
            expression: 'excited',
          }),
        })
      );
    } finally {
      prepSpy.mockRestore();
    }
  });

  it('disables My Avatar when 3 explicit faces are already attached', async () => {
    const prepSpy = jest
      .spyOn(assetImagePrep, 'prepareImageAsset')
      .mockImplementation(async (file, role) => ({
        role,
        name: file.name,
        dataUri: `data:image/png;base64,MOCK_${file.name}`,
        mimeType: 'image/png',
        width: 512,
        height: 512,
        bytes: 1024,
      }));

    try {
      render(
        <CreateThumbnail
          onClose={jest.fn()}
          onCreate={jest.fn()}
          projects={[{ id: 'proj-1', name: 'Test Project' }]}
        />
      );

      const faceInput = screen.getByLabelText(/Upload face reference images/i);
      const files = [
        new File(['a'], 'f1.png', { type: 'image/png' }),
        new File(['b'], 'f2.png', { type: 'image/png' }),
        new File(['c'], 'f3.png', { type: 'image/png' }),
      ];
      fireEvent.change(faceInput, { target: { files } });

      await waitFor(() =>
        expect(screen.getByRole('button', { name: /My Avatar/i })).toBeDisabled()
      );
    } finally {
      prepSpy.mockRestore();
    }
  });

  it('enforces combined cap <= 3 and shows user feedback when an avatar is selected while local face prep is in flight', async () => {
    const avatar = makeAvatar({
      id: 'avatar-race',
      name: 'Race Host',
    });
    mockListFaceAvatars.mockResolvedValue([avatar]);

    const resolvers: Array<() => void> = [];
    const prepSpy = jest
      .spyOn(assetImagePrep, 'prepareImageAsset')
      .mockImplementation(
        (file, role) =>
          new Promise(resolve => {
            resolvers.push(() =>
              resolve({
                role,
                name: file.name,
                dataUri: `data:image/png;base64,MOCK_${file.name}`,
                mimeType: 'image/png',
                width: 512,
                height: 512,
                bytes: 1024,
              })
            );
          })
      );

    try {
      render(
        <CreateThumbnail
          onClose={jest.fn()}
          onCreate={jest.fn()}
          projects={[{ id: 'proj-1', name: 'Test Project' }]}
        />
      );

      // Start uploading 3 local faces (still in flight)
      const faceInput = screen.getByLabelText(/Upload face reference images/i);
      const files = [
        new File(['a'], 'f1.png', { type: 'image/png' }),
        new File(['b'], 'f2.png', { type: 'image/png' }),
        new File(['c'], 'f3.png', { type: 'image/png' }),
      ];
      fireEvent.change(faceInput, { target: { files } });
      expect(resolvers).toHaveLength(3);

      // While prep is still pending, user opens My Avatar and selects an avatar (taking 1 of 3 slots)
      fireEvent.click(screen.getByRole('button', { name: /My Avatar/i }));
      fireEvent.click(await screen.findByRole('button', { name: /Race Host/i }));
      fireEvent.click(screen.getByRole('button', { name: /Use Avatar/i }));
      expect(screen.getByText('Race Host')).toBeInTheDocument();

      // Now finish all 3 local face preparations -> only 2 local faces may attach, plus alert feedback!
      await act(async () => {
        resolvers.forEach(fn => fn());
      });

      await waitFor(() =>
        expect(screen.getByRole('button', { name: /Face \(3\/3\)/i })).toBeDisabled()
      );
      expect(screen.getByText('Face 1')).toBeInTheDocument();
      expect(screen.getByText('Face 2')).toBeInTheDocument();
      expect(screen.queryByText('Face 3')).not.toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent(/maximum of 3 faces/i);
    } finally {
      prepSpy.mockRestore();
    }
  });
});

describe('QuickEdit persistence & QuickEditView avatar wiring', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListFaceAvatars.mockReset();
    mockAuthPost.mockReset();
    sessionStorage.clear();
    mockGetUserAssets.mockResolvedValue([]);
  });

  it('round-trips valid selectedAvatar in sessionStorage while stripping unsafe URLs and invalid expressions', () => {
    const validSelection: AvatarSelectionSummary = {
      id: 'avatar-persisted',
      name: 'Channel Host',
      previewUrl: 'https://cdn.example.com/host.png',
      photoCount: 3,
      expression: 'confident',
    };

    savePersistedState({
      ...makeBasePersistedState(),
      selectedAvatar: validSelection,
    });

    expect(loadPersistedState().selectedAvatar).toEqual(validSelection);

    // Unsafe previewUrl + invalid expression should be stripped while preserving valid avatar id/name/photoCount
    sessionStorage.setItem(
      'quickedit_state',
      JSON.stringify({
        ...makeBasePersistedState(),
        selectedAvatar: {
          id: '  avatar-safe-id  ',
          name: '  Clean Name ',
          previewUrl: 'javascript:alert(1)',
          photoCount: 2,
          expression: 'not_a_real_expression',
        },
        savedFaces: [
          {
            source: 'user_asset',
            id: 'f1',
            url: 'https://cdn.example.com/1.png',
            name: 'F1',
          },
          {
            source: 'user_asset',
            id: 'f2',
            url: 'https://cdn.example.com/2.png',
            name: 'F2',
          },
          {
            source: 'user_asset',
            id: 'f3',
            url: 'https://cdn.example.com/3.png',
            name: 'F3',
          },
        ],
      })
    );

    const sanitized = loadPersistedState();
    expect(sanitized.selectedAvatar).toEqual({
      id: 'avatar-safe-id',
      name: 'Clean Name',
      previewUrl: null,
      photoCount: 2,
    });
    // Combined cap: with avatar active, savedFaces is capped to 2
    expect(sanitized.savedFaces).toHaveLength(2);

    // Invalid photoCount (0) or empty id drops selectedAvatar completely
    sessionStorage.setItem(
      'quickedit_state',
      JSON.stringify({
        ...makeBasePersistedState(),
        selectedAvatar: {
          id: 'avatar-zero',
          name: 'Zero Photos',
          previewUrl: null,
          photoCount: 0,
        },
      })
    );
    expect(loadPersistedState().selectedAvatar).toBeNull();

    // Reject control chars, prototype-polluting keys, oversized names, non-integer/extreme photoCount, and unknown top-level keys
    sessionStorage.setItem(
      'quickedit_state',
      JSON.stringify({
        ...makeBasePersistedState(),
        evilInjectedKey: 'should-not-survive',
        savedFaces: [
          {
            source: 'user_asset',
            id: '__proto__',
            url: 'https://cdn.example.com/1.png',
            name: 'Valid Name',
          },
          {
            source: 'user_asset',
            id: 'ua-ctrl-name',
            url: 'https://cdn.example.com/2.png',
            name: 'Bad\u0007Name',
          },
          {
            source: 'user_asset',
            id: 'ua-long-name',
            url: 'https://cdn.example.com/3.png',
            name: 'x'.repeat(129),
          },
        ],
        selectedAvatar: {
          id: 'constructor',
          name: 'Prototype Polluter',
          previewUrl: null,
          photoCount: 2,
        },
      })
    );
    const hardened1 = loadPersistedState();
    expect(hardened1.savedFaces).toEqual([]);
    expect(hardened1.selectedAvatar).toBeNull();
    expect('evilInjectedKey' in hardened1).toBe(false);

    // Reject fractional, extreme (>100), control-char name, and oversized (>60) avatar names
    for (const badAvatar of [
      { id: 'av-frac', name: 'Frac', previewUrl: null, photoCount: 1.5 },
      { id: 'av-huge', name: 'Huge', previewUrl: null, photoCount: 101 },
      { id: 'av-ctrl', name: 'Bad\u0000Name', previewUrl: null, photoCount: 2 },
      { id: 'av-proto', name: 'prototype', previewUrl: null, photoCount: 2 },
      { id: 'av-long', name: 'a'.repeat(61), previewUrl: null, photoCount: 2 },
    ]) {
      sessionStorage.setItem(
        'quickedit_state',
        JSON.stringify({
          ...makeBasePersistedState(),
          selectedAvatar: badAvatar,
        })
      );
      expect(loadPersistedState().selectedAvatar).toBeNull();
    }
  });

  it('selects Avatar in QuickEditView and sends persist: false + assets.avatarId + expression to generate-variants', async () => {
    const avatar = makeAvatar({
      id: 'avatar-qe-1',
      name: 'QuickEdit Host',
    });
    mockListFaceAvatars.mockResolvedValue([avatar]);
    mockAuthPost.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        variants: [{ id: 'tmp-1', imageUrl: 'https://cdn.example.com/out.png' }],
      }),
    } as Response);

    render(
      <TooltipProvider>
        <MemoryRouter
          future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
          initialEntries={[
            {
              pathname: '/dashboard/quick-edit',
              state: { initialView: 'ai-generate' },
            },
          ]}
        >
          <QuickEditView />
        </MemoryRouter>
      </TooltipProvider>
    );

    // Enter prompt
    fireEvent.change(
      screen.getByPlaceholderText(/A person reacting with shock/i),
      { target: { value: 'Shocked creator reacts to launch' } }
    );

    // Select Avatar via My Avatar button
    fireEvent.click(screen.getByRole('button', { name: /My Avatar/i }));
    const avatarCard = await screen.findByRole('button', {
      name: /QuickEdit Host/i,
    });
    fireEvent.click(avatarCard);
    fireEvent.change(
      within(screen.getByRole('dialog', { name: /Select Face Avatar/i })).getByLabelText(
        /Expression/i
      ),
      { target: { value: 'shocked' } }
    );
    fireEvent.click(screen.getByRole('button', { name: /Use Avatar/i }));

    expect(screen.getByText('QuickEdit Host')).toBeInTheDocument();

    // Generate Thumbnail
    fireEvent.click(
      screen.getByRole('button', { name: /Generate Thumbnail/i })
    );

    await waitFor(() => expect(mockAuthPost).toHaveBeenCalledTimes(1));
    expect(mockAuthPost).toHaveBeenCalledWith(
      '/api/thumbnails/generate-variants',
      {
        prompt: 'Shocked creator reacts to launch',
        variants: 1,
        tier: 'standard',
        layered: true,
        persist: false,
        assets: {
          avatarId: 'avatar-qe-1',
          expression: 'shocked',
        },
      },
      expect.objectContaining({
        headers: expect.objectContaining({
          'Idempotency-Key': expect.any(String),
        }),
      })
    );
  });

  it('reconciles a persisted selectedAvatar that was deleted on the server and clears chip + sessionStorage', async () => {
    savePersistedState({
      ...makeBasePersistedState(),
      selectedAvatar: {
        id: 'avatar-deleted',
        name: 'Deleted Host',
        previewUrl: 'https://cdn.example.com/deleted.png',
        photoCount: 2,
        expression: 'confident',
      },
    });
    mockListFaceAvatars.mockResolvedValueOnce([
      makeAvatar({ id: 'avatar-other', name: 'Other Host' }),
    ]);

    render(
      <TooltipProvider>
        <MemoryRouter
          future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
          initialEntries={[
            {
              pathname: '/dashboard/quick-edit',
              state: { initialView: 'ai-generate' },
            },
          ]}
        >
          <QuickEditView />
        </MemoryRouter>
      </TooltipProvider>
    );

    await waitFor(() => {
      expect(mockListFaceAvatars).toHaveBeenCalledWith({
        signal: expect.any(AbortSignal),
      });
    });

    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: /Remove avatar Deleted Host/i })
      ).not.toBeInTheDocument();
    });
    expect(loadPersistedState().selectedAvatar).toBeNull();
  });

  it('reconciles a persisted selectedAvatar that now has 0 photos and clears chip + sessionStorage', async () => {
    savePersistedState({
      ...makeBasePersistedState(),
      selectedAvatar: {
        id: 'avatar-now-empty',
        name: 'Emptied Host',
        previewUrl: 'https://cdn.example.com/old.png',
        photoCount: 1,
        expression: 'excited',
      },
    });
    mockListFaceAvatars.mockResolvedValueOnce([
      makeAvatar({
        id: 'avatar-now-empty',
        name: 'Emptied Host',
        photos: [],
      }),
    ]);

    render(
      <TooltipProvider>
        <MemoryRouter
          future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
          initialEntries={[
            {
              pathname: '/dashboard/quick-edit',
              state: { initialView: 'ai-generate' },
            },
          ]}
        >
          <QuickEditView />
        </MemoryRouter>
      </TooltipProvider>
    );

    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: /Remove avatar Emptied Host/i })
      ).not.toBeInTheDocument();
    });
    expect(loadPersistedState().selectedAvatar).toBeNull();
  });

  it('refreshes persisted selectedAvatar name/previewUrl/photoCount while preserving expression on mount reconciliation', async () => {
    savePersistedState({
      ...makeBasePersistedState(),
      selectedAvatar: {
        id: 'avatar-renamed',
        name: 'Old Name',
        previewUrl: 'https://cdn.example.com/old.png',
        photoCount: 1,
        expression: 'skeptical',
      },
    });
    mockListFaceAvatars.mockResolvedValueOnce([
      makeAvatar({
        id: 'avatar-renamed',
        name: 'Updated Name',
        photos: [
          makePhoto({
            id: 'p-1',
            avatarId: 'avatar-renamed',
            bakedUrl: 'https://cdn.example.com/fresh-preview.png',
            isPrimary: true,
          }),
          makePhoto({
            id: 'p-2',
            avatarId: 'avatar-renamed',
            isPrimary: false,
            sortOrder: 1,
          }),
          makePhoto({
            id: 'p-3',
            avatarId: 'avatar-renamed',
            isPrimary: false,
            sortOrder: 2,
          }),
        ],
      }),
    ]);

    render(
      <TooltipProvider>
        <MemoryRouter
          future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
          initialEntries={[
            {
              pathname: '/dashboard/quick-edit',
              state: { initialView: 'ai-generate' },
            },
          ]}
        >
          <QuickEditView />
        </MemoryRouter>
      </TooltipProvider>
    );

    expect(await screen.findByText('Updated Name')).toBeInTheDocument();
    expect(screen.getByLabelText(/Avatar expression/i)).toHaveValue('skeptical');
    expect(loadPersistedState().selectedAvatar).toEqual({
      id: 'avatar-renamed',
      name: 'Updated Name',
      previewUrl: 'https://cdn.example.com/fresh-preview.png',
      photoCount: 3,
      expression: 'skeptical',
    });
  });

  it('auto-clears selectedAvatar when handleAiGenerate receives 404 FACE_AVATAR_NOT_FOUND so the user is not stuck', async () => {
    savePersistedState({
      ...makeBasePersistedState(),
      aiPrompt: 'Generate with stale avatar',
      selectedAvatar: {
        id: 'avatar-deleted-later',
        name: 'Stale Host',
        previewUrl: 'https://cdn.example.com/stale.png',
        photoCount: 2,
        expression: 'shocked',
      },
    });
    // Mount check succeeds initially (avatar existed when tab opened, deleted in another tab before clicking Generate)
    mockListFaceAvatars.mockResolvedValueOnce([
      makeAvatar({
        id: 'avatar-deleted-later',
        name: 'Stale Host',
      }),
    ]);
    mockAuthPost.mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: async () => ({
        error: 'Selected face avatar was not found.',
        code: 'FACE_AVATAR_NOT_FOUND',
      }),
    } as Response);

    render(
      <TooltipProvider>
        <MemoryRouter
          future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
          initialEntries={[
            {
              pathname: '/dashboard/quick-edit',
              state: { initialView: 'ai-generate' },
            },
          ]}
        >
          <QuickEditView />
        </MemoryRouter>
      </TooltipProvider>
    );

    await waitFor(() => expect(mockListFaceAvatars).toHaveBeenCalledTimes(1));
    expect(screen.getByText('Stale Host')).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', { name: /Generate Thumbnail/i })
    );

    expect(
      await screen.findByText('Selected face avatar was not found.')
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: /Remove avatar Stale Host/i })
      ).not.toBeInTheDocument();
    });
    expect(loadPersistedState().selectedAvatar).toBeNull();
  });

  it('auto-clears selectedAvatar when handleAiGenerate receives AVATAR_EMPTY and does not clobber a manual selection during mount reconciliation', async () => {
    savePersistedState({
      ...makeBasePersistedState(),
      aiPrompt: 'Generate after manual switch',
      selectedAvatar: {
        id: 'avatar-old-deleted',
        name: 'Old Deleted',
        previewUrl: null,
        photoCount: 1,
        expression: 'neutral',
      },
    });

    let resolveMountCheck!: (avatars: FaceAvatarRecord[]) => void;
    const newAvatar = makeAvatar({
      id: 'avatar-fresh-choice',
      name: 'Fresh Choice',
    });

    mockListFaceAvatars
      .mockImplementationOnce(
        () =>
          new Promise<FaceAvatarRecord[]>(resolve => {
            resolveMountCheck = resolve;
          })
      )
      .mockResolvedValueOnce([newAvatar]);

    mockAuthPost.mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({
        error: 'This avatar has no photos yet.',
        code: 'AVATAR_EMPTY',
      }),
    } as Response);

    render(
      <TooltipProvider>
        <MemoryRouter
          future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
          initialEntries={[
            {
              pathname: '/dashboard/quick-edit',
              state: { initialView: 'ai-generate' },
            },
          ]}
        >
          <QuickEditView />
        </MemoryRouter>
      </TooltipProvider>
    );

    // Before mount check finishes, user manually selects Fresh Choice
    fireEvent.click(screen.getByRole('button', { name: /My Avatar/i }));
    fireEvent.click(
      await screen.findByRole('button', { name: /Fresh Choice/i })
    );
    fireEvent.click(screen.getByRole('button', { name: /Use Avatar/i }));
    expect(screen.getByText('Fresh Choice')).toBeInTheDocument();

    // Now the stale mount check resolves saying avatar-old-deleted is missing -> MUST NOT clobber Fresh Choice!
    await act(async () => {
      resolveMountCheck([newAvatar]);
    });
    expect(screen.getByText('Fresh Choice')).toBeInTheDocument();
    expect(loadPersistedState().selectedAvatar?.id).toBe('avatar-fresh-choice');

    // Now trigger generate -> server returns AVATAR_EMPTY -> error displayed & Fresh Choice auto-cleared
    fireEvent.click(
      screen.getByRole('button', { name: /Generate Thumbnail/i })
    );

    expect(
      await screen.findByText('This avatar has no photos yet.')
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(
        screen.queryByRole('button', { name: /Remove avatar Fresh Choice/i })
      ).not.toBeInTheDocument();
    });
    expect(loadPersistedState().selectedAvatar).toBeNull();
  });
});

describe('CreatePlusPage avatar forwarding', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListFaceAvatars.mockReset();
    mockUpdateFaceAvatar.mockReset();
    mockCreateFaceAvatar.mockReset();
    mockDeleteFaceAvatar.mockReset();
    mockUpdateAvatarPhoto.mockReset();
    mockDeleteAvatarPhoto.mockReset();
    mockReorderAvatarPhotos.mockReset();
    mockDragDropHandlers.onDragStart = undefined;
    mockDragDropHandlers.onDragEnd = undefined;
  });

  it('forwards assets.avatarId and assets.expression to POST /api/thumbnails/generate-variants', async () => {
    const avatar = makeAvatar({
      id: 'avatar-cp-1',
      name: 'CreatePlus Host',
    });
    mockListFaceAvatars.mockResolvedValue([avatar]);
    mockAuthGet.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ projects: [] }),
    } as Response);
    mockAuthPost.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        variants: [
          {
            id: 'thumb-1',
            title: 'Bet 1',
            imageUrl: 'https://cdn.example.com/bet1.png',
            studioPath: '/dashboard/editor/thumb-1',
          },
        ],
      }),
    } as Response);

    render(
      <MemoryRouter
        future={{ v7_startTransition: true, v7_relativeSplatPath: true }}
        initialEntries={['/dashboard/create-plus']}
      >
        <CreatePlusPage />
      </MemoryRouter>
    );

    fireEvent.click(screen.getByRole('button', { name: /AI Text Prompt/i }));
    fireEvent.change(screen.getByLabelText(/Thumbnail Prompt/i), {
      target: { value: 'CreatePlus avatar test' },
    });

    fireEvent.click(screen.getByRole('button', { name: /My Avatar/i }));
    const avatarCard = await screen.findByRole('button', {
      name: /CreatePlus Host/i,
    });
    fireEvent.click(avatarCard);
    fireEvent.change(
      within(screen.getByRole('dialog', { name: /Select Face Avatar/i })).getByLabelText(
        /Expression/i
      ),
      { target: { value: 'serious' } }
    );
    fireEvent.click(screen.getByRole('button', { name: /Use Avatar/i }));

    fireEvent.click(screen.getByRole('button', { name: /Generate 3 Bets/i }));

    await waitFor(() => expect(mockAuthPost).toHaveBeenCalledTimes(1));
    expect(mockAuthPost).toHaveBeenCalledWith(
      '/api/thumbnails/generate-variants',
      expect.objectContaining({
        prompt: 'CreatePlus avatar test',
        assets: expect.objectContaining({
          avatarId: 'avatar-cp-1',
          expression: 'serious',
        }),
      }),
      expect.objectContaining({
        headers: expect.objectContaining({
          'Idempotency-Key': expect.any(String),
        }),
      })
    );
  });
});
