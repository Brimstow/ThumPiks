import React, { useRef } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import { FloatingChatOverlay } from '../FloatingChatOverlay';

jest.mock('../ChatPanel', () => ({
  ChatPanel: ({ onToggleCollapse, onToggleDockMode, dockMode }: any) => (
    <div data-testid="mock-chat-panel" data-dock={dockMode}>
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
  onToggleDockMode = jest.fn(),
  onParentKeyDown = jest.fn(),
}: {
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
      <FloatingChatOverlay
        canvasContainerRef={ref}
        messages={[]}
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
  it('starts collapsed as a pill, expands on click, collapses on Escape without bubbling, and toggles dock mode', () => {
    const onToggleDockMode = jest.fn();
    const onParentKeyDown = jest.fn();
    render(
      <Wrapper
        onToggleDockMode={onToggleDockMode}
        onParentKeyDown={onParentKeyDown}
      />
    );

    // Collapsed by default
    expect(screen.queryByTestId('mock-chat-panel')).not.toBeInTheDocument();
    const openBtn = screen.getByRole('button', { name: /Open AI Chat/i });
    expect(openBtn).toBeInTheDocument();

    // Expand card
    fireEvent.click(openBtn);
    expect(screen.getByTestId('mock-chat-panel')).toHaveAttribute('data-dock', 'floating');

    // Dock button delegates to parent
    fireEvent.click(screen.getByRole('button', { name: 'Dock Chat' }));
    expect(onToggleDockMode).toHaveBeenCalledTimes(1);

    // Escape collapses card and stops propagation to window listeners (does not clear canvas selection)
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('mock-chat-panel')).not.toBeInTheDocument();
    expect(onParentKeyDown).not.toHaveBeenCalled();
  });
});
