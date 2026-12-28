import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { TooltipProvider } from '@radix-ui/react-tooltip';
import '@testing-library/jest-dom';
import { ChatPanel } from '../ChatPanel';
import type { ChatMessage } from '../../types';

function renderChatPanel(props: React.ComponentProps<typeof ChatPanel>) {
  return render(
    <TooltipProvider>
      <ChatPanel {...props} />
    </TooltipProvider>
  );
}

describe('ChatPanel WCAG 2.1 AA accessibility', () => {
  const originalScrollIntoView = Element.prototype.scrollIntoView;

  beforeAll(() => {
    Element.prototype.scrollIntoView = jest.fn();
  });

  afterAll(() => {
    Element.prototype.scrollIntoView = originalScrollIntoView;
  });

  it('renders an icon-only drag handle button sibling to a non-interactive title drag zone', () => {
    const onPointerDown = jest.fn();
    const onKeyDown = jest.fn();
    const dragHandleProps: React.HTMLAttributes<HTMLElement> = {
      onPointerDown,
      onKeyDown,
    };
    const messages: ChatMessage[] = [
      { id: 'm1', role: 'assistant', content: 'Hello!', timestamp: 1 },
    ];

    const { container } = renderChatPanel({
      messages,
      isStreaming: false,
      onSend: jest.fn(),
      onStop: jest.fn(),
      onClear: jest.fn(),
      isCollapsed: false,
      onToggleCollapse: jest.fn(),
      onUpload: jest.fn(),
      dockMode: 'floating',
      onToggleDockMode: jest.fn(),
      dragHandleProps,
    });

    const gripBtn = screen.getByRole('button', {
      name: 'Move AI Chat window (double-click or press Home to reset position)',
    });
    expect(gripBtn).toHaveAttribute('type', 'button');
    expect(gripBtn.textContent?.trim()).toBe('');
    expect(gripBtn.querySelector('button')).toBeNull();

    // Home key on grip button invokes dragHandleProps.onKeyDown
    fireEvent.keyDown(gripBtn, { key: 'Home' });
    expect(onKeyDown).toHaveBeenCalledTimes(1);

    // Title drag zone is plain non-interactive sibling and still accepts pointer dragging
    const dragZone = container.querySelector('.chat-section__drag-zone') as HTMLElement;
    expect(dragZone).toBeInTheDocument();
    expect(dragZone).not.toHaveAttribute('role');
    expect(dragZone).not.toHaveAttribute('tabindex');
    fireEvent.pointerDown(dragZone);
    expect(onPointerDown).toHaveBeenCalledTimes(1);

    // Key events on non-interactive drag zone must NOT fire dragHandleProps.onKeyDown
    fireEvent.keyDown(dragZone, { key: 'Home' });
    expect(onKeyDown).toHaveBeenCalledTimes(1);

    // Action buttons remain separate siblings
    expect(screen.getByRole('button', { name: 'Dock AI Chat to sidebar' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear conversation' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Collapse chat' })).toBeInTheDocument();
  });

  it('exposes messages container as an accessible polite log and labels ChatInput fields', () => {
    renderChatPanel({
      messages: [],
      isStreaming: false,
      onSend: jest.fn(),
      onStop: jest.fn(),
      onClear: jest.fn(),
      isCollapsed: false,
      onToggleCollapse: jest.fn(),
      onUpload: jest.fn(),
    });

    const log = screen.getByRole('log', { name: 'AI Chat messages' });
    expect(log).toHaveAttribute('aria-live', 'off');
    expect(log).toHaveAttribute('aria-busy', 'false');
    expect(log).not.toHaveAttribute('aria-relevant');

    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
    expect(status).toHaveAttribute('aria-atomic', 'true');
    expect(status).toHaveClass('sr-only');

    expect(screen.getByLabelText('AI Chat prompt')).toBeInTheDocument();
    const fileInput = screen.getByLabelText('Upload image for AI Chat');
    expect(fileInput).toHaveAttribute('tabindex', '-1');
  });

  it('announces streaming start once and final reply once instead of per-token updates', () => {
    const baseProps: Omit<React.ComponentProps<typeof ChatPanel>, 'messages' | 'isStreaming'> = {
      onSend: jest.fn(),
      onStop: jest.fn(),
      onClear: jest.fn(),
      isCollapsed: false,
      onToggleCollapse: jest.fn(),
    };

    const { rerender } = renderChatPanel({ ...baseProps, messages: [], isStreaming: false });
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('');

    // Streaming begins -> announces responding
    rerender(
      <TooltipProvider>
        <ChatPanel
          {...baseProps}
          isStreaming={true}
          messages={[{ id: 'a1', role: 'assistant', content: 'Hel', timestamp: 1, isStreaming: true }]}
        />
      </TooltipProvider>
    );
    expect(screen.getByRole('log', { name: 'AI Chat messages' })).toHaveAttribute('aria-busy', 'true');
    expect(status).toHaveTextContent('Assistant is responding');

    // Intermediate token updates while still streaming -> announcement unchanged
    rerender(
      <TooltipProvider>
        <ChatPanel
          {...baseProps}
          isStreaming={true}
          messages={[{ id: 'a1', role: 'assistant', content: 'Hello world', timestamp: 1, isStreaming: true }]}
        />
      </TooltipProvider>
    );
    expect(status).toHaveTextContent('Assistant is responding');

    // Streaming ends -> announces final reply (capped at 300 chars)
    const longReply = 'A'.repeat(350);
    rerender(
      <TooltipProvider>
        <ChatPanel
          {...baseProps}
          isStreaming={false}
          messages={[{ id: 'a1', role: 'assistant', content: longReply, timestamp: 1, isStreaming: false }]}
        />
      </TooltipProvider>
    );
    expect(screen.getByRole('log', { name: 'AI Chat messages' })).toHaveAttribute('aria-busy', 'false');
    expect(status).toHaveTextContent(`Assistant replied: ${'A'.repeat(300)}`);

    // Second streaming cycle with empty assistant message -> "Response complete"
    rerender(
      <TooltipProvider>
        <ChatPanel {...baseProps} isStreaming={true} messages={[]} />
      </TooltipProvider>
    );
    expect(status).toHaveTextContent('Assistant is responding');

    rerender(
      <TooltipProvider>
        <ChatPanel
          {...baseProps}
          isStreaming={false}
          messages={[{ id: 'a2', role: 'assistant', content: '   ', timestamp: 2, isStreaming: false }]}
        />
      </TooltipProvider>
    );
    expect(status).toHaveTextContent('Response complete');
  });

  it('keeps the polite status live region mounted across collapsed/expanded toggles', () => {
    const baseProps: Omit<React.ComponentProps<typeof ChatPanel>, 'isCollapsed'> = {
      messages: [],
      isStreaming: false,
      onSend: jest.fn(),
      onStop: jest.fn(),
      onClear: jest.fn(),
      onToggleCollapse: jest.fn(),
    };

    const { rerender } = renderChatPanel({ ...baseProps, isCollapsed: true });
    const statusCollapsed = screen.getByRole('status');
    expect(statusCollapsed).toHaveAttribute('aria-live', 'polite');

    rerender(
      <TooltipProvider>
        <ChatPanel {...baseProps} isCollapsed={false} />
      </TooltipProvider>
    );
    expect(screen.getByRole('status')).toBe(statusCollapsed);
  });

  it('preserves hook order when toggling isCollapsed true -> false -> true with dragHandleProps', () => {
    const dragHandleProps: React.HTMLAttributes<HTMLElement> = {
      onPointerDown: jest.fn(),
      onKeyDown: jest.fn(),
    };
    const baseProps: Omit<React.ComponentProps<typeof ChatPanel>, 'isCollapsed'> = {
      messages: [{ id: 'm1', role: 'assistant', content: 'Hello!', timestamp: 1 }],
      isStreaming: false,
      onSend: jest.fn(),
      onStop: jest.fn(),
      onClear: jest.fn(),
      onToggleCollapse: jest.fn(),
      dockMode: 'docked',
      dragHandleProps,
    };

    const { rerender } = renderChatPanel({ ...baseProps, isCollapsed: true });
    expect(screen.getByRole('button', { name: /AI Chat/i })).toBeInTheDocument();

    rerender(
      <TooltipProvider>
        <ChatPanel {...baseProps} isCollapsed={false} />
      </TooltipProvider>
    );
    expect(screen.getByRole('log', { name: 'AI Chat messages' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Collapse chat' })).toBeInTheDocument();

    rerender(
      <TooltipProvider>
        <ChatPanel {...baseProps} isCollapsed={true} />
      </TooltipProvider>
    );
    expect(screen.getByRole('button', { name: /AI Chat/i })).toBeInTheDocument();
  });

  it('preserves hook order when toggling isCollapsed false -> true -> false with dragHandleProps', () => {
    const dragHandleProps: React.HTMLAttributes<HTMLElement> = {
      onPointerDown: jest.fn(),
      onKeyDown: jest.fn(),
    };
    const baseProps: Omit<React.ComponentProps<typeof ChatPanel>, 'isCollapsed'> = {
      messages: [{ id: 'm1', role: 'assistant', content: 'Ready!', timestamp: 1 }],
      isStreaming: false,
      onSend: jest.fn(),
      onStop: jest.fn(),
      onClear: jest.fn(),
      onToggleCollapse: jest.fn(),
      dockMode: 'docked',
      dragHandleProps,
    };

    const { rerender } = renderChatPanel({ ...baseProps, isCollapsed: false });
    expect(screen.getByRole('log', { name: 'AI Chat messages' })).toBeInTheDocument();

    rerender(
      <TooltipProvider>
        <ChatPanel {...baseProps} isCollapsed={true} />
      </TooltipProvider>
    );
    expect(screen.getByRole('button', { name: /AI Chat/i })).toBeInTheDocument();

    rerender(
      <TooltipProvider>
        <ChatPanel {...baseProps} isCollapsed={false} />
      </TooltipProvider>
    );
    expect(screen.getByRole('log', { name: 'AI Chat messages' })).toBeInTheDocument();
    expect(
      screen.getByRole('button', {
        name: 'Move AI Chat window (double-click or press Home to reset position)',
      })
    ).toBeInTheDocument();
  });
});
