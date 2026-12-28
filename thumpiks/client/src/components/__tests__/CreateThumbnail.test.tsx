import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import CreateThumbnail from '../CreateThumbnail';

describe('CreateThumbnail progressive-disclosure UI', () => {
  it('defaults to Editable Layers ON with 3 distinct bets and passes layered options on submit', async () => {
    const onCreate = jest.fn().mockResolvedValue(undefined);
    render(
      <CreateThumbnail
        onClose={jest.fn()}
        onCreate={onCreate}
        projects={[{ id: 'proj-1', name: 'Test Project' }]}
      />
    );

    const layersSwitch = screen.getByRole('switch');
    expect(layersSwitch).toHaveAttribute('aria-checked', 'true');

    fireEvent.change(screen.getByLabelText(/Thumbnail Prompt/i), {
      target: { value: 'My epic video https://youtu.be/dQw4w9WgXcQ' },
    });

    // Auto-extracted Inspire YT chip should appear immediately
    expect(screen.getByText('Inspire YT')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Headline text/i), {
      target: { value: 'BIG SHIFT' },
    });

    fireEvent.click(screen.getByRole('button', { name: /Generate 3 Bets/i }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
    expect(onCreate).toHaveBeenCalledWith(
      'My epic video https://youtu.be/dQw4w9WgXcQ',
      'bold',
      'proj-1',
      expect.objectContaining({
        layered: true,
        variants: 3,
        tier: 'standard',
        headline: 'BIG SHIFT',
        assets: {
          inspire: 'https://youtu.be/dQw4w9WgXcQ',
        },
      })
    );
  });

  it('toggles Editable Layers off to Baked Flat and hides headline override', () => {
    render(
      <CreateThumbnail
        onClose={jest.fn()}
        onCreate={jest.fn()}
        projects={[{ id: 'proj-1', name: 'Test Project' }]}
      />
    );

    expect(screen.getByLabelText(/Headline text/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch'));
    expect(screen.queryByLabelText(/Headline text/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Baked Flat/i)).toBeInTheDocument();
  });

  it('opens the Inspire popover and rejects non-YouTube URLs', () => {
    render(
      <CreateThumbnail
        onClose={jest.fn()}
        onCreate={jest.fn()}
        projects={[{ id: 'proj-1', name: 'Test Project' }]}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Inspire/i }));
    fireEvent.change(screen.getByPlaceholderText(/youtu\.be/i), {
      target: { value: 'https://example.com/not-youtube' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Attach' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/valid YouTube URL/i);
  });
});
