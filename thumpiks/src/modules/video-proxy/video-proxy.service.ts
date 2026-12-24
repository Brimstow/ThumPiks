import axios from 'axios';
import { Readable } from 'stream';
import { logger } from '../../utils/logger';
import { ytDlpUtil, YtDlpVideoInfo } from './yt-dlp.util';
import { extractFramesFromVideo } from './ffmpeg-frames.util';
import {
  assertSafeExternalUrl,
  SafeUrlError,
} from '../../utils/safe-fetch.util';

export interface VideoInfo {
  title: string;
  duration?: number;
  thumbnail?: string;
  format: string;
  platform: string;
  videoId: string;
  streamUrl?: string;
  uploader?: string;
}

export interface PlatformConfig {
  name: string;
  hosts: ReadonlySet<string>;
  urlPatterns: RegExp[];
  extractVideoId: (parsed: URL) => string | null;
}

/**
 * Video Proxy Service
 *
 * Uses yt-dlp for unified video fetching across 1000+ platforms:
 * - YouTube, Instagram, TikTok, Twitter/X, Twitch, Facebook, Vimeo, Reddit, etc.
 *
 * Architecture:
 * - Tier 1: yt-dlp (primary) - handles all platforms with unified interface
 * - Tier 2: Platform storyboards (fallback) - for quick preview without download
 */
class VideoProxyService {
  private platforms: Map<string, PlatformConfig> = new Map();

  constructor() {
    this.registerBuiltInPlatforms();
  }

