jest.mock('sharp', () => jest.requireActual('sharp'));

import sharp from 'sharp';
import {
  AssetValidationError,
  extractYouTubeVideoId,
  fetchYouTubeInspireImage,
  sanitizeAndRasterizeUploadedAsset,
} from '../youtube-inspire.util';

async function makePngDataUri(width: number, height: number): Promise<string> {
  const buf = await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 24, g: 120, b: 220, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
  return `data:image/png;base64,${buf.toString('base64')}`;
}

async function makeJpegBuffer(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 100, g: 100, b: 100 },
    },
  })
    .jpeg()
    .toBuffer();
}

describe('youtube-inspire.util', () => {
  describe('extractYouTubeVideoId', () => {
    it('extracts valid 11-char IDs from supported YouTube URL formats', () => {
      expect(
        extractYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ')
      ).toBe('dQw4w9WgXcQ');
      expect(extractYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ?t=42')).toBe(
        'dQw4w9WgXcQ'
      );
      expect(
        extractYouTubeVideoId('https://youtube.com/shorts/dQw4w9WgXcQ')
      ).toBe('dQw4w9WgXcQ');
      expect(
        extractYouTubeVideoId('https://www.youtube.com/embed/dQw4w9WgXcQ')
      ).toBe('dQw4w9WgXcQ');
      expect(extractYouTubeVideoId('dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    });

    it('rejects non-YouTube hosts (SSRF guard) and invalid IDs', () => {
      expect(
        extractYouTubeVideoId('http://127.0.0.1:8080/watch?v=dQw4w9WgXcQ')
      ).toBeNull();
      expect(
        extractYouTubeVideoId('https://evil.example/dQw4w9WgXcQ')
      ).toBeNull();
      expect(
        extractYouTubeVideoId('https://youtube.com/watch?v=short')
      ).toBeNull();
      expect(extractYouTubeVideoId('file:///etc/passwd')).toBeNull();
    });
  });

  describe('fetchYouTubeInspireImage', () => {
    it('guards against YouTube 120x90 grey-box placeholder and falls back to sddefault', async () => {
      const tinyPlaceholder = await makeJpegBuffer(120, 90);
      const validSd = await makeJpegBuffer(640, 480);
      const seenUrls: string[] = [];

      const mockFetch = jest.fn(async (url: string | URL | Request) => {
        const u = String(url);
        seenUrls.push(u);
        if (u.endsWith('/maxresdefault.jpg')) {
          return new Response(new Uint8Array(tinyPlaceholder), { status: 200 });
        }
        return new Response(new Uint8Array(validSd), { status: 200 });
      }) as unknown as typeof fetch;

      const result = await fetchYouTubeInspireImage(
        'https://youtu.be/dQw4w9WgXcQ',
        {
          fetchImpl: mockFetch,
        }
      );

      expect(seenUrls).toEqual([
        'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg',
        'https://i.ytimg.com/vi/dQw4w9WgXcQ/sddefault.jpg',
      ]);
      expect(result.size).toBe('sddefault');
      expect(result.width).toBe(640);
      expect(result.height).toBe(480);
      expect(result.dataUri.startsWith('data:image/jpeg;base64,')).toBe(true);
    });

    it('rejects non-YouTube URLs before calling fetch', async () => {
      const mockFetch = jest.fn() as unknown as typeof fetch;
      await expect(
        fetchYouTubeInspireImage('http://169.254.169.254/latest/meta-data/', {
          fetchImpl: mockFetch,
        })
      ).rejects.toThrow(AssetValidationError);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('sanitizeAndRasterizeUploadedAsset', () => {
    it('accepts valid PNG raster assets', async () => {
      const uri = await makePngDataUri(64, 64);
      const result = await sanitizeAndRasterizeUploadedAsset(uri, 'face');
      expect(result.mimeType).toBe('image/png');
      expect(result.width).toBe(64);
      expect(result.wasRasterizedSvg).toBe(false);
    });

    it('rasterizes clean SVG logos to PNG', async () => {
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect width="120" height="60" fill="#2563eb"/></svg>';
      const uri = `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`;
      const result = await sanitizeAndRasterizeUploadedAsset(uri, 'logo');
      expect(result.wasRasterizedSvg).toBe(true);
      expect(result.mimeType).toBe('image/png');
      expect(result.dataUri.startsWith('data:image/png;base64,')).toBe(true);
    });

    it('rejects SVG XXE / script / external href vectors and SVG outside logo slot', async () => {
      const xssSvg =
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
      const xxeSvg =
        '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg>&xxe;</svg>';
      const extSvg =
        '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://evil.example/x.png"/></svg>';
      const cleanSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="10"/></svg>';

      for (const bad of [xssSvg, xxeSvg, extSvg]) {
        const uri = `data:image/svg+xml;base64,${Buffer.from(bad).toString('base64')}`;
        await expect(
          sanitizeAndRasterizeUploadedAsset(uri, 'logo')
        ).rejects.toThrow(AssetValidationError);
      }

      const cleanUri = `data:image/svg+xml;base64,${Buffer.from(cleanSvg).toString('base64')}`;
      await expect(
        sanitizeAndRasterizeUploadedAsset(cleanUri, 'face')
      ).rejects.toThrow(AssetValidationError);
    });

    it('rejects SVG local-file <image href>, XML comments, and extreme aspect-ratio OOM bombs', async () => {
      const localFileSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><image href="/etc/passwd" width="100" height="100"/></svg>';
      const relFileSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><image xlink:href="../secret.svg" width="100" height="100"/></svg>';
      const commentBypassSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><!-- decoy --></svg>';
      const bombSvg =
        '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="100000"><rect width="1" height="100000" fill="#000"/></svg>';

      for (const bad of [localFileSvg, relFileSvg, commentBypassSvg, bombSvg]) {
        const uri = `data:image/svg+xml;base64,${Buffer.from(bad).toString('base64')}`;
        await expect(
          sanitizeAndRasterizeUploadedAsset(uri, 'logo')
        ).rejects.toThrow(AssetValidationError);
      }
    });
  });
});
