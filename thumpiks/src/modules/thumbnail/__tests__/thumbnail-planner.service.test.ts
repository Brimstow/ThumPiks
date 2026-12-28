import { planThumbnailBets } from '../thumbnail-planner.service';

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
});
