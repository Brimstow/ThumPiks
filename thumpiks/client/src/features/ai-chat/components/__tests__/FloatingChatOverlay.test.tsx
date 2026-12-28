import React, { useRef } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import { FloatingChatOverlay } from '../FloatingChatOverlay';
import type { ChatMessage } from '../../types';

jest.mock('../ChatPanel', () => ({
  ChatPanel: ({ onToggleCollapse, onToggleDockMode, dockMode }: any) => (
    <div data-testid="mock-chat-panel" data-dock={dockMode}>
      <textarea aria-label="AI Chat prompt" />
      <button type="button" onClick={onToggleCollapse}>
        Collapse Chat
      </button>
      <button type="button" onClick={onToggleDockMode}>
        Dock Chat
      </button>
    </div>
  ),
}));

function Wrapper({
  messages = [],
  onToggleDockMode = jest.fn(),
  onParentKeyDown = jest.fn(),
}: {
  messages?: ChatMessage[];
  onToggleDockMode?: () => void;
  onParentKeyDown?: (e: KeyboardEvent) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    window.addEventListener('keydown', onParentKeyDown);
    return () => window.removeEventListener('keydown', onParentKeyDown);
  }, [onParentKeyDown]);

  return (
    <div ref={ref} style={{ width: 900, height: 600, position: 'relative' }}>
      <textarea data-testid="outside-textarea" />
      <FloatingChatOverlay
        canvasContainerRef={ref}
        messages={messages}
        isStreaming={false}
        onSend={jest.fn()}
        onStop={jest.fn()}
        onClear={jest.fn()}
        onToggleDockMode={onToggleDockMode}
      />
    </div>
  );
}

describe('FloatingChatOverlay', () => {
  it('starts collapsed as a pill, expands on click, collapses on Escape when focused inside, and toggles dock mode', () => {
    const onToggleDockMode = jest.fn();
    render(<Wrapper onToggleDockMode={onToggleDockMode} />);

    expect(screen.queryByTestId('mock-chat-panel')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Open AI Chat/i }));
    expect(screen.getByTestId('mock-chat-panel')).toHaveAttribute('data-dock', 'floating');

    // Dock button delegates to parent
    fireEvent.click(screen.getByRole('button', { name: 'Dock Chat' }));
    expect(onToggleDockMode).toHaveBeenCalledTimes(1);

    // Escape inside chat card collapses it cleanly
    fireEvent.keyDown(screen.getByRole('dialog', { name: 'AI Chat' }), { key: 'Escape' });
    expect(screen.queryByTestId('mock-chat-panel')).not.toBeInTheDocument();
  });

  it('yields Escape to editable fields outside the chat overlay', () => {
    const onParentKeyDown = jest.fn();
    render(<Wrapper onParentKeyDown={onParentKeyDown} />);

    fireEvent.click(screen.getByRole('button', { name: /Open AI Chat/i }));
    const outsideTextarea = screen.getByTestId('outside-textarea');
    outsideTextarea.focus();
    fireEvent.keyDown(outsideTextarea, { key: 'Escape' });

    // Chat must remain open and parent listener must still receive Escape
    expect(screen.getByTestId('mock-chat-panel')).toBeInTheDocument();
    expect(onParentKeyDown).toHaveBeenCalled();
  });

  it('clears unread assistant badge after opening and collapsing', () => {
    const msgs: ChatMessage[] = [
      { id: 'm1', role: 'assistant', content: 'Hi!', timestamp: 1 },
      { id: 'm2', role: 'assistant', content: 'Ready!', timestamp: 2 },
    ];
    render(<Wrapper messages={msgs} />);

    expect(screen.getByTestId('floating-chat-unread')).toHaveTextContent('2');
    fireEvent.click(screen.getByRole('button', { name: /Open AI Chat/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Chat' }));
    expect(screen.queryByTestId('floating-chat-unread')).not.toBeInTheDocument();
  });

  it('synchronously focuses chat input on open, restores focus to pill on Escape, and uses descriptive unread aria-label + STUDIO_Z_INDEX.FLOATING_CHAT', () => {
    const msgs: ChatMessage[] = [
      { id: 'm1', role: 'assistant', content: 'One!', timestamp: 1 },
    ];
    render(<Wrapper messages={msgs} />);

    const overlay = screen.getByTestId('floating-chat-overlay');
    expect(overlay).toHaveStyle({ zIndex: '240' });

    const pillBtn = screen.getByRole('button', {
      name: 'Open AI Chat (1 unread message)',
    });
    expect(screen.getByTestId('floating-chat-unread')).toHaveAttribute('aria-hidden', 'true');

    fireEvent.click(pillBtn);
    expect(screen.getByLabelText('AI Chat prompt')).toHaveFocus();

    fireEvent.keyDown(screen.getByRole('dialog', { name: 'AI Chat' }), { key: 'Escape' });
    expect(screen.getByRole('button', { name: 'Open AI Chat' })).toHaveFocus();
  });

  it('yields Escape to open .ai-command-bar modal', () => {
    render(<Wrapper />);
    fireEvent.click(screen.getByRole('button', { name: /Open AI Chat/i }));

    const cmdBar = document.createElement('div');
    cmdBar.className = 'ai-command-bar';
    document.body.appendChild(cmdBar);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('mock-chat-panel')).toBeInTheDocument();

    cmdBar.remove();
  });

  it('increments unread badge when an assistant message finishes streaming while collapsed, and clears on reopen', () => {
    const { rerender } = render(<Wrapper messages={[]} />);

    // Open chat
    fireEvent.click(screen.getByRole('button', { name: /Open AI Chat/i }));

    // Push empty streaming assistant message
    rerender(
      <Wrapper
        messages={[
          { id: 'a1', role: 'assistant', content: '', timestamp: 1, isStreaming: true },
        ]}
      />
    );

    // Collapse chat while still streaming — no unread badge yet
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Chat' }));
    expect(screen.queryByTestId('floating-chat-unread')).not.toBeInTheDocument();

    // Streaming completes while collapsed -> badge displays 1
    rerender(
      <Wrapper
        messages={[
          { id: 'a1', role: 'assistant', content: 'Done', timestamp: 1, isStreaming: false },
        ]}
      />
    );
    expect(screen.getByTestId('floating-chat-unread')).toHaveTextContent('1');
    expect(
      screen.getByRole('button', { name: 'Open AI Chat (1 unread message)' })
    ).toBeInTheDocument();

    // Reopen and collapse again -> badge cleared
    fireEvent.click(screen.getByRole('button', { name: /Open AI Chat/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Chat' }));
    expect(screen.queryByTestId('floating-chat-unread')).not.toBeInTheDocument();
  });
});