  private registerBuiltInPlatforms() {
    // YouTube platform
    this.registerPlatform({
      name: 'youtube',
      hosts: new Set([
        'youtube.com',
        'www.youtube.com',
        'm.youtube.com',
        'youtu.be',
      ]),
      urlPatterns: [
        /^\/embed\/([a-zA-Z0-9_-]{11})(?:\/|$)/,
        /^\/shorts\/([a-zA-Z0-9_-]{11})(?:\/|$)/,
      ],
      extractVideoId: (parsed: URL) => {
        const host = parsed.hostname.toLowerCase();
        if (host === 'youtu.be') {
          const match = parsed.pathname.match(/^\/([a-zA-Z0-9_-]{11})(?:\/|$)/);
          return match?.[1] || null;
        }
        if (parsed.pathname === '/watch') {
          const v = parsed.searchParams.get('v');
          return v && /^[a-zA-Z0-9_-]{11}$/.test(v) ? v : null;
        }
        for (const pattern of this.platforms.get('youtube')!.urlPatterns) {
          const match = parsed.pathname.match(pattern);
          if (match?.[1]) return match[1];
        }
        return null;
      },
    });

    // TikTok platform
    this.registerPlatform({
      name: 'tiktok',
      hosts: new Set([
        'tiktok.com',
        'www.tiktok.com',
        'vm.tiktok.com',
        'm.tiktok.com',
      ]),
      urlPatterns: [/^\/@[\w.-]+\/video\/(\d+)(?:\/|$)/, /^\/t\/(\w+)(?:\/|$)/],
      extractVideoId: (parsed: URL) => {
        const host = parsed.hostname.toLowerCase();
        if (host === 'vm.tiktok.com') {
          const match = parsed.pathname.match(/^\/(\w+)(?:\/|$)/);
          return match?.[1] || null;
        }
        for (const pattern of this.platforms.get('tiktok')!.urlPatterns) {
          const match = parsed.pathname.match(pattern);
          if (match?.[1]) return match[1];
        }
        return null;
      },
    });

    // Instagram platform
    this.registerPlatform({
      name: 'instagram',
      hosts: new Set(['instagram.com', 'www.instagram.com']),
      urlPatterns: [/^\/(?:p|reel|tv)\/([a-zA-Z0-9_-]+)(?:\/|$)/],
      extractVideoId: (parsed: URL) => {
        for (const pattern of this.platforms.get('instagram')!.urlPatterns) {
          const match = parsed.pathname.match(pattern);
          if (match?.[1]) return match[1];
        }
        return null;
      },
    });

    // Twitter/X platform
    this.registerPlatform({
      name: 'twitter',
      hosts: new Set(['twitter.com', 'www.twitter.com', 'x.com', 'www.x.com']),
      urlPatterns: [/^\/\w+\/status\/(\d+)(?:\/|$)/],
      extractVideoId: (parsed: URL) => {
        for (const pattern of this.platforms.get('twitter')!.urlPatterns) {
          const match = parsed.pathname.match(pattern);
          if (match?.[1]) return match[1];
        }
        return null;
      },
    });

    // Twitch platform
    this.registerPlatform({
      name: 'twitch',
      hosts: new Set(['twitch.tv', 'www.twitch.tv', 'clips.twitch.tv']),
      urlPatterns: [/^\/videos\/(\d+)(?:\/|$)/, /^\/\w+\/clip\/(\w+)(?:\/|$)/],
      extractVideoId: (parsed: URL) => {
        if (parsed.hostname.toLowerCase() === 'clips.twitch.tv') {
          const match = parsed.pathname.match(/^\/(\w+)(?:\/|$)/);
          return match?.[1] || null;
        }
        for (const pattern of this.platforms.get('twitch')!.urlPatterns) {
          const match = parsed.pathname.match(pattern);
          if (match?.[1]) return match[1];
        }
        return null;
      },
    });

    // Vimeo platform
    this.registerPlatform({
      name: 'vimeo',
      hosts: new Set(['vimeo.com', 'www.vimeo.com', 'player.vimeo.com']),
      urlPatterns: [/^\/(\d+)(?:\/|$)/, /^\/video\/(\d+)(?:\/|$)/],
      extractVideoId: (parsed: URL) => {
        const host = parsed.hostname.toLowerCase();
        if (host === 'player.vimeo.com') {
          const match = parsed.pathname.match(/^\/video\/(\d+)(?:\/|$)/);
          return match?.[1] || null;
        }
        const match = parsed.pathname.match(/^\/(\d+)(?:\/|$)/);
        return match?.[1] || null;
      },
    });

    // Facebook platform
    this.registerPlatform({
      name: 'facebook',
      hosts: new Set([
        'facebook.com',
        'www.facebook.com',
        'm.facebook.com',
        'fb.watch',
      ]),
      urlPatterns: [/^\/.*\/videos\/(\d+)(?:\/|$)/],
      extractVideoId: (parsed: URL) => {
        const host = parsed.hostname.toLowerCase();
        if (host === 'fb.watch') {
          const match = parsed.pathname.match(/^\/(\w+)(?:\/|$)/);
          return match?.[1] || null;
        }
        if (parsed.pathname === '/watch' || parsed.pathname === '/watch/') {
          const v = parsed.searchParams.get('v');
          return v && /^\d+$/.test(v) ? v : null;
        }
        for (const pattern of this.platforms.get('facebook')!.urlPatterns) {
          const match = parsed.pathname.match(pattern);
          if (match?.[1]) return match[1];
        }
        return null;
      },
    });

    // Reddit platform
    this.registerPlatform({
      name: 'reddit',
      hosts: new Set(['reddit.com', 'www.reddit.com', 'v.redd.it']),
      urlPatterns: [/^\/r\/\w+\/comments\/(\w+)(?:\/|$)/],
      extractVideoId: (parsed: URL) => {
        if (parsed.hostname.toLowerCase() === 'v.redd.it') {
          const match = parsed.pathname.match(/^\/(\w+)(?:\/|$)/);
          return match?.[1] || null;
        }
        for (const pattern of this.platforms.get('reddit')!.urlPatterns) {
          const match = parsed.pathname.match(pattern);
          if (match?.[1]) return match[1];
        }
        return null;
      },
    });
  }

