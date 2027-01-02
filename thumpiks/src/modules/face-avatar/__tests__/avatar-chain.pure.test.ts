import {
  buildAvatarSlugMap,
  findBestGalleryExpressionPhoto,
  findMatchingSavedPhotoForModifiers,
  getExpressionDirective,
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

  it('parses and splices @Slug(...) case-insensitively and honors custom reference index', () => {
    const parsed = parseAvatarChainInPrompt(
      '@Kells(glasses) dramatic studio light',
      AVATARS
    );
    expect(parsed?.avatarId).toBe('av-1');
    expect(parsed?.avatarSlug).toBe('kells');
    expect(parsed?.modifiers).toEqual(['glasses']);

    const spliced = spliceAvatarChainForGeneration(
      '@Kells(glasses) dramatic studio light',
      parsed,
      'the person from Reference Image 2'
    );
    expect(spliced).toBe(
      'the person from Reference Image 2 dramatic studio light'
    );

    expect(
      spliceAvatarChainForGeneration('@Unknown(foo) kept prose', null)
    ).toBe('kept prose');
  });

  it('reserves generated slugs so Sam, Sam, Sam-2 never collide', () => {
    const mapped = buildAvatarSlugMap([
      { id: '1', name: 'Sam' },
      { id: '2', name: 'Sam' },
      { id: '3', name: 'Sam-2' },
    ]);
    expect(mapped.map(a => a.slug)).toEqual(['sam', 'sam-2', 'sam-2-2']);
  });

  it('requires exact full-match active variants and rejects Remove Glasses for glasses', () => {
    const photos = [
      {
        id: 'p-remove-glasses',
        rawUrl: 'https://res.cloudinary.com/demo/no-glasses.jpg',
        angle: 'front',
        expression: 'custom',
        isPrimary: false,
        sortOrder: 100,
        sourceType: 'photo_variant',
        pool: 'gallery',
        customLabel: 'Remove Glasses',
      },
      {
        id: 'p-clean-muted',
        rawUrl: 'https://res.cloudinary.com/demo/clean-muted.jpg',
        angle: 'front',
        expression: 'custom',
        isPrimary: false,
        sortOrder: 101,
        sourceType: 'photo_variant',
        pool: 'reference',
        isActiveReference: false,
        customLabel: 'Clean-Shaven',
      },
      {
        id: 'p-clean-active',
        rawUrl: 'https://res.cloudinary.com/demo/clean-active.jpg',
        angle: 'front',
        expression: 'custom',
        isPrimary: false,
        sortOrder: 102,
        sourceType: 'photo_variant',
        pool: 'gallery',
        customLabel: 'Clean-Shaven',
      },
    ];

    expect(findMatchingSavedPhotoForModifiers(photos, ['glasses'])).toBeNull();
    expect(findMatchingSavedPhotoForModifiers(photos, ['no-glasses'])).toEqual({
      photo: photos[0],
      matchKind: 'variant',
    });
    expect(
      findMatchingSavedPhotoForModifiers(photos, ['clean-shaven', 'glasses'])
    ).toBeNull();
    expect(
      findMatchingSavedPhotoForModifiers(photos, ['clean-shaven'])
    ).toEqual({
      photo: photos[2],
      matchKind: 'variant',
    });
  });

  it('emits expression directive when unsaved and reduces same-axis conflicts in resolveAvatarModifierOverrides', () => {
    const res = resolveAvatarModifierOverrides({}, [
      'clean-shaven',
      'full-beard',
      'shocked',
    ]);
    expect(res.effectiveTraits.keepFacialHair).toBe('auto');
    expect(res.expressionOverride).toBe('shocked');
    expect(
      res.modifierDirectives.some(d => d.toLowerCase().includes('full beard'))
    ).toBe(true);
    expect(
      res.modifierDirectives.some(d =>
        d.toLowerCase().includes('surprised expression')
      )
    ).toBe(true);
  });

  it('ranks gallery expression photos by baked first then newest createdAt and skips neutral/undefined', () => {
    const photos = [
      {
        id: 'p-neutral-gallery',
        rawUrl: 'https://res.cloudinary.com/demo/neutral.jpg',
        angle: 'front',
        expression: 'neutral',
        isPrimary: false,
        sortOrder: 0,
        sourceType: 'expression_pack',
        pool: 'gallery',
        createdAt: new Date('2027-01-02T05:00:00Z'),
      },
      {
        id: 'p-skep-old',
        rawUrl: 'https://res.cloudinary.com/demo/skep-old.jpg',
        angle: 'front',
        expression: 'skeptical',
        isPrimary: false,
        sortOrder: 1,
        sourceType: 'expression_pack',
        pool: 'gallery',
        createdAt: new Date('2027-01-01T01:00:00Z'),
      },
      {
        id: 'p-skep-new',
        rawUrl: 'https://res.cloudinary.com/demo/skep-new.jpg',
        angle: 'front',
        expression: 'skeptical',
        isPrimary: false,
        sortOrder: 2,
        sourceType: 'expression_pack',
        pool: 'gallery',
        createdAt: new Date('2027-01-02T01:00:00Z'),
      },
      {
        id: 'p-skep-empty',
        rawUrl: '   ',
        angle: 'front',
        expression: 'skeptical',
        isPrimary: false,
        sortOrder: 3,
        sourceType: 'expression_pack',
        pool: 'gallery',
        createdAt: new Date('2027-01-03T01:00:00Z'),
      },
      {
        id: 'p-skep-baked-older',
        rawUrl: 'https://res.cloudinary.com/demo/skep-baked-raw.jpg',
        bakedUrl: 'https://res.cloudinary.com/demo/skep-baked.jpg',
        angle: 'front',
        expression: 'skeptical',
        isPrimary: false,
        sortOrder: 4,
        sourceType: 'expression_pack',
        pool: 'gallery',
        createdAt: new Date('2026-12-30T01:00:00Z'),
      },
    ];

    expect(findBestGalleryExpressionPhoto(photos, undefined)).toBeNull();
    expect(findBestGalleryExpressionPhoto(photos, 'neutral')).toBeNull();
    expect(findBestGalleryExpressionPhoto(photos, 'custom')).toBeNull();
    expect(
      findBestGalleryExpressionPhoto(
        [
          {
            id: 'p-variant-skep',
            rawUrl: 'https://res.cloudinary.com/demo/variant.jpg',
            angle: 'front',
            expression: 'skeptical',
            isPrimary: false,
            sortOrder: 0,
            sourceType: 'photo_variant',
            pool: 'gallery',
            createdAt: new Date('2027-01-04T00:00:00Z'),
          },
        ],
        'skeptical'
      )
    ).toBeNull();
    expect(findBestGalleryExpressionPhoto(photos, 'skeptical')?.id).toBe(
      'p-skep-baked-older'
    );
    expect(
      findBestGalleryExpressionPhoto(
        photos.filter(p => p.id !== 'p-skep-baked-older'),
        'skeptical'
      )?.id
    ).toBe('p-skep-new');
    expect(getExpressionDirective('neutral')).toBeNull();
    expect(getExpressionDirective(undefined)).toBeNull();
    expect(getExpressionDirective('skeptical')).toContain('skeptical');
  });
});
