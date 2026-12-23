import dns from 'dns';
import { videoProxyService } from '../video-proxy.service';
import { SafeUrlError } from '../../../utils/safe-fetch.util';

describe('videoProxyService URL detection & validation', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('accepts scheme-less youtube.com and youtu.be URLs and returns normalizedUrl', async () => {
    jest
      .spyOn(dns.promises, 'lookup')
      .mockResolvedValue([{ address: '142.250.190.78', family: 4 }] as never);

    expect(
      videoProxyService.detectPlatform('youtube.com/watch?v=dQw4w9WgXcQ')
    ).toEqual({
      platform: 'youtube',
      videoId: 'dQw4w9WgXcQ',
    });
    expect(videoProxyService.detectPlatform('youtu.be/dQw4w9WgXcQ')).toEqual({
      platform: 'youtube',
      videoId: 'dQw4w9WgXcQ',
    });

    await expect(
      videoProxyService.validateVideoUrl('youtube.com/watch?v=dQw4w9WgXcQ')
    ).resolves.toEqual({
      platform: 'youtube',
      videoId: 'dQw4w9WgXcQ',
      normalizedUrl: 'https://youtube.com/watch?v=dQw4w9WgXcQ',
    });

    await expect(
      videoProxyService.validateVideoUrl('youtu.be/dQw4w9WgXcQ')
    ).resolves.toEqual({
      platform: 'youtube',
      videoId: 'dQw4w9WgXcQ',
      normalizedUrl: 'https://youtu.be/dQw4w9WgXcQ',
    });
  });

  it.each([
    'javascript:alert(1)',
    'file:///etc/passwd',
    '-flag',
    'https://evil.com/youtube.com/watch?v=dQw4w9WgXcQ',
    'evil.com/youtube.com/watch?v=dQw4w9WgXcQ',
  ])('rejects unsafe/non-allowlisted URL %s', async badUrl => {
    expect(videoProxyService.detectPlatform(badUrl)).toBeNull();
    await expect(videoProxyService.validateVideoUrl(badUrl)).rejects.toThrow(
      SafeUrlError
    );
  });
});
