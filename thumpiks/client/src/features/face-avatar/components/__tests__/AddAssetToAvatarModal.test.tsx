import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { AddAssetToAvatarModal } from '../AddAssetToAvatarModal';
import type { FaceAvatarPhotoRecord, FaceAvatarRecord } from '../../types';

const mockListFaceAvatars = jest.fn();
const mockCreateFaceAvatar = jest.fn();
const mockAttachAvatarPhoto = jest.fn();

jest.mock('../../services/faceAvatarApi', () => ({
  listFaceAvatars: (...args: unknown[]) => mockListFaceAvatars(...args),
  createFaceAvatar: (...args: unknown[]) => mockCreateFaceAvatar(...args),
  attachAvatarPhoto: (...args: unknown[]) => mockAttachAvatarPhoto(...args),
}));

const SAMPLE_ASSET = {
  id: 'asset-42',
  url: 'https://cdn.example.com/uploads/alex-front.jpg',
  name: 'alex-front.jpg',
};

const SAMPLE_PHOTO: FaceAvatarPhotoRecord = {
  id: 'photo-1',
  avatarId: 'avatar-1',
  sourceType: 'user_asset',
  sourceAssetRefId: 'asset-42',
  rawUrl: 'https://cdn.example.com/uploads/alex-front.jpg',
  bakedUrl: null,
  angle: 'front',
  expression: 'neutral',
  qualityScore: 0.92,
  isPrimary: true,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const AVATAR_ONE: FaceAvatarRecord = {
  id: 'avatar-1',
  userId: 'user-1',
  name: 'Alex Host',
  isDefault: true,
  framingPreset: '85mm_portrait',
  preserveTraitsJson: {},
  bakedRecipeJson: {},
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  photos: [SAMPLE_PHOTO],
};

const AVATAR_TWO: FaceAvatarRecord = {
  ...AVATAR_ONE,
  id: 'avatar-2',
  name: 'Sam Guest',
  isDefault: false,
  photos: [],
};

describe('AddAssetToAvatarModal', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('does not fetch avatars when closed', () => {
    render(
      <AddAssetToAvatarModal
        open={false}
        asset={SAMPLE_ASSET}
        onOpenChange={jest.fn()}
      />
    );

    expect(mockListFaceAvatars).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('fetches avatars with AbortController on open, previews the upload, and aborts on unmount', async () => {
    let capturedSignal: AbortSignal | undefined;
    mockListFaceAvatars.mockImplementationOnce(
      (opts?: { signal?: AbortSignal }) => {
        capturedSignal = opts?.signal;
        return new Promise<FaceAvatarRecord[]>(() => {});
      }
    );

    const { unmount } = render(
      <AddAssetToAvatarModal
        open
        asset={SAMPLE_ASSET}
        onOpenChange={jest.fn()}
      />
    );

    await waitFor(() => expect(mockListFaceAvatars).toHaveBeenCalledTimes(1));
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);

    const previewImg = screen.getByAltText('alex-front.jpg');
    expect(previewImg).toHaveAttribute('src', SAMPLE_ASSET.url);

    unmount();
    expect(capturedSignal?.aborted).toBe(true);
  });

  it('attaches the upload non-destructively via user_asset sourceType, displays warnings and /dashboard/avatars link, and fires onAttached', async () => {
    mockListFaceAvatars.mockResolvedValueOnce([AVATAR_ONE, AVATAR_TWO]);
    mockAttachAvatarPhoto.mockResolvedValueOnce({
      photo: SAMPLE_PHOTO,
      warnings: ['Slightly soft lighting — brighter front photos work even better.'],
    });
    const onAttached = jest.fn();

    render(
      <AddAssetToAvatarModal
        open
        asset={SAMPLE_ASSET}
        onOpenChange={jest.fn()}
        onAttached={onAttached}
      />
    );

    expect(await screen.findByText('Alex Host')).toBeInTheDocument();
    expect(screen.getByText('Sam Guest')).toBeInTheDocument();

    const addButtons = screen.getAllByRole('button', { name: /^Add$/i });
    expect(addButtons).toHaveLength(2);

    fireEvent.click(addButtons[1]);

    await waitFor(() => {
      expect(mockAttachAvatarPhoto).toHaveBeenCalledWith('avatar-2', {
        sourceType: 'user_asset',
        sourceAssetId: 'asset-42',
      });
    });

    expect(
      await screen.findByText(/Added to.*Sam Guest/i)
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        'Slightly soft lighting — brighter front photos work even better.'
      )
    ).toBeInTheDocument();
    expect(onAttached).toHaveBeenCalledWith('Sam Guest', [
      'Slightly soft lighting — brighter front photos work even better.',
    ]);

    const avatarsLink = screen.getByRole('link', { name: /face avatars/i });
    expect(avatarsLink).toHaveAttribute('href', '/dashboard/avatars');
  });

  it('supports inline "+ Create new Face Avatar" when the user has 0 avatars and immediately attaches the asset', async () => {
    mockListFaceAvatars.mockResolvedValueOnce([]);
    const createdAvatar: FaceAvatarRecord = {
      ...AVATAR_TWO,
      id: 'avatar-new',
      name: 'Jordan Creator',
      photos: [],
    };
    mockCreateFaceAvatar.mockResolvedValueOnce(createdAvatar);
    mockAttachAvatarPhoto.mockResolvedValueOnce({
      photo: { ...SAMPLE_PHOTO, avatarId: 'avatar-new' },
      warnings: [],
    });
    const onAttached = jest.fn();

    render(
      <AddAssetToAvatarModal
        open
        asset={SAMPLE_ASSET}
        onOpenChange={jest.fn()}
        onAttached={onAttached}
      />
    );

    expect(
      await screen.findByText(/Create new Face Avatar/i)
    ).toBeInTheDocument();

    const nameInput = screen.getByLabelText(/new face avatar name/i);
    fireEvent.change(nameInput, { target: { value: '  Jordan Creator  ' } });

    const submitButton = screen.getByRole('button', {
      name: /create & add/i,
    });
    fireEvent.click(submitButton);

    await waitFor(() => {
      expect(mockCreateFaceAvatar).toHaveBeenCalledWith({
        name: 'Jordan Creator',
      });
    });
    await waitFor(() => {
      expect(mockAttachAvatarPhoto).toHaveBeenCalledWith('avatar-new', {
        sourceType: 'user_asset',
        sourceAssetId: 'asset-42',
      });
    });

    expect(
      await screen.findByText(/Added to.*Jordan Creator/i)
    ).toBeInTheDocument();
    expect(onAttached).toHaveBeenCalledWith('Jordan Creator', []);
  });

  it('shows inline error and preserves newly created avatar if attachAvatarPhoto fails after createFaceAvatar succeeds', async () => {
    mockListFaceAvatars.mockResolvedValueOnce([]);
    const createdAvatar: FaceAvatarRecord = {
      ...AVATAR_TWO,
      id: 'avatar-created-1',
      name: 'Morgan',
      photos: [],
    };
    mockCreateFaceAvatar.mockResolvedValueOnce(createdAvatar);
    mockAttachAvatarPhoto.mockRejectedValueOnce(
      new Error('Photo limit reached for this avatar.')
    );

    render(
      <AddAssetToAvatarModal
        open
        asset={SAMPLE_ASSET}
        onOpenChange={jest.fn()}
      />
    );

    const nameInput = await screen.findByLabelText(/new face avatar name/i);
    fireEvent.change(nameInput, { target: { value: 'Morgan' } });
    fireEvent.click(screen.getByRole('button', { name: /create & add/i }));

    expect(
      await screen.findByText('Photo limit reached for this avatar.')
    ).toBeInTheDocument();
    // Newly created avatar stays in the list so user can retry without creating duplicates
    expect(screen.getByText('Morgan')).toBeInTheDocument();
  });

  it('shows retryable error when listFaceAvatars fails', async () => {
    mockListFaceAvatars
      .mockRejectedValueOnce(new Error('Network offline'))
      .mockResolvedValueOnce([AVATAR_ONE]);

    render(
      <AddAssetToAvatarModal
        open
        asset={SAMPLE_ASSET}
        onOpenChange={jest.fn()}
      />
    );

    expect(await screen.findByText('Network offline')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /retry/i }));

    expect(await screen.findByText('Alex Host')).toBeInTheDocument();
    expect(mockListFaceAvatars).toHaveBeenCalledTimes(2);
  });
});
