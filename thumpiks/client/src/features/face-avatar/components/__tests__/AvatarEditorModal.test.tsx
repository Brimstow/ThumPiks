import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FaceAvatarRecord } from '../../types';
import { AvatarEditorModal } from '../AvatarEditorModal';

const mockExportBakeBlob = jest.fn(async () => new Blob(['jpeg'], { type: 'image/jpeg' }));
const mockBakeAvatarPhoto = jest.fn();
const mockUpdateFaceAvatar = jest.fn();

jest.mock('../../engine/beauty-webgl-engine', () => ({
  BeautyWebGLEngine: jest.fn().mockImplementation(() => ({
    isUsingFallback: () => false,
    uploadSourceBitmap: jest.fn(),
    setLandmarks: jest.fn(),
    renderImmediate: jest.fn(),
    scheduleRender: jest.fn(),
    exportBakeBlob: (...args: unknown[]) => mockExportBakeBlob(...args),
    dispose: jest.fn(),
  })),
}));

jest.mock('../../engine/image-loader', () => ({
  loadCorsSafeImage: jest.fn(async () => ({
    workingBitmap: { width: 512, height: 512, close: jest.fn() },
    landmarkBitmap: { width: 512, height: 512, close: jest.fn() },
    workingWidth: 512,
    workingHeight: 512,
    aspect: 1,
    sourceBlob: new Blob(['src'], { type: 'image/jpeg' }),
    dispose: jest.fn(),
  })),
}));

jest.mock('../../workers/face-landmarker-client', () => ({
  extractFaceLandmarks: jest.fn(async () => []),
}));

jest.mock('../../services/faceAvatarApi', () => ({
  bakeAvatarPhoto: (...args: unknown[]) => mockBakeAvatarPhoto(...args),
  updateFaceAvatar: (...args: unknown[]) => mockUpdateFaceAvatar(...args),
}));

const SAMPLE_AVATAR: FaceAvatarRecord = {
  id: 'avatar-1',
  userId: 'user-1',
  name: 'Main Host',
  isDefault: true,
  framingPreset: '85mm_portrait',
  preserveTraitsJson: {},
  bakedRecipeJson: {},
  createdAt: '2027-01-01T00:00:00.000Z',
  updatedAt: '2027-01-01T00:00:00.000Z',
  photos: [
    {
      id: 'photo-1',
      avatarId: 'avatar-1',
      sourceType: 'upload',
      rawUrl: 'https://res.cloudinary.com/demo/image/upload/v1/raw.jpg',
      bakedUrl: null,
      angle: 'front',
      expression: 'neutral',
      isPrimary: true,
      sortOrder: 0,
      createdAt: '2027-01-01T00:00:00.000Z',
    },
  ],
};

