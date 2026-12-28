jest.mock('sharp', () => jest.requireActual('sharp'));

const mockExportThumbnailForUser = jest.fn();
jest.mock('../thumbnail-export.service', () => {
  const actual = jest.requireActual('../thumbnail-export.service');
  return {
    ...actual,
    exportThumbnailForUser: (...args: unknown[]) =>
      mockExportThumbnailForUser(...args),
  };
});

import sharp from 'sharp';
import {
  exportFeedMockForUser,
  FEED_MOCK_HEIGHT,
  FEED_MOCK_WIDTH,
  renderYouTubeFeedMockPng,
  truncateWithEllipsis,
} from '../thumbnail-feed-mock.service';

describe('thumbnail-feed-mock.service', () => {
  it('renders a 1280x860 dark+light YouTube feed mock PNG with XML-escaped title & duration', async () => {
    const thumbBuf = await sharp({
      create: {
        width: 1280,
        height: 720,
        channels: 3,
        background: { r: 220, g: 38, b: 38 },
      },
    })
      .png()
      .toBuffer();

    const out = await renderYouTubeFeedMockPng({
      thumbnailBuffer: thumbBuf,
      title: 'Q&A: $100 > $10K "REAL TEST" <LIVE>',
      duration: '14:22',
    });

    const meta = await sharp(out).metadata();
    expect(meta.format).toBe('png');
    expect(meta.width).toBe(FEED_MOCK_WIDTH);
    expect(meta.height).toBe(FEED_MOCK_HEIGHT);
    expect(out.length).toBeGreaterThan(5000);
  });

  it('reuses exportThumbnailForUser without deadlocking semaphore', async () => {
    const thumbBuf = await sharp({
      create: {
        width: 1280,
        height: 720,
        channels: 3,
        background: { r: 15, g: 23, b: 42 },
      },
    })
      .png()
      .toBuffer();
    mockExportThumbnailForUser.mockResolvedValueOnce({
      buffer: thumbBuf,
      filename: 'thumbnail-t1.png',
      width: 1280,
      height: 720,
      format: 'png',
    });

    const result = await exportFeedMockForUser('user-1', 't1', {
      title: 'Shipping Fast',
      duration: '09:15',
    });
    expect(mockExportThumbnailForUser).toHaveBeenCalledWith('user-1', 't1', {
      width: 1280,
      height: 720,
      format: 'png',
    });
    expect(result.filename).toBe('feed-mock-t1.png');
    expect(result.width).toBe(1280);
    expect(result.height).toBe(860);
  });

  it('truncates long desktop and mobile titles on word boundaries with ellipsis', () => {
    const title = 'People Say AI Will Replace Devs. 3 of Us Tested It.';
    const desktop = truncateWithEllipsis(title, 42);
    const mobile = truncateWithEllipsis(title, 22);

    expect(desktop.endsWith('...')).toBe(true);
    expect(desktop.length).toBeLessThanOrEqual(42);
    expect(desktop).not.toContain('3 of Us T');
    expect(desktop).toBe('People Say AI Will Replace Devs. 3 of...');

    expect(mobile.endsWith('...')).toBe(true);
    expect(mobile.length).toBeLessThanOrEqual(22);
    expect(mobile).not.toContain('Will Rep');
    expect(mobile).toBe('People Say AI Will...');

    // Edge cases: >52 chars, empty, short, exact, no-space, trailing en-dash, maxChars <= 3
    const longOver52 =
      'How Three Senior Developers Built A Production AI Code Reviewer From Scratch Today';
    expect(truncateWithEllipsis(longOver52, 42).endsWith('...')).toBe(true);
    expect(truncateWithEllipsis(longOver52, 42).length).toBeLessThanOrEqual(42);
    expect(truncateWithEllipsis('   ', 42)).toBe('');
    expect(truncateWithEllipsis('Short Title', 42)).toBe('Short Title');
    expect(truncateWithEllipsis('ExactLength!', 12)).toBe('ExactLength!');
    expect(truncateWithEllipsis('Supercalifragilisticexpialidocious', 15)).toBe(
      'Supercalifra...'
    );
    expect(truncateWithEllipsis('One Two Three – Four Five Six', 18)).toBe(
      'One Two Three...'
    );
    expect(truncateWithEllipsis('Hello World', 3)).toBe('...');
    expect(truncateWithEllipsis('Hello World', Number.NaN)).toBe('');
  });
});