  registerPlatform(config: PlatformConfig) {
    this.platforms.set(config.name, config);
    logger.info(`Registered video platform: ${config.name}`);
  }

  private normalizeVideoUrl(url: string): string | null {
    if (typeof url !== 'string' || !url.trim()) {
      return null;
    }

    const trimmed = url.trim();
    if (trimmed.startsWith('-')) {
      return null;
    }

    // Preserve explicit schemes (https:, http:, javascript:, file:, etc.) so
    // non-http(s) protocols are strictly rejected; prepend https:// only when
    // no scheme is present (e.g., "youtube.com/watch?v=...").
    return /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed)
      ? trimmed
      : `https://${trimmed}`;
  }

  detectPlatform(url: string): { platform: string; videoId: string } | null {
    const normalized = this.normalizeVideoUrl(url);
    if (!normalized) {
      return null;
    }

    let parsed: URL;
    try {
      parsed = new URL(normalized);
    } catch {
      return null;
    }

    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }

    if (parsed.username || parsed.password) {
      return null;
    }

    const host = parsed.hostname.toLowerCase();
    for (const [name, config] of this.platforms) {
      if (!config.hosts.has(host)) {
        continue;
      }
      const videoId = config.extractVideoId(parsed);
      if (videoId) {
        return { platform: name, videoId };
      }
    }
    return null;
  }

  /**
   * Validate a video URL against the exact platform hostname allowlist AND
   * DNS-resolved private/loopback/internal IP checks.
   */
  async validateVideoUrl(
    url: string
  ): Promise<{ platform: string; videoId: string; normalizedUrl: string }> {
    const normalizedUrl = this.normalizeVideoUrl(url);
    if (!normalizedUrl) {
      throw new SafeUrlError('Unsupported video URL or platform');
    }
    const detected = this.detectPlatform(normalizedUrl);
    if (!detected) {
      throw new SafeUrlError('Unsupported video URL or platform');
    }
    await assertSafeExternalUrl(normalizedUrl, { allowHttp: true });
    return { ...detected, normalizedUrl };
  }

  /**
   * Get video info using yt-dlp
   * Works for all 1000+ supported platforms
   */
  async getVideoInfo(url: string): Promise<VideoInfo> {
    const normalizedUrl = this.normalizeVideoUrl(url) ?? url;
    const detected = this.detectPlatform(normalizedUrl);

    try {
      // Use yt-dlp for all platforms
      const ytInfo = await ytDlpUtil.getVideoInfo(normalizedUrl);
      return this.convertYtDlpInfo(ytInfo, detected);
    } catch (error) {
      logger.error(`yt-dlp failed for ${normalizedUrl}`, error as Error);

      // Fallback: Return basic info for YouTube using storyboard API
      if (detected?.platform === 'youtube') {
        return this.getYouTubeStoryboardInfo(detected.videoId);
      }

      throw error;
    }
  }

  /**
   * Get video stream using yt-dlp
   * Works for all 1000+ supported platforms
   */
  async getVideoStream(
    url: string,
    quality?: string
  ): Promise<{ stream: Readable; info: VideoInfo }> {
    const normalizedUrl = this.normalizeVideoUrl(url) ?? url;
    const detected = this.detectPlatform(normalizedUrl);

    try {
      // Get info and stream in parallel
      const [ytInfo, stream] = await Promise.all([
        ytDlpUtil.getVideoInfo(normalizedUrl),
        ytDlpUtil.getVideoStream(
          normalizedUrl,
          quality === 'worst' ? 'worst' : 'best'
        ),
      ]);

      const info = this.convertYtDlpInfo(ytInfo, detected);
      return { stream, info };
    } catch (error) {
      logger.error(
        `Failed to get video stream for ${normalizedUrl}`,
        error as Error
      );
      throw error;
    }
  }

  /**
   * Check if URL is supported by an allowlisted platform.
   */
  async isSupported(url: string): Promise<boolean> {
    return Boolean(this.detectPlatform(url));
  }

  getSupportedPlatforms(): string[] {
    return Array.from(this.platforms.keys());
  }

  /**
   * Convert yt-dlp info to our VideoInfo format
   */
  private convertYtDlpInfo(
    ytInfo: YtDlpVideoInfo,
    detected: { platform: string; videoId: string } | null
  ): VideoInfo {
    return {
      title: ytInfo.title,
      ...(ytInfo.duration !== undefined ? { duration: ytInfo.duration } : {}),
      ...(ytInfo.thumbnail ? { thumbnail: ytInfo.thumbnail } : {}),
      format: 'mp4',
      platform: detected?.platform || ytInfo.extractor_key.toLowerCase(),
      videoId: detected?.videoId || ytInfo.id,
      ...(ytInfo.uploader ? { uploader: ytInfo.uploader } : {}),
    };
  }

  /**
   * Fallback: Get YouTube video info using storyboard/thumbnail API
   * No authentication required, instant response
   */
  private async getYouTubeStoryboardInfo(videoId: string): Promise<VideoInfo> {
    logger.info(`Using YouTube storyboard fallback for ${videoId}`);

    // Try to get basic info from oEmbed API
    try {
      const oembedUrl = `https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${videoId}&format=json`;
      const response = await axios.get(oembedUrl, { timeout: 5000 });

      return {
        title: response.data.title || `YouTube Video ${videoId}`,
        thumbnail: `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`,
        format: 'mp4',
        platform: 'youtube',
        videoId,
        uploader: response.data.author_name,
      };
    } catch {
      // Even oEmbed failed, return minimal info
      return {
        title: `YouTube Video ${videoId}`,
        thumbnail: `https://img.youtube.com/vi/${videoId}/hqdefault.jpg`,
        format: 'mp4',
        platform: 'youtube',
        videoId,
      };
    }
  }

  /**
   * Get selectable video frames for Frame Picker
   * Extracts real frames from the video at evenly-spaced timestamps using
   * ffmpeg (via stream URL from yt-dlp). Returns base64 data URLs at 1280×720.
   * Falls back to YouTube static thumbnails if ffmpeg extraction fails.
   */
  async getVideoFrames(url: string): Promise<{
    frames: { url: string; label: string; width?: number; height?: number }[];
    videoInfo: {
      title: string;
      videoId: string;
      platform: string;
      duration?: number;
      uploader?: string;
    };
  }> {
    const normalizedUrl = this.normalizeVideoUrl(url) ?? url;
    const detected = this.detectPlatform(normalizedUrl);

    // Step 1: Get video info + stream URL via yt-dlp
    const ytInfo = await ytDlpUtil.getVideoInfo(normalizedUrl);
    const info = this.convertYtDlpInfo(ytInfo, detected);

    const videoInfo: {
      title: string;
      videoId: string;
      platform: string;
      duration?: number;
      uploader?: string;
    } = {
      title: info.title,
      videoId: info.videoId,
      platform: info.platform,
    };
    if (info.duration != null) videoInfo.duration = info.duration;
    if (info.uploader) videoInfo.uploader = info.uploader;

    // Step 2: Try real frame extraction via ffmpeg
    if (info.duration && info.duration > 0) {
      try {
        const streamUrl = await ytDlpUtil.getStreamUrl(normalizedUrl, 'best');
        await assertSafeExternalUrl(streamUrl, { allowHttp: true });

        logger.info(`Extracting real frames from ${info.platform} video`, {
          videoId: info.videoId,
          duration: info.duration,
        });

        const extracted = await extractFramesFromVideo(
          streamUrl,
          info.duration,
          8, // 8 frames
          1280, // 1280×720
          720
        );

        const frames = extracted.map(f => ({
          url: `data:image/jpeg;base64,${f.buffer.toString('base64')}`,
          label: f.label,
          width: 1280,
          height: 720,
        }));

        return { frames, videoInfo };
      } catch (ffmpegError) {
        logger.warn(
          `FFmpeg frame extraction failed for ${url}, falling back to thumbnails`,
          ffmpegError as Error
        );
        // Fall through to thumbnail fallback
      }
    }

    // Step 3: Fallback — use platform thumbnails
    const frames: {
      url: string;
      label: string;
      width?: number;
      height?: number;
    }[] = [];

    if (detected?.platform === 'youtube') {
      const videoId = detected.videoId;
      const ytFrames = [
        {
          suffix: 'maxresdefault',
          label: 'Official Thumbnail (HD)',
          w: 1280,
          h: 720,
        },
        {
          suffix: 'sddefault',
          label: 'Official Thumbnail (SD)',
          w: 640,
          h: 480,
        },
        { suffix: '1', label: 'Frame — Early', w: 480, h: 360 },
        { suffix: '2', label: 'Frame — Middle', w: 480, h: 360 },
        { suffix: '3', label: 'Frame — Late', w: 480, h: 360 },
        { suffix: 'hqdefault', label: 'High Quality Default', w: 480, h: 360 },
      ];

      const checks = await Promise.allSettled(
        ytFrames.map(async f => {
          const frameUrl = `https://img.youtube.com/vi/${videoId}/${f.suffix}.jpg`;
          const resp = await axios.head(frameUrl, { timeout: 3000 });
          if (resp.status === 200) {
            return { url: frameUrl, label: f.label, width: f.w, height: f.h };
          }
          throw new Error('not found');
        })
      );

      for (const result of checks) {
        if (result.status === 'fulfilled') {
          frames.push(result.value);
        }
      }
    } else if (ytInfo.thumbnails && ytInfo.thumbnails.length > 0) {
      const seen = new Set<string>();
      const sorted = [...ytInfo.thumbnails]
        .filter(t => t.url && !t.url.includes('storyboard'))
        .sort(
          (a, b) =>
            (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0)
        );

      for (const t of sorted) {
        if (seen.has(t.url)) continue;
        seen.add(t.url);
        const frame: {
          url: string;
          label: string;
          width?: number;
          height?: number;
        } = {
          url: t.url,
          label: t.id || `${t.width || '?'}x${t.height || '?'}`,
        };
        if (t.width != null) frame.width = t.width;
        if (t.height != null) frame.height = t.height;
        frames.push(frame);
        if (frames.length >= 8) break;
      }
    }

    if (ytInfo.thumbnail && !frames.some(f => f.url === ytInfo.thumbnail)) {
      frames.unshift({ url: ytInfo.thumbnail, label: 'Primary Thumbnail' });
    }

    return { frames, videoInfo };
  }

  /**
   * Get YouTube storyboard frames (pre-generated preview images)
   * Useful for quick preview without downloading the video
   */
  async getYouTubeStoryboardFrames(videoId: string): Promise<string[]> {
    // YouTube storyboard sprite URLs
    // These are pre-generated preview images at regular intervals
    const storyboardUrls: string[] = [];

    // L1 = low quality, L2 = medium quality storyboards
    for (let i = 0; i < 4; i++) {
      storyboardUrls.push(
        `https://i.ytimg.com/sb/${videoId}/storyboard3_L2/M${i}.jpg`
      );
    }

    // Also include standard thumbnails as fallback
    const thumbnailQualities = [
      'maxresdefault',
      'sddefault',
      'hqdefault',
      'mqdefault',
      'default',
    ];
    for (const quality of thumbnailQualities) {
      storyboardUrls.push(
        `https://img.youtube.com/vi/${videoId}/${quality}.jpg`
      );
    }

    return storyboardUrls;
  }
}

export const videoProxyService = new VideoProxyService();
export default videoProxyService;
