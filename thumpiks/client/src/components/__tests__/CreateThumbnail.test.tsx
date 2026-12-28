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
    // Must NOT render a fake Inspire YT chip from a rejected URL
    expect(screen.queryByText('Inspire YT')).not.toBeInTheDocument();

    // Closing popover and pasting a valid YouTube URL in prompt MUST auto-attach
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'Create New Thumbnail' }), {
      key: 'Escape',
    });
    fireEvent.change(screen.getByLabelText(/Thumbnail Prompt/i), {
      target: { value: 'Check out https://youtu.be/dQw4w9WgXcQ' },
    });
    expect(screen.getByText('Inspire YT')).toBeInTheDocument();
  });

  it('exposes accessible dialog semantics, focuses prompt on open, labels Inspire URL input, layers Escape, and restores focus on close', () => {
    const opener = document.createElement('button');
    opener.textContent = 'Open Modal';
    document.body.appendChild(opener);
    opener.focus();

    const onClose = jest.fn();
    const { unmount } = render(
      <CreateThumbnail
        onClose={onClose}
        onCreate={jest.fn()}
        projects={[{ id: 'proj-1', name: 'Test Project' }]}
      />
    );

    const dialog = screen.getByRole('dialog', { name: 'Create New Thumbnail' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toHaveAttribute('tabindex', '-1');
    expect(screen.getByLabelText(/Thumbnail Prompt/i)).toHaveFocus();

    // Open Inspire popover and verify URL input label
    fireEvent.click(screen.getByRole('button', { name: /Inspire/i }));
    expect(screen.getByLabelText('YouTube inspiration URL')).toBeInTheDocument();

    // First Escape closes Inspire popover and returns focus to Inspire button
    const inspireBtn = screen.getByRole('button', { name: /Inspire/i });
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(screen.queryByLabelText('YouTube inspiration URL')).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    expect(inspireBtn).toHaveFocus();

    // Second Escape closes the dialog
    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Backdrop click that started AND ended on backdrop closes dialog
    const backdrop = dialog.parentElement!;
    fireEvent.mouseDown(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(2);

    unmount();
    expect(opener).toHaveFocus();
    opener.remove();
  });

  it('ignores backdrop click when drag started inside the modal or while generating', async () => {
    const onClose = jest.fn();
    let resolveCreate!: () => void;
    const onCreate = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveCreate = resolve;
        })
    );

    render(
      <CreateThumbnail
        onClose={onClose}
        onCreate={onCreate}
        projects={[{ id: 'proj-1', name: 'Test Project' }]}
      />
    );

    const dialog = screen.getByRole('dialog', { name: 'Create New Thumbnail' });
    const backdrop = dialog.parentElement!;
    const promptInput = screen.getByLabelText(/Thumbnail Prompt/i);

    // Drag selection starting in textarea and ending on backdrop must NOT close
    fireEvent.mouseDown(promptInput);
    fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();

    // Backdrop click while isGenerating must NOT close
    fireEvent.change(promptInput, { target: { value: 'Keep open' } });
    fireEvent.click(screen.getByRole('button', { name: /Generate 3 Bets/i }));
    fireEvent.mouseDown(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();

    resolveCreate();
    await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
  });

  it('traps Tab/Shift+Tab focus inside dialog, toggles aria-expanded on Inspire, and guards disconnected focus restore', () => {
    const opener = document.createElement('button');
    document.body.appendChild(opener);
    opener.focus();

    const { unmount } = render(
      <CreateThumbnail
        onClose={jest.fn()}
        onCreate={jest.fn()}
        projects={[{ id: 'proj-1', name: 'Test Project' }]}
      />
    );

    const dialog = screen.getByRole('dialog', { name: 'Create New Thumbnail' });
    const closeBtn = screen.getByRole('button', { name: 'Close modal' });
    const generateBtn = screen.getByRole('button', { name: /Generate 3 Bets/i });
    const promptInput = screen.getByLabelText(/Thumbnail Prompt/i);
    fireEvent.change(promptInput, { target: { value: 'Test prompt' } });

    // Shift+Tab from first tabbable (Close modal) wraps to last tabbable (Generate button)
    closeBtn.focus();
    fireEvent.keyDown(dialog, { key: 'Tab', shiftKey: true });
    expect(generateBtn).toHaveFocus();

    // Tab from last tabbable wraps back to first tabbable (Close modal)
    fireEvent.keyDown(dialog, { key: 'Tab' });
    expect(closeBtn).toHaveFocus();

    // Inspire toggle tracks aria-expanded
    const inspireBtn = screen.getByRole('button', { name: /Inspire/i });
    expect(inspireBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(inspireBtn);
    expect(inspireBtn).toHaveAttribute('aria-expanded', 'true');

    // Disconnecting opener before unmount does not throw or focus detached node
    const focusSpy = jest.spyOn(opener, 'focus');
    opener.remove();
    unmount();
    expect(focusSpy).not.toHaveBeenCalled();
  });

  it('shows inline role="alert" instead of calling window.alert when onCreate rejects', async () => {
    const alertSpy = jest.spyOn(window, 'alert').mockImplementation(() => {});
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const onCreate = jest.fn().mockRejectedValue(new Error('Network down'));

    try {
      render(
        <CreateThumbnail
          onClose={jest.fn()}
          onCreate={onCreate}
          projects={[{ id: 'proj-1', name: 'Test Project' }]}
        />
      );

      fireEvent.change(screen.getByLabelText(/Thumbnail Prompt/i), {
        target: { value: 'My thumbnail' },
      });
      fireEvent.click(screen.getByRole('button', { name: /Generate 3 Bets/i }));

      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(
          'Failed to create thumbnail. Please try again.'
        );
      });
      expect(alertSpy).not.toHaveBeenCalled();
    } finally {
      alertSpy.mockRestore();
      consoleSpy.mockRestore();
    }
  });

  it('applies explicit dark-mode high-contrast text classes instead of relying on dark: variants', () => {
    document.documentElement.classList.add('dark');
    try {
      render(
        <CreateThumbnail
          onClose={jest.fn()}
          onCreate={jest.fn()}
          projects={[{ id: 'proj-1', name: 'Test Project' }]}
        />
      );

      const helper = screen.getByText(/Paste a YouTube URL to auto-attach as Inspire/i).parentElement!;
      expect(helper).toHaveClass('text-gray-300');
      expect(helper).not.toHaveClass('text-gray-500');

      const footerNote = screen.getByText(/Planner included/i);
      expect(footerNote).toHaveClass('text-gray-300');
      expect(footerNote).not.toHaveClass('text-gray-500');

      const layeredSwitch = screen.getByRole('switch');
      expect(layeredSwitch).toHaveClass('text-indigo-100');
      expect(layeredSwitch).not.toHaveClass('text-indigo-700');

      const closeBtn = screen.getByRole('button', { name: 'Close modal' });
      expect(closeBtn).toHaveClass('text-gray-300');
      expect(closeBtn).not.toHaveClass('text-gray-500');

      fireEvent.click(screen.getByRole('button', { name: /Inspire/i }));
      const uploadLink = screen.getByRole('button', { name: /Or upload a reference image instead/i });
      expect(uploadLink).toHaveClass('text-indigo-300');
      expect(uploadLink).not.toHaveClass('text-indigo-600');
    } finally {
      document.documentElement.classList.remove('dark');
    }
  });
});
