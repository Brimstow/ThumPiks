import {
  buildAvatarSlugMap,
  findMatchingSavedPhotoForModifiers,
  levenshteinDistance,
  parseAvatarChainInPrompt,
  resolveAvatarModifierOverrides,
  spliceAvatarChainForGeneration,
  suggestModifierFix,
  toAvatarSlug,
} from '../avatar-chain.pure';

const AVATARS = [
  { id: 'av-1', name: 'kells' },
  { id: 'av-2', name: 'Main Host' },
  { id: 'av-3', name: 'Main Host' },
];

describe('avatar-chain.pure', () => {
  it('slugifies avatar names and deduplicates collisions', () => {
    expect(toAvatarSlug('Main Host')).toBe('main-host');
    const mapped = buildAvatarSlugMap(AVATARS);
    expect(mapped.map(a => a.slug)).toEqual([
      'kells',
      'main-host',
      'main-host-2',
    ]);
  });

  it('ignores email addresses and parses chained tokens while keeping scene prose intact', () => {
    expect(
      parseAvatarChainInPrompt('Contact host@gmail.com for collabs', AVATARS)
    ).toBeNull();

    const parsed = parseAvatarChainInPrompt(
      '@kells(clean-shaven, glasses, shocked) red hoodie zipped up',
      AVATARS
    );
    expect(parsed).not.toBeNull();
    expect(parsed?.avatarId).toBe('av-1');
    expect(parsed?.modifiers).toEqual(['clean-shaven', 'glasses', 'shocked']);
    expect(parsed?.expression).toBe('shocked');
    expect(parsed?.conflicts).toHaveLength(0);

    const spliced = spliceAvatarChainForGeneration(
      '@kells(clean-shaven, glasses, shocked) red hoodie zipped up',
      parsed
    );
    expect(spliced).toBe(
      'the person from Reference Image 1 red hoodie zipped up'
    );
    expect(spliced).not.toContain('@kells');
  });

  it('resolves same-axis conflicts procedurally (last-wins) and flags typos', () => {
    const parsed = parseAvatarChainInPrompt(
      '@kells(clean-shaven, full-beard, glassess)',
      AVATARS
    );
    expect(parsed?.modifiers).toEqual(['full-beard']);
    expect(parsed?.conflicts).toEqual([
      { axis: 'facialHair', overridden: 'clean-shaven', by: 'full-beard' },
    ]);
    expect(parsed?.unknownTokens).toEqual([
      { raw: 'glassess', suggestion: 'glasses' },
    ]);
    expect(levenshteinDistance('glassess', 'glasses')).toBe(1);
    expect(suggestModifierFix('glassess')).toBe('glasses');
  });

  it('strips unresolved stray @slug(...) syntax defensively', () => {
    const spliced = spliceAvatarChainForGeneration(
      '@unknown(clean-shaven) neon studio\nsecond line kept',
      null
    );
    expect(spliced).toBe('neon studio\nsecond line kept');
  });

  it('maps modifiers to temporary trait overrides and additive directives', () => {
    const res = resolveAvatarModifierOverrides(
      { keepFacialHair: 'keep', keepGlasses: 'auto' },
      ['clean-shaven', 'glasses', 'copper-hair', 'excited']
    );
    expect(res.effectiveTraits.keepFacialHair).toBe('remove');
    expect(res.effectiveTraits.keepGlasses).toBe('keep');
    expect(res.expressionOverride).toBe('excited');
    expect(res.hasAppearanceOverride).toBe(true);
    expect(res.modifierDirectives.some(d => d.includes('copper red'))).toBe(
      true
    );
  });

  it('matches saved photo_variant photos ahead of expression gallery shots', () => {
    const photos = [
      {
        id: 'p-ref',
        rawUrl: 'https://res.cloudinary.com/demo/raw.jpg',
        angle: 'front',
        expression: 'neutral',
        isPrimary: true,
        sortOrder: 0,
        sourceType: 'upload',
        pool: 'reference',
      },
      {
        id: 'p-expr',
        rawUrl: 'https://res.cloudinary.com/demo/shocked.jpg',
        angle: 'front',
        expression: 'shocked',
        isPrimary: false,
        sortOrder: 100,
        sourceType: 'expression_pack',
        pool: 'gallery',
      },
      {
        id: 'p-var',
        rawUrl: 'https://res.cloudinary.com/demo/clean.jpg',
        angle: 'front',
        expression: 'custom',
        isPrimary: false,
        sortOrder: 101,
        sourceType: 'photo_variant',
        pool: 'gallery',
        customLabel: 'Clean-Shaven',
      },
    ];

    expect(
      findMatchingSavedPhotoForModifiers(photos, ['clean-shaven', 'shocked'])
    ).toEqual({ photo: photos[2], matchKind: 'variant' });
    expect(findMatchingSavedPhotoForModifiers(photos, ['shocked'])).toEqual({
      photo: photos[1],
      matchKind: 'expression',
    });
  });
});
