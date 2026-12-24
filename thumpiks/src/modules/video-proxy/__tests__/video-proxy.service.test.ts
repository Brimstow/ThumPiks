import dns from 'dns';
import axios from 'axios';
import { PassThrough } from 'stream';
import { Request, Response } from 'express';
import { videoProxyService } from '../video-proxy.service';
import { VideoProxyController } from '../video-proxy.controller';
import { ytDlpUtil, YtDlpVideoInfo } from '../yt-dlp.util';
import * as ffmpegFramesUtil from '../ffmpeg-frames.util';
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

describe('scheme-less video URL normalization downstream', () => {
  const sampleYtInfo: YtDlpVideoInfo = {
    id: 'dQw4w9WgXcQ',
    title: 'Sample Video',
    duration: 120,
    extractor: 'youtube',
    extractor_key: 'Youtube',
    webpage_url: 'https://youtube.com/watch?v=dQw4w9WgXcQ',
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('passes normalized https URL to ytDlpUtil.getVideoInfo for scheme-less link', async () => {
    const ytInfoSpy = jest
      .spyOn(ytDlpUtil, 'getVideoInfo')
      .mockResolvedValueOnce(sampleYtInfo);

    await videoProxyService.getVideoInfo('youtube.com/watch?v=dQw4w9WgXcQ');

    expect(ytInfoSpy).toHaveBeenCalledWith(
      'https://youtube.com/watch?v=dQw4w9WgXcQ'
    );
  });

  it('VideoProxyController.getVideoInfo passes normalized https URL to videoProxyService.getVideoInfo', async () => {
    jest
      .spyOn(dns.promises, 'lookup')
      .mockResolvedValue([{ address: '142.250.190.78', family: 4 }] as never);
    const serviceSpy = jest
      .spyOn(videoProxyService, 'getVideoInfo')
      .mockResolvedValueOnce({
        title: 'Sample Video',
        format: 'mp4',
        platform: 'youtube',
        videoId: 'dQw4w9WgXcQ',
      });

    const controller = new VideoProxyController();
    const req = {
      query: { url: 'youtube.com/watch?v=dQw4w9WgXcQ' },
    } as unknown as Request;
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    } as unknown as Response;

    await controller.getVideoInfo(req, res);

    expect(serviceSpy).toHaveBeenCalledWith(
      'https://youtube.com/watch?v=dQw4w9WgXcQ'
    );
  });

  it('VideoProxyController.streamVideo passes normalized https URL to ytDlpUtil.getStreamUrl and ytDlpUtil.getVideoInfo', async () => {
    jest
      .spyOn(dns.promises, 'lookup')
      .mockResolvedValue([{ address: '142.250.190.78', family: 4 }] as never);
    const streamUrlSpy = jest
      .spyOn(ytDlpUtil, 'getStreamUrl')
      .mockResolvedValueOnce('https://cdn.example.com/video.mp4');
    const ytInfoSpy = jest
      .spyOn(ytDlpUtil, 'getVideoInfo')
      .mockResolvedValueOnce(sampleYtInfo);

    const upstreamStream = new PassThrough();
    upstreamStream.end();
    jest.spyOn(axios, 'get').mockResolvedValueOnce({
      status: 200,
      headers: { 'content-type': 'video/mp4', 'content-length': '0' },
      data: upstreamStream,
    } as never);

    const controller = new VideoProxyController();
    const req = {
      query: { url: 'youtube.com/watch?v=dQw4w9WgXcQ' },
      headers: {},
    } as unknown as Request;
    const resStream = new PassThrough() as PassThrough & {
      status: jest.Mock;
      json: jest.Mock;
      setHeader: jest.Mock;
      headersSent: boolean;
    };
    resStream.status = jest.fn().mockReturnThis();
    resStream.json = jest.fn().mockReturnThis();
    resStream.setHeader = jest.fn();
    resStream.headersSent = false;

    await controller.streamVideo(req, resStream as unknown as Response);

    expect(streamUrlSpy).toHaveBeenCalledWith(
      'https://youtube.com/watch?v=dQw4w9WgXcQ',
      'best'
    );
    expect(ytInfoSpy).toHaveBeenCalledWith(
      'https://youtube.com/watch?v=dQw4w9WgXcQ'
    );
  });

  it('videoProxyService.getVideoFrames passes normalized https URL to ytDlpUtil.getVideoInfo and ytDlpUtil.getStreamUrl', async () => {
    jest
      .spyOn(dns.promises, 'lookup')
      .mockResolvedValue([{ address: '142.250.190.78', family: 4 }] as never);
    const ytInfoSpy = jest
      .spyOn(ytDlpUtil, 'getVideoInfo')
      .mockResolvedValueOnce(sampleYtInfo);
    const streamUrlSpy = jest
      .spyOn(ytDlpUtil, 'getStreamUrl')
      .mockResolvedValueOnce('https://cdn.example.com/video.mp4');
    jest
      .spyOn(ffmpegFramesUtil, 'extractFramesFromVideo')
      .mockResolvedValueOnce([]);

    await videoProxyService.getVideoFrames('youtube.com/watch?v=dQw4w9WgXcQ');

    expect(ytInfoSpy).toHaveBeenCalledWith(
      'https://youtube.com/watch?v=dQw4w9WgXcQ'
    );
    expect(streamUrlSpy).toHaveBeenCalledWith(
      'https://youtube.com/watch?v=dQw4w9WgXcQ',
      'best'
    );
  });
});
