import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { createDefaultBakedRecipe } from '../../pure/recipe';
import { BakedControlsTab } from '../BakedControlsTab';

describe('BakedControlsTab', () => {
  it('renders all 5 studio looks, omits removed M2 controls, and avoids duplicate High Crown', () => {
    const recipe = createDefaultBakedRecipe();
    render(
      <BakedControlsTab
        recipe={recipe}
        activePhotoSpotCount={0}
        spotHealActive={false}
        spotBrushRadius={0.022}
        onSelectLook={jest.fn()}
        onMasterIntensityChange={jest.fn()}
        onSkinChange={jest.fn()}
        onEyesTeethChange={jest.fn()}
        onSculptChange={jest.fn()}
        onToggleSpotHeal={jest.fn()}
        onSpotBrushRadiusChange={jest.fn()}
        onUndoSpotHeal={jest.fn()}
        onClearSpotHeals={jest.fn()}
        onResetAll={jest.fn()}
      />
    );

    expect(screen.getByRole('button', { name: 'Raw Pore-True' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clean Studio' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Male Crisp' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'High-CTR Pop' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Soft Glam' })).toBeInTheDocument();

    // Expand Eyes & Teeth and Subtle Sculpt
    fireEvent.click(screen.getByRole('button', { name: /Eyes & Teeth/i }));
    fireEvent.click(screen.getByRole('button', { name: /Subtle Sculpt/i }));

    expect(screen.queryByText(/Flyaway/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Framing preset/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Preserve identity/i)).not.toBeInTheDocument();
    expect(screen.getAllByText('High Crown')).toHaveLength(1);
  });

  it('calls onSelectLook and double-click resets slider to preset default', () => {
    const onSelectLook = jest.fn();
    const onSkinChange = jest.fn();
    const recipe = {
      ...createDefaultBakedRecipe('clean_studio'),
      skin: { ...createDefaultBakedRecipe('clean_studio').skin, smooth: 80 },
    };

    render(
      <BakedControlsTab
        recipe={recipe}
        activePhotoSpotCount={2}
        spotHealActive={true}
        spotBrushRadius={0.022}
        onSelectLook={onSelectLook}
        onMasterIntensityChange={jest.fn()}
        onSkinChange={onSkinChange}
        onEyesTeethChange={jest.fn()}
        onSculptChange={jest.fn()}
        onToggleSpotHeal={jest.fn()}
        onSpotBrushRadiusChange={jest.fn()}
        onUndoSpotHeal={jest.fn()}
        onClearSpotHeals={jest.fn()}
        onResetAll={jest.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Male Crisp' }));
    expect(onSelectLook).toHaveBeenCalledWith('male_crisp');

    const smoothSlider = screen.getByLabelText('Pore-Safe Smooth');
    fireEvent.doubleClick(smoothSlider);
    // clean_studio preset default for smooth is 28
    expect(onSkinChange).toHaveBeenCalledWith('smooth', 28);
    expect(screen.getByText('2 / 20')).toBeInTheDocument();
  });

  it('renders visible studio slider rails, compact thumbs, and Show Pins toggle', () => {
    const onToggleShowSpotPins = jest.fn();
    const onSpotBrushRadiusChange = jest.fn();
    render(
      <BakedControlsTab
        recipe={createDefaultBakedRecipe('clean_studio')}
        activePhotoSpotCount={1}
        spotHealActive={true}
        showSpotPins={false}
        spotBrushRadius={0.022}
        onSelectLook={jest.fn()}
        onMasterIntensityChange={jest.fn()}
        onSkinChange={jest.fn()}
        onEyesTeethChange={jest.fn()}
        onSculptChange={jest.fn()}
        onToggleSpotHeal={jest.fn()}
        onToggleShowSpotPins={onToggleShowSpotPins}
        onSpotBrushRadiusChange={onSpotBrushRadiusChange}
        onUndoSpotHeal={jest.fn()}
        onClearSpotHeals={jest.fn()}
        onResetAll={jest.fn()}
      />
    );

    const rails = screen.getAllByTestId('studio-slider-rail');
    const thumbs = screen.getAllByTestId('studio-slider-thumb');
    expect(rails.length).toBeGreaterThan(5);
    expect(thumbs[0].className).toContain('w-3 h-3');

    fireEvent.click(screen.getByRole('button', { name: 'Micro' }));
    expect(onSpotBrushRadiusChange).toHaveBeenCalledWith(0.007);

    fireEvent.click(
      screen.getByRole('button', { name: /Toggle spot heal pin markers/i })
    );
    expect(onToggleShowSpotPins).toHaveBeenCalledTimes(1);
  });
});