describe('AvatarEditorModal', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('bakes photo first, then saves recipe, and shows zero dead Post-Gen tab', async () => {
    const bakedPhoto = {
      ...SAMPLE_AVATAR.photos[0],
      bakedUrl: 'https://res.cloudinary.com/demo/image/upload/v2/baked.jpg',
    };
    mockBakeAvatarPhoto.mockResolvedValueOnce(bakedPhoto);
    mockUpdateFaceAvatar.mockResolvedValueOnce({
      ...SAMPLE_AVATAR,
      photos: [bakedPhoto],
    });

    const onPhotoBaked = jest.fn();
    const onRecipeSaved = jest.fn();

    render(
      <AvatarEditorModal
        open={true}
        avatar={SAMPLE_AVATAR}
        initialPhotoId="photo-1"
        onOpenChange={jest.fn()}
        onPhotoBaked={onPhotoBaked}
        onRecipeSaved={onRecipeSaved}
      />
    );

    expect(screen.queryByText(/Post-Gen/i)).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByText(/No clear face landmarks detected/i)).toBeInTheDocument()
    );

    await waitFor(() =>
      expect(screen.getByText(/No clear face landmarks detected/i)).toBeInTheDocument()
    );
    fireEvent.click(screen.getByRole('button', { name: /Save & Bake Photo/i }));

    await waitFor(() => expect(mockBakeAvatarPhoto).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockUpdateFaceAvatar).toHaveBeenCalledTimes(1));
    expect(onPhotoBaked).toHaveBeenCalledWith(bakedPhoto);
    expect(onRecipeSaved).toHaveBeenCalledTimes(1);
    expect(
      screen.getByText(/Polished photo and beauty recipe saved/i)
    ).toBeInTheDocument();
  });

  it('offers Retry Saving Recipe if bake succeeds but metadata PATCH fails', async () => {
    const bakedPhoto = {
      ...SAMPLE_AVATAR.photos[0],
      bakedUrl: 'https://res.cloudinary.com/demo/image/upload/v2/baked.jpg',
    };
    mockBakeAvatarPhoto.mockResolvedValueOnce(bakedPhoto);
    mockUpdateFaceAvatar
      .mockRejectedValueOnce(new Error('Temporary network error'))
      .mockResolvedValueOnce(SAMPLE_AVATAR);

    render(
      <AvatarEditorModal
        open={true}
        avatar={SAMPLE_AVATAR}
        initialPhotoId="photo-1"
        onOpenChange={jest.fn()}
        onPhotoBaked={jest.fn()}
        onRecipeSaved={jest.fn()}
      />
    );

    await waitFor(() =>
      expect(screen.getByText(/No clear face landmarks detected/i)).toBeInTheDocument()
    );
    fireEvent.click(screen.getByRole('button', { name: /Save & Bake Photo/i }));

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Retry Saving Recipe/i })
      ).toBeInTheDocument()
    );

    fireEvent.click(screen.getByRole('button', { name: /Retry Saving Recipe/i }));
    await waitFor(() => expect(mockUpdateFaceAvatar).toHaveBeenCalledTimes(2));
  });

  it('provides synchronized Zoom controls (Fit / 2× / 4×) and maps Tap-to-Heal clicks to canvas rect', async () => {
    render(
      <AvatarEditorModal
        open={true}
        avatar={SAMPLE_AVATAR}
        initialPhotoId="photo-1"
        onOpenChange={jest.fn()}
        onPhotoBaked={jest.fn()}
        onRecipeSaved={jest.fn()}
      />
    );

    await waitFor(() =>
      expect(screen.getByText(/No clear face landmarks detected/i)).toBeInTheDocument()
    );

    fireEvent.click(screen.getByRole('button', { name: '2×' }));
    expect(screen.getByRole('button', { name: '2×' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(screen.getByRole('button', { name: /Reset View/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '4×' }));
    expect(screen.getByRole('button', { name: '4×' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );

    // Enable Tap-to-Heal and tap the canvas-locked overlay
    fireEvent.click(screen.getByRole('button', { name: /Tap-to-Heal Spot/i }));
    const canvas = screen.getByTestId('beauty-studio-canvas');
    jest.spyOn(canvas, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      top: 50,
      width: 400,
      height: 400,
      right: 500,
      bottom: 450,
      x: 100,
      y: 50,
      toJSON: () => ({}),
    });

    const overlay = screen.getByTestId('spot-heal-overlay');
    fireEvent.click(overlay, { clientX: 300, clientY: 250 });
    expect(screen.getByText('1 / 20')).toBeInTheDocument();
    expect(screen.getByTestId('spot-heal-pin')).toBeInTheDocument();
  });

  it('keeps beauty-studio-canvas mounted when switching to Split Wipe mode', async () => {
    render(
      <AvatarEditorModal
        open={true}
        avatar={SAMPLE_AVATAR}
        initialPhotoId="photo-1"
        onOpenChange={jest.fn()}
        onPhotoBaked={jest.fn()}
        onRecipeSaved={jest.fn()}
      />
    );

    await waitFor(() =>
      expect(screen.getByText(/No clear face landmarks detected/i)).toBeInTheDocument()
    );

    const canvasBefore = screen.getByTestId('beauty-studio-canvas');
    fireEvent.click(screen.getByRole('button', { name: /Split Wipe/i }));

    expect(screen.getByTestId('beauty-studio-canvas')).toBe(canvasBefore);
    expect(screen.getByTestId('before-after-split-clip')).toBeInTheDocument();
    expect(
      screen.getByRole('slider', { name: /Before and after split divider/i })
    ).toBeInTheDocument();
  });

  it('allows switching back to Side by Side and toggling Move Photo off while zoomed', async () => {
    render(
      <AvatarEditorModal
        open={true}
        avatar={SAMPLE_AVATAR}
        initialPhotoId="photo-1"
        onOpenChange={jest.fn()}
        onPhotoBaked={jest.fn()}
        onRecipeSaved={jest.fn()}
      />
    );

    await waitFor(() =>
      expect(screen.getByText(/No clear face landmarks detected/i)).toBeInTheDocument()
    );

    fireEvent.click(screen.getByRole('button', { name: '2×' }));
    fireEvent.click(screen.getByRole('button', { name: /Tap-to-Heal Spot/i }));

    const moveBtn = screen.getByRole('button', { name: 'Move Photo' });
    fireEvent.click(moveBtn);
    const movingBtn = screen.getByRole('button', {
      name: /Moving Photo \(Done\)/i,
    });
    expect(movingBtn).toHaveAttribute('aria-pressed', 'true');

    // Switch to Split Wipe then back to Side by Side while zoomed + Move Photo ON
    fireEvent.click(screen.getByRole('button', { name: /Split Wipe/i }));
    expect(screen.getByTestId('before-after-split-clip')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Side by Side/i }));
    expect(screen.queryByTestId('before-after-split-clip')).not.toBeInTheDocument();

    // Toggle Move Photo back OFF
    fireEvent.click(
      screen.getByRole('button', { name: /Moving Photo \(Done\)/i })
    );
    expect(
      screen.getByRole('button', { name: 'Move Photo' })
    ).toHaveAttribute('aria-pressed', 'false');

    // Reset View returns to Fit
    fireEvent.click(screen.getByRole('button', { name: /Reset View/i }));
    expect(screen.getByRole('button', { name: 'Fit' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
  });

  it('shows original image fallback and disables Save & Bake when WebGL2 is unavailable', async () => {
    const { BeautyWebGLEngine } = jest.requireMock(
      '../../engine/beauty-webgl-engine'
    ) as { BeautyWebGLEngine: jest.Mock };
    BeautyWebGLEngine.mockImplementationOnce(
      (_canvas: HTMLCanvasElement, opts?: { onContextFallback?: () => void }) => {
        opts?.onContextFallback?.();
        return {
          isUsingFallback: () => true,
          uploadSourceBitmap: jest.fn(),
          setLandmarks: jest.fn(),
          renderImmediate: jest.fn(),
          scheduleRender: jest.fn(),
          exportBakeBlob: jest.fn(),
          dispose: jest.fn(),
        };
      }
    );

    render(
      <AvatarEditorModal
        open={true}
        avatar={SAMPLE_AVATAR}
        initialPhotoId="photo-1"
        onOpenChange={jest.fn()}
        onPhotoBaked={jest.fn()}
        onRecipeSaved={jest.fn()}
      />
    );

    await waitFor(() =>
      expect(screen.getByTestId('beauty-studio-fallback-img')).toBeInTheDocument()
    );
    expect(
      screen.getByText(/Saving baked edits requires WebGL2/i)
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /Save & Bake Photo/i })
    ).toBeDisabled();
  });

  it('scopes Apply to Reference Pool to reference-pool photos only (skips gallery expression shots)', async () => {
    const multiPoolAvatar: FaceAvatarRecord = {
      ...SAMPLE_AVATAR,
      photos: [
        { ...SAMPLE_AVATAR.photos[0], id: 'ref-1', pool: 'reference', isPrimary: true },
        { ...SAMPLE_AVATAR.photos[0], id: 'ref-2', pool: 'reference', isPrimary: false },
        { ...SAMPLE_AVATAR.photos[0], id: 'gal-1', pool: 'gallery', isPrimary: false },
      ],
    };
    mockBakeAvatarPhoto.mockImplementation(async (_avatarId: string, photoId: string) => ({
      ...multiPoolAvatar.photos.find(p => p.id === photoId)!,
      bakedUrl: `https://res.cloudinary.com/demo/image/upload/v2/${photoId}.jpg`,
    }));
    mockUpdateFaceAvatar.mockResolvedValueOnce(multiPoolAvatar);

    render(
      <AvatarEditorModal
        open={true}
        avatar={multiPoolAvatar}
        initialPhotoId="ref-1"
        onOpenChange={jest.fn()}
        onPhotoBaked={jest.fn()}
        onRecipeSaved={jest.fn()}
      />
    );

    await waitFor(() =>
      expect(screen.getByText(/No clear face landmarks detected/i)).toBeInTheDocument()
    );

    const applyBtn = screen.getByRole('button', {
      name: /Apply to Reference Pool \(2\)/i,
    });
    fireEvent.click(applyBtn);

    await waitFor(() => expect(mockBakeAvatarPhoto).toHaveBeenCalledTimes(2));
    expect(mockBakeAvatarPhoto).toHaveBeenCalledWith(
      'avatar-1',
      'ref-1',
      expect.any(Blob)
    );
    expect(mockBakeAvatarPhoto).toHaveBeenCalledWith(
      'avatar-1',
      'ref-2',
      expect.any(Blob)
    );
    expect(mockBakeAvatarPhoto).not.toHaveBeenCalledWith(
      'avatar-1',
      'gal-1',
      expect.any(Blob)
    );
  });

  it('preserves saved avatar landmark fields when switching Studio Look on a 0-face photo without opt-in', async () => {
    const cleanAvatar: FaceAvatarRecord = {
      ...SAMPLE_AVATAR,
      bakedRecipeJson: {
        version: 1,
        lookId: 'clean_studio',
        masterIntensity: 100,
        skin: {
          smooth: 28,
          textureClarity: 30,
          deShine: 35,
          rednessBlemish: 26,
          darkCircles: 25,
          nasolabial: 18,
          warmth: 4,
          radiance: 14,
        },
        eyesAndTeeth: {
          eyeSparkle: 22,
          eyeBrighten: 18,
          teethWhiten: 16,
        },
        sculpt: {
          jawlineSlim: 0,
          eyeEnlarge: 0,
          smileLift: 0,
          highCrown: 0,
        },
        spotHealsByPhotoId: {},
      },
    };
    const bakedPhoto = {
      ...cleanAvatar.photos[0],
      bakedUrl: 'https://res.cloudinary.com/demo/image/upload/v2/baked.jpg',
    };
    mockBakeAvatarPhoto.mockResolvedValueOnce(bakedPhoto);
    mockUpdateFaceAvatar.mockResolvedValueOnce(cleanAvatar);

    render(
      <AvatarEditorModal
        open={true}
        avatar={cleanAvatar}
        initialPhotoId="photo-1"
        onOpenChange={jest.fn()}
        onPhotoBaked={jest.fn()}
        onRecipeSaved={jest.fn()}
      />
    );

    await waitFor(() =>
      expect(
        screen.getByText(/No clear face landmarks detected/i)
      ).toBeInTheDocument()
    );

    fireEvent.click(screen.getByRole('button', { name: 'High-CTR Pop' }));

    expect(
      screen.getByText(
        /cannot be previewed on this photo\. Saving preserves your avatar's existing face settings/i
      )
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText(
        /Also apply unpreviewed eye\/teeth\/sculpt preset values to face photos/i
      )
    ).not.toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: /Save & Bake Photo/i }));

    await waitFor(() => expect(mockBakeAvatarPhoto).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockUpdateFaceAvatar).toHaveBeenCalledTimes(1));

    const savedPayload = mockUpdateFaceAvatar.mock.calls[0][1] as {
      bakedRecipeJson: Record<string, unknown>;
    };
    expect(savedPayload.bakedRecipeJson).toMatchObject({
      lookId: 'clean_studio',
      skin: {
        smooth: 24,
        textureClarity: 38,
        deShine: 32,
        rednessBlemish: 28,
        darkCircles: 25,
        nasolabial: 18,
        warmth: 6,
        radiance: 24,
      },
      eyesAndTeeth: {
        eyeSparkle: 22,
        eyeBrighten: 18,
        teethWhiten: 16,
      },
    });
    expect(
      screen.getByText(
        /Polished photo saved\. Avatar eye\/teeth\/sculpt settings were preserved/i
      )
    ).toBeInTheDocument();
  });

  it('persists full preset landmark fields on a 0-face photo when user explicitly opts in', async () => {
    const cleanAvatar: FaceAvatarRecord = {
      ...SAMPLE_AVATAR,
      bakedRecipeJson: {
        version: 1,
        lookId: 'clean_studio',
        masterIntensity: 100,
        skin: {
          smooth: 28,
          textureClarity: 30,
          deShine: 35,
          rednessBlemish: 26,
          darkCircles: 25,
          nasolabial: 18,
          warmth: 4,
          radiance: 14,
        },
        eyesAndTeeth: {
          eyeSparkle: 22,
          eyeBrighten: 18,
          teethWhiten: 16,
        },
        sculpt: {
          jawlineSlim: 0,
          eyeEnlarge: 0,
          smileLift: 0,
          highCrown: 0,
        },
        spotHealsByPhotoId: {},
      },
    };
    const bakedPhoto = {
      ...cleanAvatar.photos[0],
      bakedUrl: 'https://res.cloudinary.com/demo/image/upload/v2/baked.jpg',
    };
    mockBakeAvatarPhoto.mockResolvedValueOnce(bakedPhoto);
    mockUpdateFaceAvatar.mockResolvedValueOnce(cleanAvatar);

    render(
      <AvatarEditorModal
        open={true}
        avatar={cleanAvatar}
        initialPhotoId="photo-1"
        onOpenChange={jest.fn()}
        onPhotoBaked={jest.fn()}
        onRecipeSaved={jest.fn()}
      />
    );

    await waitFor(() =>
      expect(
        screen.getByText(/No clear face landmarks detected/i)
      ).toBeInTheDocument()
    );

    fireEvent.click(screen.getByRole('button', { name: 'High-CTR Pop' }));
    fireEvent.click(
      screen.getByLabelText(
        /Also apply unpreviewed eye\/teeth\/sculpt preset values to face photos/i
      )
    );
    fireEvent.click(screen.getByRole('button', { name: /Save & Bake Photo/i }));

    await waitFor(() => expect(mockUpdateFaceAvatar).toHaveBeenCalledTimes(1));

    const savedPayload = mockUpdateFaceAvatar.mock.calls[0][1] as {
      bakedRecipeJson: Record<string, unknown>;
    };
    expect(savedPayload.bakedRecipeJson).toMatchObject({
      lookId: 'high_ctr_pop',
      skin: {
        darkCircles: 30,
        nasolabial: 16,
      },
      eyesAndTeeth: {
        eyeSparkle: 46,
        eyeBrighten: 34,
        teethWhiten: 28,
      },
    });
    expect(
      screen.getByText(/Polished photo and beauty recipe saved/i)
    ).toBeInTheDocument();
  });

  it('bakes Apply to Reference Pool and PATCHes with merged safe recipe when invoked from a 0-face photo without opt-in', async () => {
    const cleanMultiPoolAvatar: FaceAvatarRecord = {
      ...SAMPLE_AVATAR,
      bakedRecipeJson: {
        version: 1,
        lookId: 'clean_studio',
        masterIntensity: 100,
        skin: {
          smooth: 28,
          textureClarity: 30,
          deShine: 35,
          rednessBlemish: 26,
          darkCircles: 25,
          nasolabial: 18,
          warmth: 4,
          radiance: 14,
        },
        eyesAndTeeth: {
          eyeSparkle: 22,
          eyeBrighten: 18,
          teethWhiten: 16,
        },
        sculpt: {
          jawlineSlim: 0,
          eyeEnlarge: 0,
          smileLift: 0,
          highCrown: 0,
        },
        spotHealsByPhotoId: {},
      },
      photos: [
        { ...SAMPLE_AVATAR.photos[0], id: 'ref-1', pool: 'reference', isPrimary: true },
        { ...SAMPLE_AVATAR.photos[0], id: 'ref-2', pool: 'reference', isPrimary: false },
      ],
    };
    mockBakeAvatarPhoto.mockImplementation(async (_avatarId: string, photoId: string) => ({
      ...cleanMultiPoolAvatar.photos.find(p => p.id === photoId)!,
      bakedUrl: `https://res.cloudinary.com/demo/image/upload/v2/${photoId}.jpg`,
    }));
    mockUpdateFaceAvatar.mockResolvedValueOnce(cleanMultiPoolAvatar);

    render(
      <AvatarEditorModal
        open={true}
        avatar={cleanMultiPoolAvatar}
        initialPhotoId="ref-1"
        onOpenChange={jest.fn()}
        onPhotoBaked={jest.fn()}
        onRecipeSaved={jest.fn()}
      />
    );

    await waitFor(() =>
      expect(
        screen.getByText(/No clear face landmarks detected/i)
      ).toBeInTheDocument()
    );

    fireEvent.click(screen.getByRole('button', { name: 'High-CTR Pop' }));
    fireEvent.click(
      screen.getByRole('button', { name: /Apply to Reference Pool \(2\)/i })
    );

    await waitFor(() => expect(mockBakeAvatarPhoto).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(mockUpdateFaceAvatar).toHaveBeenCalledTimes(1));

    for (const call of mockExportBakeBlob.mock.calls) {
      const exportedRecipe = call[0] as Record<string, unknown>;
      expect(exportedRecipe).toMatchObject({
        lookId: 'clean_studio',
        skin: {
          smooth: 24,
          darkCircles: 25,
          nasolabial: 18,
          radiance: 24,
        },
        eyesAndTeeth: {
          eyeSparkle: 22,
          eyeBrighten: 18,
          teethWhiten: 16,
        },
      });
    }
    const savedPayload = mockUpdateFaceAvatar.mock.calls[0][1] as {
      bakedRecipeJson: Record<string, unknown>;
    };
    expect(savedPayload.bakedRecipeJson).toMatchObject({
      lookId: 'clean_studio',
      eyesAndTeeth: {
        eyeSparkle: 22,
        eyeBrighten: 18,
        teethWhiten: 16,
      },
    });
  });

  it('retries the exact same safe merged recipe if metadata PATCH fails on a 0-face photo', async () => {
    const cleanAvatar: FaceAvatarRecord = {
      ...SAMPLE_AVATAR,
      bakedRecipeJson: {
        version: 1,
        lookId: 'clean_studio',
        masterIntensity: 100,
        skin: {
          smooth: 28,
          textureClarity: 30,
          deShine: 35,
          rednessBlemish: 26,
          darkCircles: 25,
          nasolabial: 18,
          warmth: 4,
          radiance: 14,
        },
        eyesAndTeeth: {
          eyeSparkle: 22,
          eyeBrighten: 18,
          teethWhiten: 16,
        },
        sculpt: {
          jawlineSlim: 0,
          eyeEnlarge: 0,
          smileLift: 0,
          highCrown: 0,
        },
        spotHealsByPhotoId: {},
      },
    };
    const bakedPhoto = {
      ...cleanAvatar.photos[0],
      bakedUrl: 'https://res.cloudinary.com/demo/image/upload/v2/baked.jpg',
    };
    mockBakeAvatarPhoto.mockResolvedValueOnce(bakedPhoto);
    mockUpdateFaceAvatar
      .mockRejectedValueOnce(new Error('Network blip'))
      .mockResolvedValueOnce(cleanAvatar);

    render(
      <AvatarEditorModal
        open={true}
        avatar={cleanAvatar}
        initialPhotoId="photo-1"
        onOpenChange={jest.fn()}
        onPhotoBaked={jest.fn()}
        onRecipeSaved={jest.fn()}
      />
    );

    await waitFor(() =>
      expect(
        screen.getByText(/No clear face landmarks detected/i)
      ).toBeInTheDocument()
    );

    fireEvent.click(screen.getByRole('button', { name: 'High-CTR Pop' }));
    fireEvent.click(screen.getByRole('button', { name: /Save & Bake Photo/i }));

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Retry Saving Recipe/i })
      ).toBeInTheDocument()
    );
    // Toggling opt-in after failure shouldn't alter the queued retry payload
    fireEvent.click(
      screen.getByLabelText(
        /Also apply unpreviewed eye\/teeth\/sculpt preset values to face photos/i
      )
    );
    fireEvent.click(
      screen.getByRole('button', { name: /Retry Saving Recipe/i })
    );
    await waitFor(() => expect(mockUpdateFaceAvatar).toHaveBeenCalledTimes(2));

    expect(mockUpdateFaceAvatar.mock.calls[1][1]).toEqual(
      mockUpdateFaceAvatar.mock.calls[0][1]
    );
  });
});
