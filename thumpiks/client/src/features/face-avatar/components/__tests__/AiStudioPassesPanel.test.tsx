import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { AiStudioPassesPanel } from '../AiStudioPassesPanel';
import type { FaceAvatarRecord } from '../../types';

const makeAvatar = (): FaceAvatarRecord => ({
  id: 'av-1',
  userId: 'user-1',
  name: 'Kells',
  isDefault: true,
  framingPreset: '85mm_portrait',
  preserveTraitsJson: {},
  bakedRecipeJson: {},
  postGenRecipeJson: {},
  createdAt: '2027-01-01T00:00:00Z',
  updatedAt: '2027-01-01T00:00:00Z',
  photos: [
    {
      id: 'ph-expr-1',
      avatarId: 'av-1',
      sourceType: 'expression_pack',
      rawUrl: 'https://cdn.example.com/shocked.jpg',
      bakedUrl: null,
      angle: 'front',
      expression: 'shocked',
      pool: 'gallery',
      isActiveReference: false,
      isPrimary: false,
      sortOrder: 0,
      qualityScore: null,
      createdAt: '2027-01-01T00:00:00Z',
    },
  ],
});

describe('AiStudioPassesPanel', () => {
  it('defaults Pro toggle pressed and shows 20 cr cost, switching to Standard updates to 10 cr', () => {
    const onTierChange = jest.fn();
    const { rerender } = render(
      <AiStudioPassesPanel
        tier="pro"
        onTierChange={onTierChange}
        hasFaceDetected
        disabled={false}
        activeJob={null}
        elapsedSeconds={0}
        hasAiResult={false}
        avatars={[makeAvatar()]}
        selectedAvatarId="av-1"
        onSelectAvatarId={jest.fn()}
        selectedExpressionPhotoId="ph-expr-1"
        onSelectExpressionPhotoId={jest.fn()}
        onRunPass={jest.fn()}
        onCancelPolling={jest.fn()}
        onRevertAiResult={jest.fn()}
      />
    );

    expect(screen.getByRole('button', { name: /Pro/i })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(screen.getAllByText('20 cr').length).toBeGreaterThanOrEqual(4);

    fireEvent.click(screen.getByRole('button', { name: /Standard/i }));
    expect(onTierChange).toHaveBeenCalledWith('standard');

    rerender(
      <AiStudioPassesPanel
        tier="standard"
        onTierChange={onTierChange}
        hasFaceDetected
        disabled={false}
        activeJob={null}
        elapsedSeconds={0}
        hasAiResult={false}
        avatars={[makeAvatar()]}
        selectedAvatarId="av-1"
        onSelectAvatarId={jest.fn()}
        selectedExpressionPhotoId="ph-expr-1"
        onSelectExpressionPhotoId={jest.fn()}
        onRunPass={jest.fn()}
        onCancelPolling={jest.fn()}
        onRevertAiResult={jest.fn()}
      />
    );
    expect(screen.getAllByText('10 cr').length).toBeGreaterThanOrEqual(4);
  });

  it('disables 3 face-crop passes when no face detected while keeping Match Scene Lighting enabled', () => {
    render(
      <AiStudioPassesPanel
        tier="pro"
        onTierChange={jest.fn()}
        hasFaceDetected={false}
        disabled={false}
        activeJob={null}
        elapsedSeconds={0}
        hasAiResult={false}
        avatars={[makeAvatar()]}
        selectedAvatarId="av-1"
        onSelectAvatarId={jest.fn()}
        selectedExpressionPhotoId="ph-expr-1"
        onSelectExpressionPhotoId={jest.fn()}
        onRunPass={jest.fn()}
        onCancelPolling={jest.fn()}
        onRevertAiResult={jest.fn()}
      />
    );

    expect(
      screen.getByRole('button', { name: /Run Natural Skin Texture/i })
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: /Run Fix Glasses Glare/i })
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: /Run Swap Expression/i })
    ).toBeDisabled();
    expect(
      screen.getByRole('button', { name: /Run Match Scene Lighting/i })
    ).toBeEnabled();
  });

  it('surfaces Revert AI Pass button and triggers callback when AI result is active', () => {
    const onRevert = jest.fn();
    render(
      <AiStudioPassesPanel
        tier="pro"
        onTierChange={jest.fn()}
        hasFaceDetected
        disabled={false}
        activeJob={null}
        elapsedSeconds={0}
        hasAiResult
        avatars={[makeAvatar()]}
        selectedAvatarId="av-1"
        onSelectAvatarId={jest.fn()}
        selectedExpressionPhotoId="ph-expr-1"
        onSelectExpressionPhotoId={jest.fn()}
        onRunPass={jest.fn()}
        onCancelPolling={jest.fn()}
        onRevertAiResult={onRevert}
      />
    );

    const btn = screen.getByRole('button', { name: /Revert AI Pass/i });
    fireEvent.click(btn);
    expect(onRevert).toHaveBeenCalledTimes(1);
  });
});
