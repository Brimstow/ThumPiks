import { OpenRouterAIService } from '../openrouter-ai.service';

jest.mock('node-fetch', () => jest.fn());
import fetch from 'node-fetch';
const mockFetch = fetch as jest.MockedFunction<typeof fetch>;

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

function makeDedicatedImageResponse(
  b64 = 'aW1hZ2U=',
  mediaType = 'image/png',
  cost = 0.01
) {
  return {
    ok: true,
    status: 200,
    headers: { get: jest.fn().mockReturnValue(null) },
    json: jest.fn().mockResolvedValue({
      data: [{ b64_json: b64, media_type: mediaType }],
      usage: { cost },
    }),
    text: jest.fn().mockResolvedValue(''),
  } as any;
}

describe('OpenRouterAIService - Dedicated /api/v1/images API', () => {
  let service: OpenRouterAIService;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.OPENROUTER_API_KEY = 'test-or-key';
    process.env.OPENROUTER_API_URL = 'https://openrouter.ai/api/v1';
    service = new OpenRouterAIService();
  });

  afterEach(() => {
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_API_URL;
  });

  it('routes FLUX 3.1 Flash generation to POST /images with quality=low', async () => {
    mockFetch.mockResolvedValueOnce(
      makeDedicatedImageResponse('Zmx1eA==', 'image/png', 0.01)
    );

    const urls = await service.generateImages(
      'Bold AI thumbnail',
      'black-forest-labs/flux-3-1-image',
      'thumbnail'
    );

    expect(urls).toEqual(['data:image/png;base64,Zmx1eA==']);
    const [endpoint, init] = mockFetch.mock.calls[0]!;
    expect(endpoint).toBe('https://openrouter.ai/api/v1/images');
    const body = JSON.parse(init!.body as string);
    expect(body.model).toBe('black-forest-labs/flux-3-1-image');
    expect(body.aspect_ratio).toBe('16:9');
    expect(body.quality).toBe('low');
    expect(body.input_references).toBeUndefined();
  });

  it('routes MAI-Image 2.7 Flash inpaint to POST /images with input_references and omits resolution', async () => {
    mockFetch.mockResolvedValueOnce(
      makeDedicatedImageResponse('bWFp', 'image/png', 0.01)
    );

    const urls = await service.inpaintImage(
      'data:image/png;base64,c3Jj',
      '',
      'Make background neon cyan',
      'microsoft/mai-image-2.7-flash'
    );

    expect(urls).toEqual(['data:image/png;base64,bWFp']);
    const [endpoint, init] = mockFetch.mock.calls[0]!;
    expect(endpoint).toBe('https://openrouter.ai/api/v1/images');
    const body = JSON.parse(init!.body as string);
    expect(body.model).toBe('microsoft/mai-image-2.7-flash');
    expect(body.resolution).toBeUndefined();
    expect(body.input_references).toEqual([
      { type: 'image_url', image_url: { url: 'data:image/png;base64,c3Jj' } },
    ]);
  });

  it('routes Seedream 5.5 face swap to POST /images with both input_references', async () => {
    mockFetch.mockResolvedValueOnce(
      makeDedicatedImageResponse('c2VlZA==', 'image/png', 0.02)
    );

    const urls = await service.faceSwapImage(
      'data:image/png;base64,ZmFjZQ==',
      'data:image/png;base64,dGFyZ2V0',
      '',
      'bytedance-seed/seedream-5-5'
    );

    expect(urls).toEqual(['data:image/png;base64,c2VlZA==']);
    const [endpoint, init] = mockFetch.mock.calls[0]!;
    expect(endpoint).toBe('https://openrouter.ai/api/v1/images');
    const body = JSON.parse(init!.body as string);
    expect(body.model).toBe('bytedance-seed/seedream-5-5');
    expect(body.input_references).toHaveLength(2);
  });

  it('routes Nano Banana 3 4x upscale to POST /images with resolution=4K', async () => {
    mockFetch.mockResolvedValueOnce(
      makeDedicatedImageResponse('bmIz', 'image/png', 0.046)
    );

    const urls = await service.upscaleImage(
      'data:image/png;base64,c3Jj',
      '4x',
      'google/gemini-nano-banana-3'
    );

    expect(urls).toEqual(['data:image/png;base64,bmIz']);
    const [endpoint, init] = mockFetch.mock.calls[0]!;
    expect(endpoint).toBe('https://openrouter.ai/api/v1/images');
    const body = JSON.parse(init!.body as string);
    expect(body.model).toBe('google/gemini-nano-banana-3');
    expect(body.resolution).toBe('4K');
    expect(body.input_references).toHaveLength(1);
  });

  it('keeps legacy chat-completions image models on POST /chat/completions', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: jest.fn().mockReturnValue(null) },
      json: jest.fn().mockResolvedValue({
        choices: [
          {
            message: {
              images: [
                { image_url: { url: 'data:image/png;base64,bGVnYWN5' } },
              ],
            },
          },
        ],
      }),
      text: jest.fn().mockResolvedValue(''),
    } as any);

    const urls = await service.generateImages(
      'Legacy test',
      'google/gemini-2.5-flash-image',
      'thumbnail'
    );

    expect(urls).toEqual(['data:image/png;base64,bGVnYWN5']);
    const [endpoint] = mockFetch.mock.calls[0]!;
    expect(endpoint).toBe('https://openrouter.ai/api/v1/chat/completions');
  });

  it('supports single-string editImage backward compatibility on POST /images', async () => {
    mockFetch.mockResolvedValueOnce(
      makeDedicatedImageResponse('c2luZ2xl', 'image/png', 0.02)
    );

    const urls = await service.editImage(
      'data:image/png;base64,Y3JvcA==',
      'Restore skin texture',
      {
        model: 'bytedance-seed/seedream-5-5',
        aspectRatio: '1:1',
        imageSize: '1K',
      }
    );

    expect(urls).toEqual(['data:image/png;base64,c2luZ2xl']);
    const body = JSON.parse(mockFetch.mock.calls[0]![1]!.body as string);
    expect(body.input_references).toEqual([
      {
        type: 'image_url',
        image_url: { url: 'data:image/png;base64,Y3JvcA==' },
      },
    ]);
  });

  it('preserves positional ordering for multi-reference editImage (expression swap)', async () => {
    mockFetch.mockResolvedValueOnce(
      makeDedicatedImageResponse('c3dhcA==', 'image/png', 0.04)
    );

    const urls = await service.editImage(
      ['data:image/png;base64,Y3JvcA==', 'data:image/png;base64,ZXhwcg=='],
      'Transfer expression from Image 2 onto Image 1',
      {
        model: 'google/gemini-nano-banana-3',
        aspectRatio: '1:1',
        imageSize: '1K',
      }
    );

    expect(urls).toEqual(['data:image/png;base64,c3dhcA==']);
    const body = JSON.parse(mockFetch.mock.calls[0]![1]!.body as string);
    expect(body.input_references).toEqual([
      {
        type: 'image_url',
        image_url: { url: 'data:image/png;base64,Y3JvcA==' },
      },
      {
        type: 'image_url',
        image_url: { url: 'data:image/png;base64,ZXhwcg==' },
      },
    ]);
  });

  it('preserves positional ordering on chat-completions fallback for multi-reference editImage', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: { get: jest.fn().mockReturnValue(null) },
      json: jest.fn().mockResolvedValue({
        choices: [
          {
            message: {
              images: [
                { image_url: { url: 'data:image/png;base64,bGVnYWN5Mg==' } },
              ],
            },
          },
        ],
      }),
      text: jest.fn().mockResolvedValue(''),
    } as any);

    await service.editImage(
      ['https://cdn.example.com/crop.png', 'ZXhwcg=='],
      'Transfer expression',
      {
        model: 'google/gemini-2.5-flash-image',
        aspectRatio: '1:1',
        imageSize: '1K',
      }
    );

    const body = JSON.parse(mockFetch.mock.calls[0]![1]!.body as string);
    expect(body.messages[0].content).toEqual([
      {
        type: 'image_url',
        image_url: { url: 'https://cdn.example.com/crop.png' },
      },
      {
        type: 'image_url',
        image_url: { url: 'data:image/png;base64,ZXhwcg==' },
      },
      { type: 'text', text: 'Transfer expression' },
    ]);
  });

  it('rejects empty array or >4 images in editImage', async () => {
    await expect(service.editImage([], 'Prompt')).rejects.toThrow(
      'Source image is required'
    );
    await expect(
      service.editImage(['a', 'b', 'c', 'd', 'e'], 'Prompt')
    ).rejects.toThrow('At most 4 reference images');
    await expect(service.editImage(['a', '   '], 'Prompt')).rejects.toThrow(
      'non-empty string'
    );
  });
});
