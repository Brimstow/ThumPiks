import {
  extractFallbackHeadline,
  planThumbnailBets,
  sanitizePlannerFallbackReason,
  supportsCustomTemperature,
} from '../thumbnail-planner.service';

describe('thumbnail-planner.service', () => {
  it('returns 3 distinct click bets with orthogonal lanes, text-free directive, and vision inspire support', async () => {
    let capturedBody: Record<string, unknown> = {};
    const mockFetch = jest.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}'));
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    bets: [
                      {
                        textLane: 'left-third',
                        archetype: 'emotion-reaction',
                        headline: 'STOP CODING',
                        textPreset: 'beast',
                        palette: {
                          primary: '#FACC15',
                          accent: '#EF4444',
                          scrimColor: '#090B10',
                        },
                        scenePrompt:
                          'Dramatic close-up developer looking shocked beside warm desk lamp on right side.',
                      },
                      {
                        // Duplicate lane intentionally — enforceOrthogonality must separate it
                        textLane: 'left-third',
                        archetype: 'proof-closeup',
                        headline: '10X FASTER',
                        textPreset: 'neon',
                        palette: {
                          primary: '#A3E635',
                          accent: '#38BDF8',
                          scrimColor: '#070B12',
                        },
                        scenePrompt:
                          'Macro glowing mechanical switch exploding with crisp sparks against dark studio backdrop.',
                      },
                      {
                        textLane: 'top-band',
                        archetype: 'versus-contrast',
                        headline: 'OLD VS NEW',
                        textPreset: 'fire',
                        palette: {
                          primary: '#FFFFFF',
                          accent: '#F97316',
                          scrimColor: '#0B0D12',
                        },
                        scenePrompt:
                          'Split diagonal scene contrasting rusty tangled cables on left with clean sunlit desk on right.',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
    ) as unknown as typeof fetch;

    const result = await planThumbnailBets({
      prompt: 'Why AI agents changed coding workflows',
      style: 'bold',
      variants: 3,
      hasFaceRefs: true,
      faceRefCount: 2,
      inspireImageDataUri: 'data:image/jpeg;base64,/9j/4AAQ',
      openRouterApiKey: 'test-key',
      fetchImpl: mockFetch,
    });

    expect(result.plannerFallback).toBe(false);
    expect(result.bets).toHaveLength(3);
    // Distinct lanes guaranteed
    expect(new Set(result.bets.map(b => b.textLane)).size).toBe(3);
    // Text-free + identity lock sandwich enforced
    for (const bet of result.bets) {
      expect(bet.scenePrompt).toMatch(/No text/i);
      expect(bet.scenePrompt).toMatch(/IDENTITY LOCK/i);
      expect(bet.scenePrompt).toContain('image 1, image 2');
    }
    // Strict json_schema + require_parameters enabled
    expect(
      (capturedBody.provider as { require_parameters?: boolean })
        ?.require_parameters
    ).toBe(true);
    expect((capturedBody.response_format as { type?: string })?.type).toBe(
      'json_schema'
    );
  });

  it('retries once on invalid JSON and falls back cleanly with plannerFallback=true', async () => {
    const mockFetch = jest.fn(
      async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: 'not json' } }] }),
          {
            status: 200,
          }
        )
    ) as unknown as typeof fetch;

    const result = await planThumbnailBets({
      prompt: 'Database outage postmortem video',
      style: 'dramatic',
      variants: 3,
      headlineOverride: 'SITE DOWN',
      openRouterApiKey: 'test-key',
      fetchImpl: mockFetch,
    });

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(result.plannerFallback).toBe(true);
    expect(result.fallbackReason).toBe('invalid_json');
    expect(result.bets).toHaveLength(3);
    expect(new Set(result.bets.map(b => b.textLane)).size).toBe(3);
    expect(result.bets.every(b => b.headline === 'SITE DOWN')).toBe(true);
  });

  it('pads short planner responses to requested variant count with plannerFallback=true and preserves 61-80 char headline overrides', async () => {
    const longHeadline = 'A'.repeat(74);
    const mockFetch = jest.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    bets: [
                      {
                        textLane: 'left-third',
                        archetype: 'emotion-reaction',
                        headline: 'SHORT',
                        textPreset: 'beast',
                        palette: {
                          primary: '#FACC15',
                          accent: '#EF4444',
                          scrimColor: '#090B10',
                        },
                        scenePrompt:
                          'Dramatic studio portrait with moody warm rim light and dark left space.',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200 }
        )
    ) as unknown as typeof fetch;

    const result = await planThumbnailBets({
      prompt: 'Deep dive on latency budgets',
      style: 'bold',
      variants: 3,
      headlineOverride: longHeadline,
      openRouterApiKey: 'test-key',
      fetchImpl: mockFetch,
    });

    expect(result.plannerFallback).toBe(true);
    expect(result.fallbackReason).toBe('short_planner_response');
    expect(result.bets).toHaveLength(3);
    expect(new Set(result.bets.map(b => b.textLane)).size).toBe(3);
    expect(result.bets.every(b => b.headline === longHeadline)).toBe(true);
  });

  it('defaults text planner to openai/gpt-4.1-mini with temperature and omits temperature on reasoning models', async () => {
    const prevEnv = process.env.OPENROUTER_MODEL_PLANNER;
    const bodies: Array<Record<string, unknown>> = [];
    const okFetch = jest.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')));
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    bets: [
                      {
                        textLane: 'left-third',
                        archetype: 'emotion-reaction',
                        headline: 'REPLACED?',
                        textPreset: 'beast',
                        palette: {
                          primary: '#FACC15',
                          accent: '#EF4444',
                          scrimColor: '#090B10',
                        },
                        scenePrompt:
                          'Focused developer on right side with moody lighting and dark left space.',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
    ) as unknown as typeof fetch;

    try {
      delete process.env.OPENROUTER_MODEL_PLANNER;
      const defaultRes = await planThumbnailBets({
        prompt: 'Will AI replace devs?',
        style: 'bold',
        variants: 1,
        hasFaceRefs: true,
        hasScreenshot: true,
        openRouterApiKey: 'test-key',
        fetchImpl: okFetch,
      });
      expect(defaultRes.plannerFallback).toBe(false);
      expect(defaultRes.plannerModel).toBe('openai/gpt-4.1-mini');
      expect(bodies[0]?.model).toBe('openai/gpt-4.1-mini');
      expect(typeof bodies[0]?.temperature).toBe('number');
      // Identity background-discard & fake-monitor ban enforced
      expect(defaultRes.bets[0]?.scenePrompt).toMatch(/discard/i);
      expect(defaultRes.bets[0]?.scenePrompt).toMatch(/monitor/i);
      // defaultAssetSlotForLane keeps screenshot inside non-subject left column
      expect(defaultRes.bets[0]?.assetSlot?.x).toBeLessThan(0.1);
      expect(defaultRes.bets[0]?.assetSlot?.y).toBeGreaterThanOrEqual(0.45);

      process.env.OPENROUTER_MODEL_PLANNER = 'openai/gpt-5-nano';
      const gpt5Res = await planThumbnailBets({
        prompt: 'Will AI replace devs?',
        style: 'bold',
        variants: 1,
        openRouterApiKey: 'test-key',
        fetchImpl: okFetch,
      });
      expect(gpt5Res.plannerFallback).toBe(false);
      expect('temperature' in (bodies[1] ?? {})).toBe(false);
      expect(supportsCustomTemperature('openai/gpt-5-nano')).toBe(false);
      expect(supportsCustomTemperature('openai/o3-mini')).toBe(false);
      expect(supportsCustomTemperature('openai/gpt-4.1-mini')).toBe(true);
    } finally {
      if (prevEnv === undefined) {
        delete process.env.OPENROUTER_MODEL_PLANNER;
      } else {
        process.env.OPENROUTER_MODEL_PLANNER = prevEnv;
      }
    }
  });

  it('handles HTTP 200 OpenRouter error payloads and sanitizes fallbackReason', async () => {
    const mockFetch = jest.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: { message: 'upstream exploded secret-xyz' },
          }),
          { status: 200 }
        )
    ) as unknown as typeof fetch;

    const result = await planThumbnailBets({
      prompt: 'Debugging flaky builds',
      style: 'bold',
      variants: 2,
      openRouterApiKey: 'test-key',
      fetchImpl: mockFetch,
    });
    expect(result.plannerFallback).toBe(true);
    expect(result.fallbackReason).toBe('provider_error');
    expect(sanitizePlannerFallbackReason('http_503')).toBe('http_5xx');
    expect(sanitizePlannerFallbackReason('secret stack trace')).toBe(
      'planner_error'
    );
  });

  it('never scrapes meta-prompt words in extractFallbackHeadline and prefers ALL-CAPS hooks', () => {
    const dogfoodPrompt =
      'YouTube dev creator thumbnail for a video where 3 developers test whether AI will actually replace programmers. Show this real developer reacting with grounded skepticism and confidence (not cartoon shock) alongside the real code-review diff showing an AI race-condition bug caught by a human. Punchy 1-3 word tension hook like REPLACED? or NOT SO FAST. Committed high-contrast palette (deep dark background, bright yellow or red or white punch accents). Raw authentic YouTube tech-creator energy, zero sci-fi space, zero floating holograms, zero SaaS icon boxes, clear bottom-right corner.';

    const h0 = extractFallbackHeadline(dogfoodPrompt, 0);
    const h1 = extractFallbackHeadline(dogfoodPrompt, 1);
    expect(h0).not.toContain('YOUTUBE');
    expect(h0).not.toContain('THUMBNAIL');
    expect(h0).not.toContain('CREATOR');
    expect([h0, h1]).toContain('REPLACED?');
    expect([h0, h1]).toContain('NOT SO FAST');
    expect(h0).not.toBe(h1);

    // Contractions/possessives must NOT trigger single-quote hook extraction
    const contractionPrompt =
      "Why you don't know if AI's code review actually catches REPLACED? bugs";
    expect(extractFallbackHeadline(contractionPrompt, 0)).toBe('REPLACED?');
    // Single extracted hook varies across variantIndex > 0
    const v0 = extractFallbackHeadline(contractionPrompt, 0);
    const v1 = extractFallbackHeadline(contractionPrompt, 1);
    expect(v0).toBe('REPLACED?');
    expect(v1).not.toBe(v0);

    // sanitizePlannerFallbackReason rejects non-4xx/5xx numeric codes
    expect(sanitizePlannerFallbackReason('http_999')).toBe('planner_error');
    expect(sanitizePlannerFallbackReason('http_302')).toBe('planner_error');
    expect(sanitizePlannerFallbackReason('http_403')).toBe('http_403');

    // Acronym/number pairs and negative directives must NOT become fallback hooks
    const noisyPrompt = 'Build an AI API with 4K HDR preview, NO TEXT, NO LOGO';
    const nh = extractFallbackHeadline(noisyPrompt, 0);
    expect(nh).not.toBe('AI API');
    expect(nh).not.toBe('4K HDR');
    expect(nh).not.toBe('NO TEXT');
    expect(nh).not.toBe('NO LOGO');

    // 4 fallback variants on a prompt with 2 hooks produce 4 distinct headlines
    const twoHooks = [0, 1, 2, 3].map(i =>
      extractFallbackHeadline(dogfoodPrompt, i)
    );
    expect(new Set(twoHooks).size).toBe(4);
  });

  it('places defaultAssetSlotForLane inside the non-subject lane for all 4 lanes', async () => {
    const mockFetch = jest.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    bets: [
                      {
                        textLane: 'left-third',
                        archetype: 'emotion-reaction',
                        headline: 'A',
                        textPreset: 'beast',
                        palette: {
                          primary: '#FACC15',
                          accent: '#EF4444',
                          scrimColor: '#090B10',
                        },
                        scenePrompt:
                          'Portrait right side. No text, no watermark.',
                      },
                      {
                        textLane: 'right-third',
                        archetype: 'proof-closeup',
                        headline: 'B',
                        textPreset: 'fire',
                        palette: {
                          primary: '#FFFFFF',
                          accent: '#F97316',
                          scrimColor: '#0B0D12',
                        },
                        scenePrompt:
                          'Portrait left side. No text, no watermark.',
                      },
                      {
                        textLane: 'top-band',
                        archetype: 'versus-contrast',
                        headline: 'C',
                        textPreset: 'neon',
                        palette: {
                          primary: '#38BDF8',
                          accent: '#A3E635',
                          scrimColor: '#070B12',
                        },
                        scenePrompt:
                          'Action lower two-thirds. No text, no watermark.',
                      },
                      {
                        textLane: 'bottom-band',
                        archetype: 'metaphor-scene',
                        headline: 'D',
                        textPreset: 'clean',
                        palette: {
                          primary: '#FFFFFF',
                          accent: '#E11D48',
                          scrimColor: '#0A0A0F',
                        },
                        scenePrompt:
                          'Action upper two-thirds. No text, no watermark.',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200 }
        )
    ) as unknown as typeof fetch;

    const res = await planThumbnailBets({
      prompt: 'Test all lanes',
      style: 'bold',
      variants: 4,
      hasScreenshot: true,
      openRouterApiKey: 'test-key',
      fetchImpl: mockFetch,
    });
    const byLane = Object.fromEntries(
      res.bets.map(b => [b.textLane, b.assetSlot!])
    );
    expect(byLane['left-third']!.x).toBeLessThan(0.1);
    expect(byLane['right-third']!.x).toBeGreaterThan(0.5);
    expect(byLane['top-band']!.y).toBeGreaterThan(0.5);
    expect(byLane['bottom-band']!.y).toBeLessThan(0.1);
  });

  it('describes explicit bright-fill and dark-scrim palette roles in schema/system prompt and bans abstract code bars/glowing icons for screenshots', async () => {
    let capturedBody: {
      messages?: Array<{ role: string; content: string }>;
      response_format?: {
        json_schema?: {
          schema?: {
            properties?: {
              bets?: {
                items?: {
                  properties?: {
                    palette?: {
                      properties?: Record<string, { description?: string }>;
                    };
                  };
                };
              };
            };
          };
        };
      };
    } | null = null;

    const mockFetch = jest.fn(async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  bets: [
                    {
                      textLane: 'left-third',
                      archetype: 'emotion-reaction',
                      headline: 'NOT SO FAST',
                      textPreset: 'beast',
                      palette: {
                        primary: '#FACC15',
                        accent: '#EF4444',
                        scrimColor: '#090B10',
                      },
                      scenePrompt:
                        'Dark clean studio background with negative space left. No text, no watermark.',
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const res = await planThumbnailBets({
      prompt: 'Developer reacts to AI diff',
      style: 'bold',
      variants: 1,
      hasScreenshot: true,
      openRouterApiKey: 'test-key',
      fetchImpl: mockFetch,
    });

    const paletteProps =
      capturedBody!.response_format?.json_schema?.schema?.properties?.bets
        ?.items?.properties?.palette?.properties;
    expect(paletteProps?.primary?.description).toMatch(/bright/i);
    expect(paletteProps?.primary?.description).toMatch(/never dark/i);
    expect(paletteProps?.accent?.description).toBeTruthy();
    expect(paletteProps?.scrimColor?.description).toMatch(/dark/i);
    expect(paletteProps?.scrimColor?.description).toMatch(/0\.06/);

    const systemContent =
      capturedBody!.messages?.find(m => m.role === 'system')?.content ?? '';
    expect(systemContent).toMatch(/palette\.primary MUST be a BRIGHT/i);
    expect(systemContent).toMatch(/palette\.scrimColor MUST be a very dark/i);
    expect(systemContent).toMatch(/abstract code-bar diagrams/i);
    expect(systemContent).toMatch(/glowing AI\/atom\/neural icons/i);

    const scene = res.bets[0]!.scenePrompt;
    expect(scene).toMatch(/abstract code bars/i);
    expect(scene).toMatch(/glowing AI\/atom icons/i);
  });

  it('requests strict-mode typographyDna with all 7 required fields and injects varied defaults on fallback', async () => {
    let capturedBody: {
      messages?: Array<{ role: string; content: string }>;
      response_format?: {
        json_schema?: {
          schema?: {
            properties?: {
              bets?: {
                items?: {
                  required?: string[];
                  properties?: {
                    typographyDna?: {
                      required?: string[];
                      additionalProperties?: boolean;
                      properties?: Record<string, unknown>;
                    };
                  };
                };
              };
            };
          };
        };
      };
    } | null = null;

    const mockFetch = jest.fn(async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(JSON.stringify({ error: 'down' }), { status: 500 });
    }) as unknown as typeof fetch;

    const res = await planThumbnailBets({
      prompt: 'Developer reacts to AI diff',
      style: 'bold',
      variants: 3,
      inspireImageDataUri: 'data:image/png;base64,iVBORw0KGgo=',
      openRouterApiKey: 'test-key',
      fetchImpl: mockFetch,
    });

    const typoSchema =
      capturedBody!.response_format?.json_schema?.schema?.properties?.bets
        ?.items?.properties?.typographyDna;
    expect(typoSchema?.additionalProperties).toBe(false);
    expect(typoSchema?.required).toEqual([
      'emphasisStrategy',
      'emphasisWord',
      'scaleBoost',
      'tilt',
      'shadowStyle',
      'strokeWeight',
      'italic',
      'fillStyle',
      'strokeStyle',
      'caseStyle',
      'textDepth',
      'fontFamily',
      'accentDecoration',
      'subBadgeStyle',
      'frameStyle',
      'theme',
    ]);
    expect(
      capturedBody!.response_format?.json_schema?.schema?.properties?.bets
        ?.items?.required
    ).toEqual(expect.arrayContaining(['typographyDna', 'subBadge']));

    const systemContent =
      capturedBody!.messages?.find(m => m.role === 'system')?.content ?? '';
    expect(systemContent).toMatch(/Extract Typography DNA/i);
    expect(systemContent).toMatch(/line-split/i);
    expect(systemContent).toMatch(/extrude-3d/i);
    expect(systemContent).toMatch(/white-sticker/i);
    expect(systemContent).toMatch(/pitch-black obsidian/i);
    expect(systemContent).toMatch(
      /strictly grounded in facts from the user prompt/i
    );
    expect(systemContent).not.toContain('3 DEVS · 1 AI BUG');
    expect(systemContent).not.toContain('78 of 100 words wrong');

    expect(res.plannerFallback).toBe(true);
    const strategies = res.bets.map(b => b.typographyDna?.emphasisStrategy);
    expect(strategies).toContain('line-split');
    expect(strategies).toContain('weight-hierarchy');
    expect(res.bets.map(b => b.typographyDna?.fillStyle)).toContain(
      'gold-gradient'
    );
    expect(res.bets.map(b => b.typographyDna?.caseStyle)).toContain('mixed');
  });

  it('accepts backward-compatible 7-field typographyDna without fillStyle or subBadge', async () => {
    const mockFetch = jest.fn(
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    bets: [
                      {
                        textLane: 'left-third',
                        archetype: 'emotion-reaction',
                        headline: 'LEGACY OK',
                        textPreset: 'beast',
                        palette: {
                          primary: '#FFFFFF',
                          accent: '#FACC15',
                          scrimColor: '#05070B',
                        },
                        typographyDna: {
                          emphasisStrategy: 'accent-word-color',
                          emphasisWord: 'OK',
                          scaleBoost: 'punch-boost',
                          tilt: 'none',
                          shadowStyle: 'soft-lift',
                          strokeWeight: 'thin',
                          italic: false,
                        },
                        scenePrompt:
                          'Pitch-black left void with glowing red rim light behind subject on right. No text, no watermark.',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200 }
        )
    ) as unknown as typeof fetch;

    const res = await planThumbnailBets({
      prompt: 'Backward compatibility test',
      style: 'bold',
      variants: 1,
      openRouterApiKey: 'test-key',
      fetchImpl: mockFetch,
    });
    expect(res.plannerFallback).toBe(false);
    expect(res.bets[0]?.typographyDna?.fillStyle).toBe('solid');
    expect(res.bets[0]?.typographyDna?.textDepth).toBe('front');
    expect(res.bets[0]?.subBadge).toBeUndefined();
  });

  it('supports textDepth behind-subject and appends depth framing cue before TEXT_FREE_DIRECTIVE', async () => {
    let capturedSystemPrompt = '';
    const mockFetch = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      capturedSystemPrompt = body.messages?.[0]?.content ?? '';
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  bets: [
                    {
                      textLane: 'top-band',
                      archetype: 'emotion-reaction',
                      headline: 'AI BROKE IT',
                      subBadge: '',
                      textPreset: 'beast',
                      palette: {
                        primary: '#FFFFFF',
                        accent: '#FACC15',
                        scrimColor: '#05070B',
                      },
                      typographyDna: {
                        emphasisStrategy: 'multi-line-rhythm',
                        emphasisWord: '',
                        scaleBoost: 'hero-word',
                        tilt: 'none',
                        shadowStyle: 'extrude-3d',
                        strokeWeight: 'thin',
                        italic: false,
                        fillStyle: 'solid',
                        strokeStyle: 'dark',
                        caseStyle: 'uppercase',
                        textDepth: 'behind-subject',
                      },
                      scenePrompt:
                        'Dramatic studio portrait with bright crimson rim light against obsidian black void, top band reserved.',
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const res = await planThumbnailBets({
      prompt: 'Poster depth portrait',
      style: 'bold',
      variants: 1,
      openRouterApiKey: 'test-key',
      fetchImpl: mockFetch,
    });
    expect(res.plannerFallback).toBe(false);
    expect(res.bets[0]?.typographyDna?.textDepth).toBe('behind-subject');
    expect(res.bets[0]?.scenePrompt).toContain(
      'crest slightly (12-18%) into the edge of the headline band'
    );
    expect(capturedSystemPrompt).toContain(
      'For textDepth: set "behind-subject"'
    );
  });

  it('supports Wave 2B fontFamily, accentDecoration, subBadgeStyle, and frameStyle fields', async () => {
    let capturedSystemPrompt = '';
    const mockFetch = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      capturedSystemPrompt = body.messages?.[0]?.content ?? '';
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  bets: [
                    {
                      textLane: 'left-third',
                      archetype: 'versus-contrast',
                      headline: 'STOP ERASING DEVS',
                      subBadge: 'FULL BREAKDOWN',
                      textPreset: 'clean',
                      palette: {
                        primary: '#FFFFFF',
                        accent: '#FACC15',
                        scrimColor: '#05070B',
                      },
                      typographyDna: {
                        emphasisStrategy: 'line-split',
                        emphasisWord: '',
                        scaleBoost: 'uniform',
                        tilt: 'none',
                        shadowStyle: 'soft-lift',
                        strokeWeight: 'hairline',
                        italic: false,
                        fillStyle: 'gold-gradient',
                        strokeStyle: 'dark',
                        caseStyle: 'uppercase',
                        textDepth: 'front',
                        fontFamily: 'Playfair Display',
                        accentDecoration: 'brush-underline',
                        subBadgeStyle: 'editorial-card',
                        frameStyle: 'editorial-card',
                      },
                      scenePrompt:
                        'Dramatic editorial portrait right side against deep obsidian void with gold rim light.',
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const res = await planThumbnailBets({
      prompt: 'Editorial documentary commentary',
      style: 'dramatic',
      variants: 1,
      openRouterApiKey: 'test-key',
      fetchImpl: mockFetch,
    });
    expect(res.plannerFallback).toBe(false);
    expect(res.bets[0]?.typographyDna?.fontFamily).toBe('Playfair Display');
    expect(res.bets[0]?.typographyDna?.accentDecoration).toBe(
      'brush-underline'
    );
    expect(res.bets[0]?.typographyDna?.subBadgeStyle).toBe('editorial-card');
    expect(res.bets[0]?.typographyDna?.frameStyle).toBe('editorial-card');
    expect(capturedSystemPrompt).toContain('For Wave 2B fonts & framing');
  });

  it('supports Wave 2C theme light with bright white lane instructions', async () => {
    let capturedSystemPrompt = '';
    const mockFetch = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      capturedSystemPrompt = body.messages?.[0]?.content ?? '';
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  bets: [
                    {
                      textLane: 'top-band',
                      archetype: 'proof-closeup',
                      headline: 'github/ai-editing',
                      subBadge: '',
                      textPreset: 'clean',
                      palette: {
                        primary: '#0A0A0A',
                        accent: '#10B981',
                        scrimColor: '#FFFFFF',
                      },
                      typographyDna: {
                        emphasisStrategy: 'clean-impact',
                        emphasisWord: '',
                        scaleBoost: 'uniform',
                        tilt: 'none',
                        shadowStyle: 'soft-lift',
                        strokeWeight: 'none',
                        italic: false,
                        fillStyle: 'solid',
                        strokeStyle: 'dark',
                        caseStyle: 'mixed',
                        textDepth: 'front',
                        fontFamily: 'Montserrat',
                        accentDecoration: 'brush-underline',
                        subBadgeStyle: 'pill',
                        frameStyle: 'header-bar',
                        theme: 'light',
                      },
                      scenePrompt:
                        'Minimalist bright white studio portrait of creator looking upward with crisp daylight.',
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    }) as unknown as typeof fetch;

    const res = await planThumbnailBets({
      prompt: 'Clean minimalist light editorial tutorial',
      style: 'minimalist',
      variants: 1,
      openRouterApiKey: 'test-key',
      fetchImpl: mockFetch,
    });
    expect(res.plannerFallback).toBe(false);
    expect(res.bets[0]?.typographyDna?.theme).toBe('light');
    expect(res.bets[0]?.scenePrompt).toContain('high-key studio white');
    expect(capturedSystemPrompt).toContain('For theme: default "dark"');
  });

  it('sends provider.sort="throughput" to OpenRouter and forbids letterbox bars in top-band prompts', async () => {
    let capturedBody:
      | { provider?: { sort?: string; require_parameters?: boolean } }
      | undefined;
    const mockFetch = jest.fn(async (_url: string, init?: RequestInit) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}'));
      return new Response(JSON.stringify({ error: 'force fallback' }), {
        status: 500,
      });
    }) as unknown as typeof fetch;

    const res = await planThumbnailBets({
      prompt: 'Local AI coding breakthrough on laptop',
      style: 'bold',
      variants: 3,
      openRouterApiKey: 'test-key',
      fetchImpl: mockFetch,
    });

    expect(capturedBody?.provider).toEqual({
      require_parameters: true,
      sort: 'throughput',
    });
    const topBandBet = res.bets.find(b => b.textLane === 'top-band');
    expect(topBandBet).toBeDefined();
    expect(topBandBet!.scenePrompt).toMatch(/NO black letterbox bar/i);
    expect(topBandBet!.scenePrompt).toMatch(/NO hard horizontal split line/i);
  });

  it('does not retry after AbortError timeout and scopes dark/light prompt rules explicitly', async () => {
    let capturedSystemPrompt = '';
    const mockFetch = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      capturedSystemPrompt = body.messages?.[0]?.content ?? '';
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }) as unknown as typeof fetch;

    const res = await planThumbnailBets({
      prompt: 'Clean light editorial dev tutorial',
      style: 'minimalist',
      variants: 2,
      openRouterApiKey: 'test-key',
      fetchImpl: mockFetch,
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(res.plannerFallback).toBe(true);
    expect(res.fallbackReason).toBe('timeout');
    expect(capturedSystemPrompt).toContain('For theme "dark" (default):');
    expect(capturedSystemPrompt).toContain('For theme "light":');
  });
});
