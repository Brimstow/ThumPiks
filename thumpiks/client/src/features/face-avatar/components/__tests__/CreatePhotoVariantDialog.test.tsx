import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { FaceAvatarPhotoRecord } from '../../types';
import { CreatePhotoVariantDialog } from '../CreatePhotoVariantDialog';

const mockCreatePhotoVariant = jest.fn();
const mockFetchPricing = jest.fn(async () => [
  {
    tier: 'pro',
    label: 'ThumPiks Pro',
    modelLabel: 'Nano Banana 3',
    creditsPerReaction: 20,
    totalCredits: 120,
  },
  {
    tier: 'standard',
    label: 'ThumPiks Standard',
    modelLabel: 'Seedream 5.5',
    creditsPerReaction: 10,
    totalCredits: 60,
  },
]);

jest.mock('../../services/faceAvatarApi', () => ({
  createPhotoVariant: (...args: unknown[]) => mockCreatePhotoVariant(...args),
  fetchExpressionPackPricing: (...args: unknown[]) => mockFetchPricing(...args),
}));

const SAMPLE_PHOTO: FaceAvatarPhotoRecord = {
  id: 'photo-1',
  avatarId: 'avatar-1',
  sourceType: 'upload',
  rawUrl: 'https://res.cloudinary.com/demo/image/upload/v1/raw.jpg',
  angle: 'front',
  expression: 'neutral',
  isPrimary: true,
  sortOrder: 0,
  pool: 'reference',
  createdAt: '2027-01-01T00:00:00.000Z',
};

describe('CreatePhotoVariantDialog', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('submits a grouped preset variant with destination and tier', async () => {
    mockCreatePhotoVariant.mockResolvedValueOnce({
      id: 'job-var-1',
      avatarId: 'avatar-1',
      status: 'queued',
      slots: [],
      creditsReserved: 10,
      creditsRefunded: 0,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:00:00.000Z',
    });
    const onStarted = jest.fn();
    const onOpenChange = jest.fn();

    render(
      <CreatePhotoVariantDialog
        open={true}
        avatarId="avatar-1"
        photo={SAMPLE_PHOTO}
        onOpenChange={onOpenChange}
        onVariantJobStarted={onStarted}
      />
    );

    // Choose Hair Color -> Copper, Save to References, Standard (Seedream)
    fireEvent.click(screen.getByRole('button', { name: 'Hair Color' }));
    fireEvent.click(screen.getByRole('button', { name: 'Copper' }));
    fireEvent.click(screen.getByRole('button', { name: 'References' }));
    fireEvent.click(screen.getByRole('button', { name: 'Seedream' }));

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: /Create Variant · 10 cr/i })
      ).toBeEnabled()
    );
    fireEvent.click(
      screen.getByRole('button', { name: /Create Variant · 10 cr/i })
    );

    await waitFor(() => expect(mockCreatePhotoVariant).toHaveBeenCalledTimes(1));
    expect(mockCreatePhotoVariant).toHaveBeenCalledWith(
      'avatar-1',
      'photo-1',
      {
        preset: 'hair_color',
        hairColor: 'copper_red',
        tier: 'standard',
        targetPool: 'reference',
      },
      expect.any(String)
    );
    expect(onStarted).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'job-var-1' }),
      'Copper Hair'
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('requires non-empty text for Custom Edit and shows star-pattern tip on AI-derived photos', () => {
    render(
      <CreatePhotoVariantDialog
        open={true}
        avatarId="avatar-1"
        photo={{ ...SAMPLE_PHOTO, sourceType: 'expression_pack' }}
        onOpenChange={jest.fn()}
        onVariantJobStarted={jest.fn()}
      />
    );

    expect(
      screen.getByText(/branching from an original uploaded photo/i)
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Custom Edit' }));
    expect(
      screen.getByRole('button', { name: /Create Variant/i })
    ).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/Appearance tweak/i), {
      target: { value: 'remove baseball cap' },
    });
    expect(
      screen.getByRole('button', { name: /Create Variant/i })
    ).toBeEnabled();
  });

  it('reuses the exact same Idempotency-Key when retrying after a failed submit', async () => {
    mockCreatePhotoVariant
      .mockRejectedValueOnce(new Error('Network timeout'))
      .mockResolvedValueOnce({
        id: 'job-var-2',
        avatarId: 'avatar-1',
        status: 'queued',
        slots: [],
        creditsReserved: 20,
        creditsRefunded: 0,
        createdAt: '2027-01-01T00:00:00.000Z',
        updatedAt: '2027-01-01T00:00:00.000Z',
      });

    render(
      <CreatePhotoVariantDialog
        open={true}
        avatarId="avatar-1"
        photo={SAMPLE_PHOTO}
        onOpenChange={jest.fn()}
        onVariantJobStarted={jest.fn()}
      />
    );

    const submitBtn = screen.getByRole('button', { name: /Create Variant/i });
    fireEvent.click(submitBtn);
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(/Network timeout/i)
    );

    fireEvent.click(submitBtn);
    await waitFor(() => expect(mockCreatePhotoVariant).toHaveBeenCalledTimes(2));
    const firstKey = mockCreatePhotoVariant.mock.calls[0]?.[3];
    const secondKey = mockCreatePhotoVariant.mock.calls[1]?.[3];
    expect(typeof firstKey).toBe('string');
    expect(secondKey).toBe(firstKey);
  });
});
