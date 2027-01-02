import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FaceAvatarRecord } from '../../types';
import { FacePolishModal } from '../FacePolishModal';

const mockListFaceAvatars = jest.fn<Promise<FaceAvatarRecord[]>, unknown[]>();
const mockUpdateFaceAvatar = jest.fn();
const mockStartPostGenPolish = jest.fn();
const mockGetPostGenPolishJob = jest.fn();
const mockLoadCorsSafeImage = jest.fn();
const mockExtractMultiFaceLandmarks = jest.fn();
const mockExportBakeBlob = jest.fn();
const mockSetMultiFaceLandmarks = jest.fn();

jest.mock('../../services/faceAvatarApi', () => ({
  listFaceAvatars: (...args: unknown[]) => mockListFaceAvatars(...args),
  updateFaceAvatar: (...args: unknown[]) => mockUpdateFaceAvatar(...args),
  startPostGenPolish: (...args: unknown[]) => mockStartPostGenPolish(...args),
  getPostGenPolishJob: (...args: unknown[]) => mockGetPostGenPolishJob(...args),
}));

jest.mock('../../engine/image-loader', () => ({
  loadCorsSafeImage: (...args: unknown[]) => mockLoadCorsSafeImage(...args),
}));

jest.mock('../../workers/face-landmarker-client', () => ({
  extractMultiFaceLandmarks: (...args: unknown[]) =>
    mockExtractMultiFaceLandmarks(...args),
}));

jest.mock('../../engine/beauty-webgl-engine', () => ({
  BeautyWebGLEngine: jest.fn().mockImplementation(() => ({
    isUsingFallback: () => false,
    uploadSourceBitmap: jest.fn(),
    setMultiFaceLandmarks: (...args: unknown[]) =>
      mockSetMultiFaceLandmarks(...args),
    scheduleRender: jest.fn(),
    renderImmediate: jest.fn(),
    exportBakeBlob: (...args: unknown[]) => mockExportBakeBlob(...args),
    dispose: jest.fn(),
  })),
}));

const AVATAR_FIXTURE: FaceAvatarRecord = {
  id: 'av-1',
  userId: 'user-1',
  name: 'Kells',
  isDefault: true,
  framingPreset: '85mm_portrait',
  preserveTraitsJson: {},
  bakedRecipeJson: {},
  postGenRecipeJson: {},
  createdAt: '2027-01-01T00:00:00.000Z',
  updatedAt: '2027-01-01T00:00:00.000Z',
  photos: [],
};

function makeFakeLoaded() {
  return {
    workingBitmap: { width: 1280, height: 720, close: jest.fn() },
    landmarkBitmap: { width: 1280, height: 720, close: jest.fn() },
    workingWidth: 1280,
    workingHeight: 720,
    aspect: 16 / 9,
    sourceBlob: new Blob(['x'], { type: 'image/jpeg' }),
    dispose: jest.fn(),
  };
}

