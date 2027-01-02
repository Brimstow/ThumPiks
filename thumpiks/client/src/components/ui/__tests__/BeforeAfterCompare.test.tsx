import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import {
  BeforeAfterCompare,
  type BeforeAfterMode,
} from '../BeforeAfterCompare';

function renderHarness(initialMode: BeforeAfterMode = 'side-by-side') {
  const Harness: React.FC = () => {
    const [mode, setMode] = React.useState<BeforeAfterMode>(initialMode);
    return (
      <div>
        <input aria-label="Name field" />
        <BeforeAfterCompare
          mode={mode}
          onModeChange={setMode}
          before={<div data-testid="before-node">BEFORE</div>}
          after={<div data-testid="after-node">AFTER</div>}
        />
      </div>
    );
  };
  return render(<Harness />);
}

describe('BeforeAfterCompare', () => {
  it('renders side-by-side by default and switches modes', () => {
    renderHarness('side-by-side');
    expect(screen.getByTestId('before-node')).toBeInTheDocument();
    expect(screen.getByTestId('after-node')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Split Wipe/i }));
    const slider = screen.getByRole('slider', {
      name: /Before and after split divider/i,
    });
    expect(slider).toHaveAttribute('aria-valuenow', '50');

    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(slider).toHaveAttribute('aria-valuenow', '55');
    fireEvent.keyDown(slider, { key: 'ArrowLeft' });
    expect(slider).toHaveAttribute('aria-valuenow', '50');
  });

  it('flashes original while holding Spacebar outside text inputs', () => {
    renderHarness('flash');
    expect(screen.getByTestId('before-after-flash-stage')).toBeInTheDocument();

    fireEvent.keyDown(window, { code: 'Space' });
    expect(screen.getByText('Showing Original')).toBeInTheDocument();

    fireEvent.keyUp(window, { code: 'Space' });
    expect(screen.getByText(/Hold to Compare/i)).toBeInTheDocument();
  });

  it('ignores Spacebar when focus is inside an input element', () => {
    renderHarness('flash');
    const input = screen.getByLabelText('Name field');
    fireEvent.keyDown(input, { code: 'Space' });
    expect(screen.queryByText('Showing Original')).not.toBeInTheDocument();
  });

  it('keeps the exact same `after` DOM node mounted across all mode switches', () => {
    renderHarness('side-by-side');
    const initialAfterNode = screen.getByTestId('after-node');

    fireEvent.click(screen.getByRole('button', { name: /Split Wipe/i }));
    expect(screen.getByTestId('after-node')).toBe(initialAfterNode);
    expect(screen.getByTestId('before-after-split-clip')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Hold Original/i }));
    expect(screen.getByTestId('after-node')).toBe(initialAfterNode);

    fireEvent.click(screen.getByRole('button', { name: /Side by Side/i }));
    expect(screen.getByTestId('after-node')).toBe(initialAfterNode);
  });
});
