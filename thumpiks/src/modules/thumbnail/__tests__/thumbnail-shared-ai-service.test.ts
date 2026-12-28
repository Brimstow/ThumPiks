const mockGenerateImages = jest.fn();

jest.mock('../openrouter-ai.service', () => ({
  OpenRouterAIService: jest.fn().mockImplementation(() => ({
    generateImages: (...args: unknown[]) => mockGenerateImages(...args),
  })),
}));

jest.mock('../../../utils/logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

import { aiService } from '../thumbnail.shared';

describe('aiService.generateThumbnails', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('rethrows upstream provider errors instead of swallowing them to []', async () => {
    mockGenerateImages.mockRejectedValueOnce(new Error('OpenRouter 503'));

    await expect(
      aiService.generateThumbnails({
        userId: 'user-1',
        prompt: 'Test prompt',
        style: 'bold',
        model: 'test-model',
      })
    ).rejects.toThrow('OpenRouter 503');
  });

  it('returns generated image URLs when provider succeeds', async () => {
    mockGenerateImages.mockResolvedValueOnce([
      'https://res.cloudinary.com/demo/ok.png',
    ]);

    const urls = await aiService.generateThumbnails({
      userId: 'user-1',
      prompt: 'Test prompt',
      style: 'bold',
    });

    expect(urls).toEqual(['https://res.cloudinary.com/demo/ok.png']);
  });
});