describe('FacePolishModal', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListFaceAvatars.mockResolvedValue([AVATAR_FIXTURE]);
    mockLoadCorsSafeImage.mockResolvedValue(makeFakeLoaded());
    mockExportBakeBlob.mockResolvedValue(
      new Blob(['polished'], { type: 'image/jpeg' })
    );
    mockUpdateFaceAvatar.mockResolvedValue({
      ...AVATAR_FIXTURE,
      postGenRecipeJson: { version: 1 },
    });
  });

  it('shows multi-face target pills when 2+ faces detected and saves Avatar default without spotHeals', async () => {
    const faceA = [{ x: 0.2, y: 0.3 }];
    const faceB = [{ x: 0.7, y: 0.3 }];
    mockExtractMultiFaceLandmarks.mockResolvedValue([
      { landmarks: faceA, bbox: { x: 0.1, y: 0.1, width: 0.3, height: 0.4, area: 0.12 } },
      { landmarks: faceB, bbox: { x: 0.6, y: 0.2, width: 0.2, height: 0.3, area: 0.06 } },
    ]);

    const onApply = jest.fn();
    render(
      <FacePolishModal
        open={true}
        sourceImageUrl="https://res.cloudinary.com/demo/thumb.jpg"
        avatarId="av-1"
        onOpenChange={jest.fn()}
        onApply={onApply}
      />
    );

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'All Faces (2)' })
      ).toBeInTheDocument()
    );

    fireEvent.click(screen.getByRole('button', { name: 'Face 2' }));
    await waitFor(() =>
      expect(mockSetMultiFaceLandmarks).toHaveBeenCalledWith([faceB], 0)
    );

    fireEvent.click(
      screen.getByRole('button', { name: /Save as Avatar Default/i })
    );
    await waitFor(() => expect(mockUpdateFaceAvatar).toHaveBeenCalledTimes(1));
    expect(mockUpdateFaceAvatar).toHaveBeenCalledWith('av-1', {
      postGenRecipeJson: expect.objectContaining({
        version: 1,
        spotHealsByPhotoId: {},
      }),
    });

    fireEvent.click(screen.getByRole('button', { name: /Apply Polish/i }));
    await waitFor(() => expect(onApply).toHaveBeenCalledTimes(1));
    expect(onApply).toHaveBeenCalledWith(
      expect.objectContaining({
        dataUrl: expect.stringMatching(/^data:image\/jpeg;base64,/),
        targetFace: 1,
      })
    );
  });

  it('shows detection error alert with Retry Detection distinct from zero-face banner', async () => {
    mockExtractMultiFaceLandmarks
      .mockRejectedValueOnce(new Error('Model load failed'))
      .mockResolvedValueOnce([]);

    render(
      <FacePolishModal
        open={true}
        sourceImageUrl="https://res.cloudinary.com/demo/thumb.jpg"
        onOpenChange={jest.fn()}
        onApply={jest.fn()}
      />
    );

    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(/Model load failed/i)
    );
    expect(
      screen.queryByText(/No face detected in this thumbnail/i)
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Retry Detection/i }));
    await waitFor(() =>
      expect(
        screen.getByText(/No face detected in this thumbnail/i)
      ).toBeInTheDocument()
    );
  });

  it('renders spot-heal pin markers when showSpotPins is enabled and guards dismissed async apply', async () => {
    mockExtractMultiFaceLandmarks.mockResolvedValue([
      {
        landmarks: [{ x: 0.5, y: 0.5 }],
        bbox: { x: 0.3, y: 0.2, width: 0.4, height: 0.5, area: 0.2 },
      },
    ]);
    let resolveExport!: (b: Blob) => void;
    mockExportBakeBlob.mockImplementationOnce(
      () => new Promise<Blob>(res => { resolveExport = res; })
    );

    const onApply = jest.fn();
    const { rerender } = render(
      <FacePolishModal
        open={true}
        sourceImageUrl="https://res.cloudinary.com/demo/thumb.jpg"
        onOpenChange={jest.fn()}
        onApply={onApply}
      />
    );

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Apply Polish/i })).toBeEnabled()
    );

    fireEvent.click(screen.getByRole('button', { name: /Tap-to-Heal/i }));
    const canvas = document.querySelector('canvas');
    expect(canvas).not.toBeNull();
    jest.spyOn(canvas!, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 400,
      height: 225,
      right: 400,
      bottom: 225,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    fireEvent.click(canvas!, { clientX: 200, clientY: 112 });
    fireEvent.click(
      screen.getByRole('button', { name: /Toggle spot heal pin markers/i })
    );
    expect(screen.getByTestId('spot-pin-0')).toBeInTheDocument();

    // Start async apply then dismiss dialog before export resolves
    fireEvent.click(screen.getByRole('button', { name: /Apply Polish/i }));
    rerender(
      <FacePolishModal
        open={false}
        sourceImageUrl="https://res.cloudinary.com/demo/thumb.jpg"
        onOpenChange={jest.fn()}
        onApply={onApply}
      />
    );
    resolveExport(new Blob(['late'], { type: 'image/jpeg' }));
    await new Promise(r => setTimeout(r, 20));
    expect(onApply).not.toHaveBeenCalled();
  });

  it('shows no-face guardrail banner and disables face sliders while keeping Tap-to-Heal enabled', async () => {
    mockExtractMultiFaceLandmarks.mockResolvedValue([]);

    render(
      <FacePolishModal
        open={true}
        sourceImageUrl="https://res.cloudinary.com/demo/no-face.jpg"
        onOpenChange={jest.fn()}
        onApply={jest.fn()}
      />
    );

    await waitFor(() =>
      expect(
        screen.getByText(/No face detected in this thumbnail/i)
      ).toBeInTheDocument()
    );

    expect(
      screen.getByLabelText(/Pore-Safe Smooth/i)
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: /Tap-to-Heal/i })
    ).toBeEnabled();
  });

  it('switches to AI Studio Passes tab, runs a pass, polls completion, and reverts cleanly', async () => {
    mockExtractMultiFaceLandmarks.mockResolvedValue([
      {
        landmarks: [{ x: 0.4, y: 0.3 }],
        bbox: { x: 0.3, y: 0.2, width: 0.25, height: 0.35, area: 0.0875 },
      },
    ]);
    mockStartPostGenPolish.mockResolvedValueOnce({
      id: 'pj-1',
      avatarId: null,
      passType: 'pore_restore',
      tier: 'pro',
      status: 'queued',
      modelLabel: 'Nano Banana 3',
      resultUrl: null,
      resultWidth: null,
      resultHeight: null,
      creditsReserved: 20,
      creditsRefunded: 0,
      errorMessage: null,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
    });
    mockGetPostGenPolishJob.mockResolvedValueOnce({
      id: 'pj-1',
      avatarId: null,
      passType: 'pore_restore',
      tier: 'pro',
      status: 'completed',
      modelLabel: 'Nano Banana 3',
      resultUrl: 'https://res.cloudinary.com/demo/polished-out.jpg',
      resultWidth: 1280,
      resultHeight: 720,
      creditsReserved: 20,
      creditsRefunded: 0,
      errorMessage: null,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:01.000Z',
    });

    render(
      <FacePolishModal
        open={true}
        sourceImageUrl="https://res.cloudinary.com/demo/thumb.jpg"
        onOpenChange={jest.fn()}
        onApply={jest.fn()}
      />
    );

    await waitFor(() =>
      expect(mockExtractMultiFaceLandmarks).toHaveBeenCalled()
    );

    fireEvent.click(screen.getByRole('tab', { name: /AI Studio Passes/i }));
    fireEvent.click(
      screen.getByRole('button', { name: /Run Natural Skin Texture/i })
    );

    await waitFor(() => expect(mockStartPostGenPolish).toHaveBeenCalledTimes(1));
    expect(mockStartPostGenPolish).toHaveBeenCalledWith(
      expect.objectContaining({
        sourceImage: 'https://res.cloudinary.com/demo/thumb.jpg',
        passType: 'pore_restore',
        tier: 'pro',
        preserveAlpha: false,
        faceBox: { x: 0.3, y: 0.2, width: 0.25, height: 0.35 },
      }),
      expect.any(String),
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );

    await waitFor(
      () =>
        expect(
          screen.getByRole('button', { name: /Revert AI Pass/i })
        ).toBeInTheDocument(),
      { timeout: 3000 }
    );

    fireEvent.click(screen.getByRole('button', { name: /Revert AI Pass/i }));
    await waitFor(() =>
      expect(
        screen.queryByRole('button', { name: /Revert AI Pass/i })
      ).not.toBeInTheDocument()
    );
  });
});
