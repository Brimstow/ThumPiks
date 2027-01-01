import {
  applyModifierSuggestionFix,
  buildAvatarSlugMap,
  detectActivePromptTrigger,
  parseAvatarChainInPrompt,
  patchPromptAvatarToken,
  removeAvatarTokenFromPrompt,
  toggleModifierExclusiveByAxis,
} from '../avatarChain';

const AVATARS = [
  { id: 'av-1', name: 'kells' },
  { id: 'av-2', name: 'Main Host' },
];

describe('avatarChain pure helpers', () => {
  it('detects avatar and param triggers without firing on email addresses', () => {
    expect(detectActivePromptTrigger('email me@gmail.com', 18)).toEqual({
      kind: 'idle',
    });
    expect(detectActivePromptTrigger('Hero @ke', 8)).toEqual({
      kind: 'avatar',
      query: 'ke',
      replaceStart: 5,
      replaceEnd: 8,
    });
    expect(
      detectActivePromptTrigger('@kells(clean-shaven, gla', 24)
    ).toEqual({
      kind: 'param',
      avatarSlug: 'kells',
      query: 'gla',
      usedModifiers: ['clean-shaven'],
      replaceStart: 21,
      replaceEnd: 24,
    });
  });

  it('surgically patches @slug(...) without disturbing surrounding scene prose', () => {
    const initial = '@kells(clean-shaven) red hoodie zipped up';
    const patched = patchPromptAvatarToken(
      initial,
      'kells',
      ['clean-shaven', 'glasses'],
      AVATARS
    );
    expect(patched.prompt).toBe(
      '@kells(clean-shaven, glasses) red hoodie zipped up'
    );
    expect(removeAvatarTokenFromPrompt(patched.prompt, AVATARS)).toBe(
      'red hoodie zipped up'
    );
  });

  it('prepends a chain when none exists yet', () => {
    const patched = patchPromptAvatarToken(
      'red hoodie zipped up',
      'kells',
      ['goatee'],
      AVATARS
    );
    expect(patched.prompt).toBe('@kells(goatee) red hoodie zipped up');
  });

  it('flags typos and applies 1-click fixes in place', () => {
    const prompt = '@kells(glassess) neon studio';
    const parsed = parseAvatarChainInPrompt(prompt, AVATARS);
    expect(parsed?.unknownTokens[0]?.suggestion).toBe('glasses');
    const fixed = applyModifierSuggestionFix(prompt, parsed!.unknownTokens[0]!);
    expect(fixed?.prompt).toBe('@kells(glasses) neon studio');
  });

  it('handles capitalized @Kells(glasses), unique Sam slugs, unmatched replacement, and per-axis toggling', () => {
    const parsed = parseAvatarChainInPrompt('@Kells(glasses) neon', AVATARS);
    expect(parsed?.avatarId).toBe('av-1');
    expect(parsed?.modifiers).toEqual(['glasses']);

    expect(
      detectActivePromptTrigger('@Kells(gla', 10)
    ).toMatchObject({ kind: 'param', avatarSlug: 'kells', query: 'gla' });

    const mapped = buildAvatarSlugMap([
      { id: '1', name: 'Sam' },
      { id: '2', name: 'Sam' },
      { id: '3', name: 'Sam-2' },
    ]);
    expect(mapped.map(a => a.slug)).toEqual(['sam', 'sam-2', 'sam-2-2']);

    const replaced = patchPromptAvatarToken(
      '@typo(glasses) red hoodie',
      'kells',
      ['clean-shaven'],
      AVATARS
    );
    expect(replaced.prompt).toBe('@kells(clean-shaven) red hoodie');

    expect(
      toggleModifierExclusiveByAxis(['clean-shaven', 'glasses'], 'full-beard')
    ).toEqual(['glasses', 'full-beard']);
    expect(
      toggleModifierExclusiveByAxis(['glasses', 'full-beard'], 'full-beard')
    ).toEqual(['glasses']);
  });
});
