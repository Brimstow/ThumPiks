const mockAnalyticsCreate = jest.fn().mockResolvedValue({ id: BigInt(1) });
const mockExecuteRaw = jest.fn();

jest.mock('../../utils/prisma-factory', () => ({
  getPrisma: () => ({
    analyticsEvent: {
      create: mockAnalyticsCreate,
    },
    $executeRaw: mockExecuteRaw,
  }),
}));

jest.mock('../../services/cache.service', () => ({
  CacheService: {
    getInstance: () => ({
      get: jest.fn().mockResolvedValue(null),
      set: jest.fn().mockResolvedValue(undefined),
    }),
  },
}));

import { AnalyticsEventHandlers } from '../analytics-handlers';

describe('AnalyticsEventHandlers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('persists thumbnail_created via typed prisma.analyticsEvent.create instead of raw SQL', async () => {
    const handlers = new AnalyticsEventHandlers();
    const ts = new Date('2026-12-27T12:00:00Z');

    await handlers.handleThumbnailCreated({
      type: 'thumbnail.created',
      userId: 'user-1',
      timestamp: ts,
      data: {
        thumbnailId: 'thumb-1',
        projectId: 'proj-1',
        size: 12345,
        parameters: { style: 'bold' },
      },
    } as any);

    expect(mockExecuteRaw).not.toHaveBeenCalled();
    expect(mockAnalyticsCreate).toHaveBeenCalledTimes(1);
    expect(mockAnalyticsCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: 'user-1',
        action: 'thumbnail_created',
        resource: 'thumbnail',
        resourceId: 'thumb-1',
        timestamp: ts,
      }),
    });
  });
});
