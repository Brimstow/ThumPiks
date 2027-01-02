import {
  extractFallbackHeadline,
  isVisualSpectaclePrompt,
  planThumbnailBets,
  sanitizePlannerFallbackReason,
  shouldDisableThinkingForPlanner,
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

  it('uses qwen/qwen3.8-flash as the default vision planner model when inspire image is provided', async () => {
    const prevVisionEnv = process.env.OPENROUTER_MODEL_PLANNER_VISION;
    const bodies: Array<Record<string, unknown>> = [];
    const okFetch = jest.fn(async (_url: unknown, init?: { body?: string }) => {
      bodies.push(JSON.parse(init?.body ?? '{}'));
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
                      headline: 'AI REPLACES DEVS?',
                      subBadge: '',
                      textPreset: 'beast',
                      palette: {
                        primary: '#FFFFFF',
                        accent: '#FACC15',
                        scrimColor: '#05070B',
                      },
                      typographyDna: {
                        emphasisStrategy: 'clean-impact',
                        emphasisWord: '',
                        scaleBoost: 'uniform',
                        tilt: 'none',
                        shadowStyle: 'hard-sticker',
                        strokeWeight: 'bold',
                        italic: false,
                        fillStyle: 'solid',
                        strokeStyle: 'dark',
                        caseStyle: 'uppercase',
                        textDepth: 'front',
                        fontFamily: 'auto',
                        accentDecoration: 'none',
                        subBadgeStyle: 'pill',
                        frameStyle: 'none',
                        theme: 'dark',
                        calloutArrow: 'none',
                        textMode: 'headline',
                      },
                      socialCard: {
                        author: '',
                        handle: '',
                        quote: '',
                        theme: 'dark',
                        badgeLabel: '',
                        verified: false,
                        accentColor: '',
                      },
                      scenePrompt:
                        'Clean studio portrait. No text, no letters, no numbers, no readable UI labels, no captions, no watermark.',
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    try {
      delete process.env.OPENROUTER_MODEL_PLANNER_VISION;
      const visionRes = await planThumbnailBets({
        prompt: 'Will AI replace devs?',
        style: 'vibrant',
        variants: 1,
        inspireImageDataUri: 'data:image/jpeg;base64,AA==',
        openRouterApiKey: 'test-key',
        fetchImpl: okFetch,
      });
      expect(visionRes.plannerFallback).toBe(false);
      expect(visionRes.plannerModel).toBe('qwen/qwen3.8-flash');
      expect(bodies[0]?.model).toBe('qwen/qwen3.8-flash');
      expect(bodies[0]?.reasoning).toEqual({ enabled: false });
      expect(shouldDisableThinkingForPlanner('qwen/qwen3.8-flash')).toBe(true);
      expect(shouldDisableThinkingForPlanner('qwen/qwen3.8-omni-flash')).toBe(
        true
      );
      expect(shouldDisableThinkingForPlanner('google/gemini-3.8-flash')).toBe(
        false
      );
      expect(shouldDisableThinkingForPlanner('openai/gpt-4.1-mini')).toBe(
        false
      );
    } finally {
      if (prevVisionEnv === undefined) {
        delete process.env.OPENROUTER_MODEL_PLANNER_VISION;
      } else {
        process.env.OPENROUTER_MODEL_PLANNER_VISION = prevVisionEnv;
      }
    }
  });

  it('retries once without reasoning param if OpenRouter returns 404 for a Qwen 3.x vision model', async () => {
    const prevVisionEnv = process.env.OPENROUTER_MODEL_PLANNER_VISION;
    const bodies: Array<Record<string, unknown>> = [];
    const retryFetch = jest.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')));
        if (bodies.length === 1) {
          return new Response(
            JSON.stringify({
              error: {
                message:
                  'No endpoints found that can handle the requested parameters',
                code: 404,
              },
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } }
          );
        }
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
                        headline: 'IS IT OVER?',
                        subBadge: '',
                        textPreset: 'fire',
                        palette: {
                          primary: '#FFFFFF',
                          accent: '#FACC15',
                          scrimColor: '#05070B',
                        },
                        typographyDna: {
                          emphasisStrategy: 'clean-impact',
                          emphasisWord: '',
                          scaleBoost: 'uniform',
                          tilt: 'none',
                          shadowStyle: 'hard-sticker',
                          strokeWeight: 'bold',
                          italic: false,
                          fillStyle: 'solid',
                          strokeStyle: 'dark',
                          caseStyle: 'uppercase',
                          textDepth: 'front',
                          fontFamily: 'auto',
                          accentDecoration: 'none',
                          subBadgeStyle: 'pill',
                          frameStyle: 'none',
                          theme: 'dark',
                          calloutArrow: 'none',
                          textMode: 'headline',
                        },
                        socialCard: {
                          author: '',
                          handle: '',
                          quote: '',
                          theme: 'dark',
                          badgeLabel: '',
                          verified: false,
                          accentColor: '',
                        },
                        scenePrompt:
                          'Clean studio portrait. No text, no letters, no numbers, no readable UI labels, no captions, no watermark.',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
    ) as unknown as typeof fetch;

    try {
      process.env.OPENROUTER_MODEL_PLANNER_VISION = 'qwen/qwen3.8-flash';
      const res = await planThumbnailBets({
        prompt: 'Retry reasoning 404',
        style: 'vibrant',
        variants: 1,
        inspireImageDataUri: 'data:image/jpeg;base64,AA==',
        openRouterApiKey: 'test-key',
        fetchImpl: retryFetch,
      });
      expect(res.plannerFallback).toBe(false);
      expect(bodies).toHaveLength(2);
      expect(bodies[0]?.reasoning).toEqual({ enabled: false });
      expect(bodies[1]).not.toHaveProperty('reasoning');
    } finally {
      if (prevVisionEnv === undefined) {
        delete process.env.OPENROUTER_MODEL_PLANNER_VISION;
      } else {
        process.env.OPENROUTER_MODEL_PLANNER_VISION = prevVisionEnv;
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
      'calloutArrow',
      'textMode',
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
    expect(capturedSystemPrompt).toContain('For Wave 2B/3A fonts & framing');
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

  it('includes Wave 3A static fonts and calloutArrow in strict schema and parses LLM output', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let capturedSchema: Record<string, any> | null = null;
    const mockFetch = jest.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      capturedSchema = body.response_format?.json_schema?.schema ?? null;
      return {
        ok: true,
        json: async () => ({
          model: 'openai/gpt-4.1-mini',
          choices: [
            {
              message: {
                content: JSON.stringify({
                  bets: [
                    {
                      textLane: 'left-third',
                      archetype: 'proof-closeup',
                      headline: '00:47 LEFT',
                      subBadge: '',
                      textPreset: 'beast',
                      palette: {
                        primary: '#FFFFFF',
                        accent: '#FF2E2E',
                        scrimColor: '#05070B',
                      },
                      typographyDna: {
                        emphasisStrategy: 'clean-impact',
                        emphasisWord: '',
                        scaleBoost: 'uniform',
                        tilt: 'none',
                        shadowStyle: 'soft-lift',
                        strokeWeight: 'bold',
                        italic: false,
                        fillStyle: 'solid',
                        strokeStyle: 'dark',
                        caseStyle: 'uppercase',
                        textDepth: 'front',
                        fontFamily: 'Chakra Petch',
                        accentDecoration: 'none',
                        subBadgeStyle: 'pill',
                        frameStyle: 'none',
                        theme: 'dark',
                        calloutArrow: 'curved',
                      },
                      scenePrompt: 'Close-up racing telemetry dash',
                    },
                    {
                      textLane: 'right-third',
                      archetype: 'metaphor-scene',
                      headline: 'CLASSIFIED',
                      subBadge: '',
                      textPreset: 'clean',
                      palette: {
                        primary: '#FACC15',
                        accent: '#DC2626',
                        scrimColor: '#05070B',
                      },
                      typographyDna: {
                        emphasisStrategy: 'clean-impact',
                        emphasisWord: '',
                        scaleBoost: 'uniform',
                        tilt: 'none',
                        shadowStyle: 'soft-lift',
                        strokeWeight: 'bold',
                        italic: false,
                        fillStyle: 'solid',
                        strokeStyle: 'dark',
                        caseStyle: 'uppercase',
                        textDepth: 'front',
                        fontFamily: 'Black Ops One',
                        accentDecoration: 'none',
                        subBadgeStyle: 'pill',
                        frameStyle: 'none',
                        theme: 'dark',
                        calloutArrow: 'hand-drawn',
                      },
                      scenePrompt: 'Redacted dossier folder on steel desk',
                    },
                  ],
                }),
              },
            },
          ],
        }),
      } as unknown as Response;
    }) as unknown as typeof fetch;

    const res = await planThumbnailBets({
      prompt: 'Speedrun timer countdown and classified file reveal',
      style: 'dramatic',
      variants: 2,
      openRouterApiKey: 'test-key',
      fetchImpl: mockFetch,
    });

    const typoProps = (
      capturedSchema as {
        properties?: {
          bets?: {
            items?: {
              properties?: {
                typographyDna?: {
                  properties?: {
                    fontFamily?: { enum?: string[] };
                    calloutArrow?: { enum?: string[] };
                  };
                  required?: string[];
                };
              };
            };
          };
        };
      } | null
    )?.properties?.bets?.items?.properties?.typographyDna;
    expect(typoProps?.properties?.fontFamily?.enum).toEqual(
      expect.arrayContaining([
        'Black Ops One',
        'Chakra Petch',
        'JetBrains Mono',
        'Permanent Marker',
      ])
    );
    expect(typoProps?.properties?.calloutArrow?.enum).toEqual([
      'none',
      'curved',
      'hand-drawn',
    ]);
    expect(typoProps?.required).toContain('calloutArrow');
    expect(res.plannerFallback).toBe(false);
    expect(res.bets[0]?.typographyDna?.fontFamily).toBe('Chakra Petch');
    expect(res.bets[0]?.typographyDna?.calloutArrow).toBe('curved');
    expect(res.bets[1]?.typographyDna?.fontFamily).toBe('Black Ops One');
    expect(res.bets[1]?.typographyDna?.calloutArrow).toBe('hand-drawn');
  });

  it('enforces genre-aware zero-text guardrails and parses socialCard (Wave 3B)', async () => {
    const makeResp = (bets: unknown[]) =>
      ({
        ok: true,
        json: async () => ({
          model: 'openai/gpt-4.1-mini',
          choices: [{ message: { content: JSON.stringify({ bets }) } }],
        }),
      }) as unknown as Response;

    // 1. Finance/tutorial prompt must block auto textMode: 'none'
    const finBet = (lane: string, arch: string) => ({
      textLane: lane,
      archetype: arch,
      headline: 'TAX SECRET',
      subBadge: '',
      textPreset: 'clean',
      palette: {
        primary: '#FFFFFF',
        accent: '#FACC15',
        scrimColor: '#05070B',
      },
      typographyDna: {
        emphasisStrategy: 'clean-impact',
        emphasisWord: '',
        scaleBoost: 'uniform',
        tilt: 'none',
        shadowStyle: 'soft-lift',
        strokeWeight: 'bold',
        italic: false,
        fillStyle: 'solid',
        strokeStyle: 'dark',
        caseStyle: 'uppercase',
        textDepth: 'front',
        fontFamily: 'auto',
        accentDecoration: 'none',
        subBadgeStyle: 'pill',
        frameStyle: 'none',
        theme: 'dark',
        calloutArrow: 'none',
        textMode: 'none',
      },
      socialCard: {
        author: 'IRS Guide',
        handle: '@taxpro',
        quote: '',
        theme: 'light',
        badgeLabel: '',
        verified: false,
      },
      scenePrompt: 'Serious finance desk with dramatic studio lighting',
    });

    const finRes = await planThumbnailBets({
      prompt: 'Finance tax investing tutorial for beginners',
      style: 'editorial',
      variants: 2,
      openRouterApiKey: 'test-key',
      fetchImpl: jest.fn(async () =>
        makeResp([
          finBet('left-third', 'proof-closeup'),
          finBet('right-third', 'emotion-reaction'),
        ])
      ) as unknown as typeof fetch,
    });
    expect(
      finRes.bets.every(b => b.typographyDna?.textMode === 'headline')
    ).toBe(true);

    // 2. Visual spectacle prompt allows at most 1/2 auto textMode: 'none'
    const specRes = await planThumbnailBets({
      prompt: 'Extreme 24 hours cooking giant wagyu steak challenge',
      style: 'cinematic',
      variants: 2,
      openRouterApiKey: 'test-key',
      fetchImpl: jest.fn(async () =>
        makeResp([
          finBet('left-third', 'proof-closeup'),
          finBet('right-third', 'emotion-reaction'),
        ])
      ) as unknown as typeof fetch,
    });
    expect(
      specRes.bets.filter(b => b.typographyDna?.textMode === 'none')
    ).toHaveLength(1);
    expect(specRes.bets[0]?.headline).toBe('');
    expect(specRes.bets[0]?.scenePrompt).toContain(
      'ZERO-TEXT FULL-FRAME COMPOSITION'
    );

    // 3. Explicit headlineOverride beats noText: true
    const lockedRes = await planThumbnailBets({
      prompt: 'Extreme steak cooking challenge',
      style: 'cinematic',
      variants: 1,
      headlineOverride: 'WAGYU TEST',
      noText: true,
      openRouterApiKey: 'test-key',
      fetchImpl: jest.fn(async () =>
        makeResp([finBet('left-third', 'proof-closeup')])
      ) as unknown as typeof fetch,
    });
    expect(lockedRes.bets[0]?.typographyDna?.textMode).toBe('headline');
    expect(lockedRes.bets[0]?.headline).toBe('WAGYU TEST');

    // 4. socialCard with non-empty quote forces headline mode and preserves card
    const socialBet = {
      ...finBet('left-third', 'proof-closeup'),
      socialCard: {
        author: 'Jane Dev',
        handle: '@janedev',
        quote: 'We deleted 400 lines today.',
        theme: 'light',
        badgeLabel: 'POST',
        verified: true,
      },
    };
    const socialRes = await planThumbnailBets({
      prompt: 'Extreme cooking challenge with quote proof',
      style: 'dramatic',
      variants: 1,
      openRouterApiKey: 'test-key',
      fetchImpl: jest.fn(async () =>
        makeResp([socialBet])
      ) as unknown as typeof fetch,
    });
    expect(socialRes.bets[0]?.socialCard?.quote).toBe(
      'We deleted 400 lines today.'
    );
    expect(socialRes.bets[0]?.typographyDna?.textMode).toBe('headline');
  });

  it('honors noText on fallback, overrides LLM socialCard on explicit noText, truncates overlong socialCard fields, and resets textDepth to front', async () => {
    const makeResp = (bets: unknown[]) => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify({ bets }) } }],
      }),
    });

    // 1. Fallback path honors noText: true
    const fallbackNoText = await planThumbnailBets({
      prompt: 'Lava waterfall in ocean canyon',
      style: 'cinematic',
      variants: 1,
      noText: true,
      openRouterApiKey: '',
    });
    expect(fallbackNoText.plannerFallback).toBe(true);
    expect(fallbackNoText.bets[0]?.headline).toBe('');
    expect(fallbackNoText.bets[0]?.typographyDna?.textMode).toBe('none');
    expect(fallbackNoText.bets[0]?.typographyDna?.textDepth).toBe('front');
    expect(fallbackNoText.bets[0]?.typographyDna?.calloutArrow).toBe('none');
    expect(fallbackNoText.bets[0]?.scenePrompt).toContain(
      'ZERO-TEXT FULL-FRAME COMPOSITION'
    );

    // 2. Explicit noText: true overrides LLM socialCard & forces textDepth/calloutArrow reset
    const overrideRes = await planThumbnailBets({
      prompt: 'Extreme molten volcano eruption',
      style: 'cinematic',
      variants: 1,
      noText: true,
      openRouterApiKey: 'test-key',
      fetchImpl: jest.fn(async () =>
        makeResp([
          {
            textLane: 'top-band',
            archetype: 'emotion-reaction',
            headline: 'SHOULD DROP',
            subBadge: 'DROP ME',
            textPreset: 'beast',
            palette: {
              primary: '#FFFFFF',
              accent: '#FF2E2E',
              scrimColor: '#05070B',
            },
            typographyDna: {
              emphasisStrategy: 'clean-impact',
              emphasisWord: '',
              scaleBoost: 'uniform',
              fillStyle: 'solid',
              strokeStyle: 'dark',
              strokeWeight: 'bold',
              shadowStyle: 'soft-lift',
              caseStyle: 'uppercase',
              tilt: 'none',
              italic: false,
              textDepth: 'behind-subject',
              fontFamily: 'Anton',
              accentDecoration: 'none',
              subBadgeStyle: 'pill',
              frameStyle: 'none',
              theme: 'dark',
              calloutArrow: 'curved',
              textMode: 'headline',
            },
            socialCard: {
              author: 'A'.repeat(60),
              handle: '@'.padEnd(60, 'h'),
              quote: 'Q'.repeat(180),
              theme: 'dark',
              badgeLabel: 'B'.repeat(40),
              verified: true,
            },
            scenePrompt:
              'Dramatic molten volcano erupting at dusk with intense warm orange rim light.',
          },
        ])
      ) as unknown as typeof fetch,
    });
    expect(overrideRes.plannerFallback).toBe(false);
    expect(overrideRes.bets[0]?.typographyDna?.textMode).toBe('none');
    expect(overrideRes.bets[0]?.typographyDna?.textDepth).toBe('front');
    expect(overrideRes.bets[0]?.typographyDna?.calloutArrow).toBe('none');
    expect(overrideRes.bets[0]?.headline).toBe('');
    expect(overrideRes.bets[0]?.socialCard).toBeUndefined();

    // 3. Overlong socialCard fields truncate cleanly instead of discarding the plan
    const longSocialRes = await planThumbnailBets({
      prompt: 'Tech benchmark launch',
      style: 'dramatic',
      variants: 1,
      openRouterApiKey: 'test-key',
      fetchImpl: jest.fn(async () =>
        makeResp([
          {
            textLane: 'left-third',
            archetype: 'proof-closeup',
            headline: 'FAST',
            subBadge: '',
            textPreset: 'beast',
            palette: {
              primary: '#FFFFFF',
              accent: '#0EA5E9',
              scrimColor: '#05070B',
            },
            typographyDna: {
              emphasisStrategy: 'clean-impact',
              emphasisWord: '',
              scaleBoost: 'uniform',
              fillStyle: 'solid',
              strokeStyle: 'dark',
              strokeWeight: 'bold',
              shadowStyle: 'soft-lift',
              caseStyle: 'uppercase',
              tilt: 'none',
              italic: false,
              textDepth: 'front',
              fontFamily: 'Montserrat',
              accentDecoration: 'none',
              subBadgeStyle: 'pill',
              frameStyle: 'none',
              theme: 'dark',
              calloutArrow: 'none',
              textMode: 'headline',
            },
            socialCard: {
              author: 'A'.repeat(60),
              handle: '@'.padEnd(60, 'x'),
              quote: 'W'.repeat(160),
              theme: 'light',
              badgeLabel: 'L'.repeat(40),
              verified: true,
            },
            scenePrompt:
              'Dramatic dark tech studio with crisp cyan rim lighting and hardware.',
          },
        ])
      ) as unknown as typeof fetch,
    });
    expect(longSocialRes.plannerFallback).toBe(false);
    expect(
      longSocialRes.bets[0]?.socialCard?.author.length
    ).toBeLessThanOrEqual(28);
    expect(longSocialRes.bets[0]?.socialCard?.quote.length).toBeLessThanOrEqual(
      90
    );
    expect(
      longSocialRes.bets[0]?.socialCard?.badgeLabel?.length
    ).toBeLessThanOrEqual(16);
  });

  it('includes socialCard.accentColor in strict schema and blocks tech comparisons from auto zero-text', async () => {
    expect(
      isVisualSpectaclePrompt('iPhone vs Pixel camera test', 'cinematic')
    ).toBe(false);
    expect(isVisualSpectaclePrompt('React vs Vue in 2026', 'editorial')).toBe(
      false
    );
    expect(
      isVisualSpectaclePrompt(
        'Extreme 24 hours cooking giant wagyu steak challenge',
        'cinematic'
      )
    ).toBe(true);

    let capturedBody: Record<string, unknown> | null = null;
    const res = await planThumbnailBets({
      prompt: 'Product launch showcase',
      style: 'cinematic',
      variants: 1,
      openRouterApiKey: 'test-key',
      fetchImpl: jest.fn(async (_url: unknown, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}'));
        return {
          ok: true,
          json: async () => ({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    bets: [
                      {
                        textLane: 'left-third',
                        archetype: 'proof-closeup',
                        headline: 'FAST LAUNCH',
                        subBadge: '',
                        textPreset: 'beast',
                        palette: {
                          primary: '#FFFFFF',
                          accent: '#FACC15',
                          scrimColor: '#05070B',
                        },
                        typographyDna: {
                          emphasisStrategy: 'clean-impact',
                          emphasisWord: '',
                          scaleBoost: 'uniform',
                          fillStyle: 'solid',
                          strokeStyle: 'dark',
                          strokeWeight: 'bold',
                          shadowStyle: 'soft-lift',
                          caseStyle: 'uppercase',
                          tilt: 'none',
                          italic: false,
                          textDepth: 'front',
                          fontFamily: 'Montserrat',
                          accentDecoration: 'none',
                          subBadgeStyle: 'pill',
                          frameStyle: 'none',
                          theme: 'dark',
                          calloutArrow: 'none',
                          textMode: 'headline',
                        },
                        socialCard: {
                          author: 'Alex',
                          handle: '@alex',
                          quote: 'Shipped faster.',
                          theme: 'light',
                          badgeLabel: 'PROOF',
                          verified: true,
                          accentColor: '#10B981',
                        },
                        scenePrompt:
                          'Dramatic dark studio product launch with warm edge rim light.',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
        } as unknown as Response;
      }) as unknown as typeof fetch,
    });
    expect(res.plannerFallback).toBe(false);
    expect(res.bets[0]?.socialCard?.accentColor).toBe('#10B981');
    const schema = (
      capturedBody as unknown as {
        response_format?: {
          json_schema?: {
            schema?: {
              properties?: {
                bets?: {
                  items?: {
                    properties?: {
                      socialCard?: {
                        properties?: Record<string, unknown>;
                        required?: string[];
                      };
                    };
                  };
                };
              };
            };
          };
        };
      }
    )?.response_format?.json_schema?.schema?.properties?.bets?.items?.properties
      ?.socialCard;
    expect(schema?.properties?.accentColor).toBeDefined();
    expect(schema?.required).toContain('accentColor');
  });
});
