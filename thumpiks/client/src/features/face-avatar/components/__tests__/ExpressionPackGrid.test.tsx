import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FaceAvatarApiError } from '../../services/faceAvatarApi';
import type { FaceAvatarPhotoRecord } from '../../types';
import { ExpressionPackGrid } from '../ExpressionPackGrid';

const mockFetchPricing = jest.fn();
const mockStartPack = jest.fn();
const mockGetJob = jest.fn();
const mockRegenerate = jest.fn();

jest.mock('../../services/faceAvatarApi', () => {
  const actual = jest.requireActual('../../services/faceAvatarApi');
  return {
    ...actual,
    fetchExpressionPackPricing: (...args: unknown[]) => mockFetchPricing(...args),
    startExpressionPack: (...args: unknown[]) => mockStartPack(...args),
    getExpressionPackJob: (...args: unknown[]) => mockGetJob(...args),
    regenerateExpressionSlot: (...args: unknown[]) => mockRegenerate(...args),
  };
});

describe('ExpressionPackGrid', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFetchPricing.mockResolvedValue([
      {
        tier: 'standard',
        label: 'Standard',
        modelLabel: 'Seedream 5.5',
        creditsPerReaction: 6,
        totalCredits: 36,
      },
      {
        tier: 'pro',
        label: 'Pro',
        modelLabel: 'Nano Banana 3',
        creditsPerReaction: 10,
        totalCredits: 60,
      },
    ]);
  });

  it('defaults to Pro tier pricing, switches to Standard, and starts generation', async () => {
    mockStartPack.mockResolvedValueOnce({
      id: 'job-1',
      avatarId: 'avatar-1',
      status: 'completed',
      slots: [],
      creditsReserved: 36,
      creditsRefunded: 0,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
    });
    mockGetJob.mockResolvedValueOnce({
      id: 'job-1',
      avatarId: 'avatar-1',
      status: 'completed',
      slots: [],
      creditsReserved: 36,
      creditsRefunded: 0,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
    });

    const onPhotosRefresh = jest.fn();
    render(
      <ExpressionPackGrid
        avatarId="avatar-1"
        photos={[]}
        hasSourcePhotos={true}
        onPhotosRefresh={onPhotosRefresh}
      />
    );

    for (const label of [
      'Confident',
      'Excited',
      'Shocked',
      'Skeptical',
      'Serious',
      'Frustrated',
    ]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }

    await waitFor(() =>
      expect(screen.getByText(/Generate 6 Reactions \(60 cr\)/i)).toBeInTheDocument()
    );

    fireEvent.click(screen.getByRole('button', { name: /Standard · Seedream 5\.5/i }));
    expect(screen.getByText(/Generate 6 Reactions \(36 cr\)/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Generate 6 Reactions \(36 cr\)/i }));
    await waitFor(() =>
      expect(mockStartPack).toHaveBeenCalledWith(
        'avatar-1',
        {
          tier: 'standard',
          reactions: [
            'confident',
            'excited',
            'shocked',
            'skeptical',
            'serious',
            'frustrated',
          ],
        },
        expect.any(String)
      )
    );
    await waitFor(() => expect(onPhotosRefresh).toHaveBeenCalled());
  });

  it('allows selecting a single reaction and prompting a custom expression', async () => {
    mockStartPack.mockResolvedValue({
      id: 'job-single',
      avatarId: 'avatar-1',
      status: 'queued',
      slots: [],
      creditsReserved: 10,
      creditsRefunded: 0,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
    });

    render(
      <ExpressionPackGrid
        avatarId="avatar-1"
        photos={[]}
        hasSourcePhotos={true}
        activeReferenceCount={1}
        onPhotosRefresh={jest.fn()}
      />
    );

    await waitFor(() =>
      expect(
        screen.getByText(/Generate 6 Reactions \(60 cr\)/i)
      ).toBeInTheDocument()
    );

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    fireEvent.click(screen.getByRole('button', { name: 'Shocked' }));
    expect(
      screen.getByText(/Generate 1 Reaction \(10 cr\)/i)
    ).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole('button', { name: /Generate 1 Reaction \(10 cr\)/i })
    );
    await waitFor(() =>
      expect(mockStartPack).toHaveBeenCalledWith(
        'avatar-1',
        { tier: 'pro', reactions: ['shocked'] },
        expect.any(String)
      )
    );

    // Switch to custom expression mode & pick quick chip
    fireEvent.click(screen.getByRole('button', { name: /Custom Expression/i }));
    fireEvent.click(screen.getByRole('button', { name: /\+ Side-Eye/i }));
    fireEvent.click(
      screen.getByRole('button', { name: /Generate Custom Expression \(10 cr\)/i })
    );
    await waitFor(() =>
      expect(mockStartPack).toHaveBeenLastCalledWith(
        'avatar-1',
        {
          tier: 'pro',
          customPrompt: expect.stringContaining('deadpan sideways glance'),
          customLabel: 'Side-Eye',
        },
        expect.any(String)
      )
    );
  });

  it('shows upgrade upsell banner when backend returns EXPRESSION_PACK_UPGRADE_REQUIRED', async () => {
    mockStartPack.mockRejectedValueOnce(
      new FaceAvatarApiError(
        'Requires Starter plan',
        403,
        'EXPRESSION_PACK_UPGRADE_REQUIRED'
      )
    );

    render(
      <ExpressionPackGrid
        avatarId="avatar-1"
        photos={[]}
        hasSourcePhotos={true}
        onPhotosRefresh={jest.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Generate 6 Reactions/i }));
    await waitFor(() =>
      expect(screen.getByRole('link', { name: /Upgrade Plan/i })).toBeInTheDocument()
    );
  });

  it('calls regenerateExpressionSlot, move, and delete via gallery card actions', async () => {
    const existing: FaceAvatarPhotoRecord = {
      id: 'photo-shocked',
      avatarId: 'avatar-1',
      sourceType: 'expression_pack',
      pool: 'gallery',
      isActiveReference: false,
      modelLabel: 'Nano Banana 3',
      rawUrl: 'https://res.cloudinary.com/demo/image/upload/v1/shocked.jpg',
      bakedUrl: null,
      angle: 'front',
      expression: 'shocked',
      isPrimary: false,
      sortOrder: 100,
      createdAt: '2027-01-01T00:00:00.000Z',
    };
    mockRegenerate.mockResolvedValueOnce({
      id: 'job-regen',
      avatarId: 'avatar-1',
      status: 'queued',
      slots: [],
      creditsReserved: 10,
      creditsRefunded: 0,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
    });
    mockGetJob.mockResolvedValueOnce({
      id: 'job-regen',
      avatarId: 'avatar-1',
      status: 'completed',
      slots: [],
      creditsReserved: 10,
      creditsRefunded: 0,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
    });

    const onOpenBeautyStudio = jest.fn();
    const onMoveToReference = jest.fn();
    const onDeletePhoto = jest.fn();

    render(
      <ExpressionPackGrid
        avatarId="avatar-1"
        photos={[existing]}
        hasSourcePhotos={true}
        onPhotosRefresh={jest.fn()}
        onOpenBeautyStudio={onOpenBeautyStudio}
        onMoveToReference={onMoveToReference}
        onDeletePhoto={onDeletePhoto}
      />
    );

    const card = screen.getByTestId('gallery-photo-card');
    expect(card).toHaveTextContent('Shocked');
    expect(card).toHaveTextContent('Nano Banana 3');

    fireEvent.click(
      screen.getByRole('button', { name: /Polish Shocked in Beauty Studio/i })
    );
    expect(onOpenBeautyStudio).toHaveBeenCalledWith('photo-shocked');

    const menuTrigger = screen.getByRole('button', {
      name: /Actions for Shocked/i,
    });
    fireEvent.keyDown(menuTrigger, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /Retry take/i }));
    await waitFor(() =>
      expect(mockRegenerate).toHaveBeenCalledWith(
        'avatar-1',
        'photo-shocked',
        'pro',
        expect.any(String)
      )
    );

    fireEvent.keyDown(menuTrigger, { key: 'ArrowDown' });
    fireEvent.click(
      await screen.findByRole('menuitem', { name: /Move to Reference Pool/i })
    );
    expect(onMoveToReference).toHaveBeenCalledWith('photo-shocked');

    fireEvent.keyDown(menuTrigger, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('menuitem', { name: /Delete take/i }));
    expect(onDeletePhoto).toHaveBeenCalledWith('photo-shocked');
  });
});
