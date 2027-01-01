import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { AvatarAngleGuide } from '../AvatarAngleGuide';

describe('AvatarAngleGuide', () => {
  it('stays collapsed by default when defaultOpen is false and expands on click', () => {
    render(<AvatarAngleGuide coveredAngles={['front']} defaultOpen={false} />);

    const toggle = screen.getByRole('button', {
      name: /what do front & 3\/4 angles mean/i,
    });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByTestId('avatar-angle-guide-panel')).toBeNull();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('avatar-angle-guide-panel')).toBeInTheDocument();

    // All 4 angle cards are rendered with clear labels and SVG illustrations
    expect(screen.getByTestId('angle-example-front')).toBeInTheDocument();
    expect(
      screen.getByTestId('angle-example-three_quarter_left')
    ).toBeInTheDocument();
    expect(
      screen.getByTestId('angle-example-three_quarter_right')
    ).toBeInTheDocument();
    expect(screen.getByTestId('angle-example-profile')).toBeInTheDocument();
  });

  it('opens automatically when defaultOpen is true (0-photo avatars) and marks covered angles', () => {
    render(
      <AvatarAngleGuide
        coveredAngles={['front', 'three_quarter_left']}
        defaultOpen={true}
      />
    );

    expect(screen.getByTestId('avatar-angle-guide-panel')).toBeInTheDocument();

    expect(
      within(screen.getByTestId('angle-example-front')).getByText('Added')
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId('angle-example-three_quarter_left')).getByText(
        'Added'
      )
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId('angle-example-three_quarter_right')).getByText(
        'Recommended'
      )
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId('angle-example-profile')).getByText('Optional')
    ).toBeInTheDocument();
  });
});
