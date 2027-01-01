import React, { useRef, useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import type { FaceAvatarRecord } from '../../types';
import {
  AvatarPromptHelperBar,
  useAvatarPromptChain,
} from '../AvatarPromptHelperBar';

const AVATARS: FaceAvatarRecord[] = [
  {
    id: 'av-1',
    userId: 'u-1',
    name: 'kells',
    isDefault: true,
    framingPreset: '85mm_portrait',
    preserveTraitsJson: {},
    bakedRecipeJson: {},
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    photos: [],
  },
];

const Harness: React.FC<{ initial?: string }> = ({ initial = '' }) => {
  const [prompt, setPrompt] = useState(initial);
  const ref = useRef<HTMLTextAreaElement | null>(null);
  const chain = useAvatarPromptChain({
    prompt,
    setPrompt,
    avatars: AVATARS,
    textareaRef: ref,
  });

  return (
    <div>
      <textarea
        ref={ref}
        aria-label="Prompt"
        value={prompt}
        onChange={e => {
          setPrompt(e.target.value);
          chain.syncCaretFromTarget(e.target);
        }}
        onKeyDown={chain.handleKeyDown}
        onSelect={chain.handleSelectOrClick}
        onClick={chain.handleSelectOrClick}
        onCompositionStart={chain.handleCompositionStart}
        onCompositionEnd={chain.handleCompositionEnd}
        {...chain.textareaAriaProps}
      />
      <AvatarPromptHelperBar
        listboxId={chain.listboxId}
        isOpen={chain.isOpen}
        options={chain.options}
        activeIndex={chain.activeIndex}
        parsedChain={chain.parsedChain}
        defaultAvatarSlug={chain.defaultAvatarSlug}
        onApplyOption={chain.applyOption}
        onRemoveModifier={chain.removeModifier}
        onClearChain={chain.clearChain}
        onApplyTypoFix={chain.applyTypoFix}
        onHoverIndex={chain.setActiveIndex}
      />
    </div>
  );
};

describe('AvatarPromptHelperBar', () => {
  it('keeps native textarea without role=combobox and shows discoverability hint', () => {
    render(<Harness />);
    const ta = screen.getByLabelText('Prompt');
    expect(ta).not.toHaveAttribute('role', 'combobox');
    expect(ta).not.toHaveAttribute('aria-expanded');
    expect(screen.getByText(/@kells\(clean-shaven, glasses\)/)).toBeInTheDocument();
  });

  it('autocompletes @avatar via keyboard and offers parameter options inside parens', () => {
    render(<Harness />);
    const ta = screen.getByLabelText('Prompt') as HTMLTextAreaElement;

    fireEvent.change(ta, { target: { value: '@ke', selectionStart: 3 } });
    expect(screen.getByRole('option', { name: /@kells/i })).toBeInTheDocument();

    fireEvent.keyDown(ta, { key: 'Enter' });
    expect(ta.value).toBe('@kells()');
    expect(screen.getByRole('option', { name: /clean-shaven/i })).toBeInTheDocument();

    fireEvent.keyDown(ta, { key: 'Enter' });
    expect(ta.value).toBe('@kells(clean-shaven, )');
  });

  it('shows 1-click typo fix pill for glassess -> glasses', () => {
    render(<Harness initial="@kells(glassess) red hoodie" />);
    const fixBtn = screen.getByRole('button', {
      name: /Did you mean "glasses"\?/i,
    });
    fireEvent.click(fixBtn);
    expect((screen.getByLabelText('Prompt') as HTMLTextAreaElement).value).toBe(
      '@kells(glasses) red hoodie'
    );
  });

  it('allows Escape dismissal without clearing textarea content', () => {
    render(<Harness />);
    const ta = screen.getByLabelText('Prompt') as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: '@ke', selectionStart: 3 } });
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    fireEvent.keyDown(ta, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(ta.value).toBe('@ke');
  });
});
