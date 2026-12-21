import crypto from 'crypto';
import {
  isStrictProduction,
  isDemoBillingAllowed,
  isDemoBillingEmailAllowed,
} from '../env';
import {
  isPrivateOrReservedIp,
  assertSafeExternalUrl,
  SafeUrlError,
} from '../safe-fetch.util';
import { sanitizeSvg } from '../svg-sanitizer.util';
import { verifySvixSignature } from '../svix-webhook.util';
import { validateBase64ImageUpload } from '../image-validation.util';
import { videoProxyService } from '../../modules/video-proxy/video-proxy.service';
import { sanitizeDownloadFilename } from '../../modules/video-proxy/video-proxy.controller';

describe('PR A Live Security Lockdown', () => {
  describe('Demo billing environment guards', () => {
    it('hard-blocks strict production regardless of flags', () => {
      const prodEnv = {
        NODE_ENV: 'production',
        ALLOW_DEMO_BILLING: 'true',
        DEMO_BILLING_ALLOWED_EMAILS: 'owner@thumpiks.com',
      } as NodeJS.ProcessEnv;

      expect(isStrictProduction(prodEnv)).toBe(true);
      expect(isDemoBillingAllowed(prodEnv)).toBe(false);
      expect(isDemoBillingEmailAllowed('owner@thumpiks.com', prodEnv)).toBe(
        false
      );

      const railwayProdEnv = {
        NODE_ENV: 'staging',
        RAILWAY_ENVIRONMENT_NAME: 'production',
        ALLOW_DEMO_BILLING: 'true',
      } as NodeJS.ProcessEnv;

      expect(isStrictProduction(railwayProdEnv)).toBe(true);
      expect(isDemoBillingAllowed(railwayProdEnv)).toBe(false);
      expect(
        isDemoBillingEmailAllowed('owner@thumpiks.com', railwayProdEnv)
      ).toBe(false);
    });

    it('gates staging demo billing behind ALLOW_DEMO_BILLING and optional email list', () => {
      const stagingOff = { NODE_ENV: 'staging' } as NodeJS.ProcessEnv;
      expect(isStrictProduction(stagingOff)).toBe(false);
      expect(isDemoBillingAllowed(stagingOff)).toBe(false);

      const stagingOn = {
        NODE_ENV: 'staging',
        ALLOW_DEMO_BILLING: 'true',
      } as NodeJS.ProcessEnv;
      expect(isDemoBillingAllowed(stagingOn)).toBe(true);
      expect(isDemoBillingEmailAllowed('anyone@example.com', stagingOn)).toBe(
        true
      );

      const stagingAllowlist = {
        NODE_ENV: 'staging',
        ALLOW_DEMO_BILLING: 'true',
        DEMO_BILLING_ALLOWED_EMAILS: 'qa@thumpiks.com, owner@thumpiks.com',
      } as NodeJS.ProcessEnv;
      expect(
        isDemoBillingEmailAllowed('OWNER@thumpiks.com', stagingAllowlist)
      ).toBe(true);
      expect(
        isDemoBillingEmailAllowed('stranger@evil.com', stagingAllowlist)
      ).toBe(false);
      expect(isDemoBillingEmailAllowed(undefined, stagingAllowlist)).toBe(
        false
      );
    });

    it('allows demo billing in development and test', () => {
      expect(
        isDemoBillingAllowed({ NODE_ENV: 'development' } as NodeJS.ProcessEnv)
      ).toBe(true);
      expect(
        isDemoBillingAllowed({ NODE_ENV: 'test' } as NodeJS.ProcessEnv)
      ).toBe(true);
    });
  });

  describe('SSRF IP and URL validation', () => {
    it('flags private, loopback, link-local, metadata, and IPv4-mapped IPv6 addresses', () => {
      const blocked = [
        '127.0.0.1',
        '127.255.255.254',
        '10.0.0.5',
        '172.16.0.1',
        '172.31.255.255',
        '192.168.1.10',
        '169.254.169.254',
        '100.64.0.1',
        '0.0.0.0',
        '224.0.0.1',
        '::1',
        '::',
        'fc00::1',
        'fd12:3456::1',
        'fe80::1',
        '::ffff:127.0.0.1',
        '::ffff:169.254.169.254',
        '::ffff:7f00:1',
        '::ffff:a9fe:a9fe',
      ];
      for (const ip of blocked) {
        expect(isPrivateOrReservedIp(ip)).toBe(true);
      }

      expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);
      expect(isPrivateOrReservedIp('1.1.1.1')).toBe(false);
      expect(isPrivateOrReservedIp('172.15.255.255')).toBe(false);
      expect(isPrivateOrReservedIp('172.32.0.1')).toBe(false);
      expect(isPrivateOrReservedIp('2606:4700:4700::1111')).toBe(false);
    });

    it('blocks dangerous schemes, internal hosts, embedded creds, and metadata IPs', async () => {
      const badUrls = [
        'file:///etc/passwd',
        'http://169.254.169.254/latest/meta-data/',
        'https://169.254.169.254/latest/meta-data/',
        'http://redis.railway.internal:6379/',
        'https://postgres.railway.internal:5432/',
        'http://localhost:8080/health',
        'https://127.0.0.1/admin',
        'https://user:pass@example.com/image.png',
        '-option-injection',
        'not-a-url',
      ];
      for (const url of badUrls) {
        await expect(
          assertSafeExternalUrl(url, { allowHttp: true })
        ).rejects.toThrow(SafeUrlError);
      }
    });
  });

  describe('SVG XSS sanitization', () => {
    it('preserves safe SVG markup while stripping scripts, foreignObject, event handlers, and javascript URIs', () => {
      expect(sanitizeSvg('<svg>...</svg>')).toBe('<svg>...</svg>');

      const safe = sanitizeSvg(
        '<svg viewBox="0 0 100 100"><rect x="0" y="0" width="100" height="100" fill="#fff"/></svg>'
      );
      expect(safe).toContain('<svg');
      expect(safe).toContain('<rect');

      const malicious = sanitizeSvg(
        '<svg onload="alert(1)"><script>alert(2)</script><foreignObject><div>x</div></foreignObject><a href="javascript:alert(3)"><rect onclick="alert(4)" width="10" height="10"/></a></svg>'
      );
      expect(malicious).not.toMatch(/<script/i);
      expect(malicious).not.toMatch(/<foreignObject/i);
      expect(malicious).not.toMatch(/onload/i);
      expect(malicious).not.toMatch(/onclick/i);
      expect(malicious).not.toMatch(/javascript:/i);
    });
  });

  describe('Svix webhook signature verification (Resend)', () => {
    const rawSecret = crypto.randomBytes(24).toString('base64');
    const secret = `whsec_${rawSecret}`;
    const body = Buffer.from(
      JSON.stringify({ type: 'email.bounced', data: { email_id: 'msg_1' } })
    );

    function sign(
      svixId: string,
      timestamp: string,
      payload: Buffer,
      signingKeyBase64: string
    ) {
      const content = `${svixId}.${timestamp}.${payload.toString('utf8')}`;
      const sig = crypto
        .createHmac('sha256', Buffer.from(signingKeyBase64, 'base64'))
        .update(content)
        .digest('base64');
      return `v1,${sig}`;
    }

    it('accepts a valid signature and rejects tampered body, wrong secret, stale timestamp, or missing headers', () => {
      const now = String(Math.floor(Date.now() / 1000));
      const validSig = sign('msg_123', now, body, rawSecret);

      expect(
        verifySvixSignature({
          rawBody: body,
          secret,
          headers: {
            'svix-id': 'msg_123',
            'svix-timestamp': now,
            'svix-signature': validSig,
          },
        }).valid
      ).toBe(true);

      // Tampered payload
      expect(
        verifySvixSignature({
          rawBody: Buffer.from('{"type":"email.complained"}'),
          secret,
          headers: {
            'svix-id': 'msg_123',
            'svix-timestamp': now,
            'svix-signature': validSig,
          },
        }).valid
      ).toBe(false);

      // Wrong secret
      expect(
        verifySvixSignature({
          rawBody: body,
          secret: `whsec_${crypto.randomBytes(24).toString('base64')}`,
          headers: {
            'svix-id': 'msg_123',
            'svix-timestamp': now,
            'svix-signature': validSig,
          },
        }).valid
      ).toBe(false);

      // Stale timestamp (> 5 min)
      const stale = String(Math.floor(Date.now() / 1000) - 600);
      expect(
        verifySvixSignature({
          rawBody: body,
          secret,
          headers: {
            'svix-id': 'msg_123',
            'svix-timestamp': stale,
            'svix-signature': sign('msg_123', stale, body, rawSecret),
          },
        }).valid
      ).toBe(false);

      // Missing headers
      expect(
        verifySvixSignature({ rawBody: body, secret, headers: {} }).valid
      ).toBe(false);
    });
  });

  describe('Base64 image upload validation', () => {
    const pngBuf = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
    ]);
    const jpegBuf = Buffer.from([
      0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0,
    ]);
    const gifBuf = Buffer.from('GIF89a000000', 'ascii');
    const webpBuf = Buffer.from('RIFF0000WEBP', 'ascii');

    it('accepts valid raster images matching magic bytes', () => {
      expect(validateBase64ImageUpload('image/png', pngBuf)).toEqual({
        valid: true,
        mimeType: 'image/png',
      });
      expect(validateBase64ImageUpload('image/jpeg', jpegBuf)).toEqual({
        valid: true,
        mimeType: 'image/jpeg',
      });
      expect(validateBase64ImageUpload('image/jpg', jpegBuf)).toEqual({
        valid: true,
        mimeType: 'image/jpeg',
      });
      expect(validateBase64ImageUpload('image/gif', gifBuf)).toEqual({
        valid: true,
        mimeType: 'image/gif',
      });
      expect(validateBase64ImageUpload('image/webp', webpBuf)).toEqual({
        valid: true,
        mimeType: 'image/webp',
      });
    });

    it('rejects SVG, HTML, mismatched MIME types, and arbitrary bytes', () => {
      expect(
        validateBase64ImageUpload('image/svg+xml', Buffer.from('<svg/>')).valid
      ).toBe(false);
      expect(
        validateBase64ImageUpload('text/html', Buffer.from('<script/>')).valid
      ).toBe(false);
      expect(validateBase64ImageUpload('image/jpeg', pngBuf).valid).toBe(false);
      expect(
        validateBase64ImageUpload('image/png', Buffer.from('not really a png'))
          .valid
      ).toBe(false);
    });
  });

  describe('Video proxy URL allowlist & filename sanitization', () => {
    it('rejects unanchored SSRF bypasses and option-injection strings', () => {
      expect(
        videoProxyService.detectPlatform(
          'http://169.254.169.254/?youtube.com/watch?v=abcdefghijk'
        )
      ).toBeNull();
      expect(
        videoProxyService.detectPlatform(
          'https://evil.com/youtube.com/watch?v=abcdefghijk'
        )
      ).toBeNull();
      expect(videoProxyService.detectPlatform('--exec=id')).toBeNull();
      expect(videoProxyService.detectPlatform('file:///etc/passwd')).toBeNull();
    });

    it('accepts legitimate allowlisted platform URLs', () => {
      expect(
        videoProxyService.detectPlatform(
          'https://www.youtube.com/watch?v=dQw4w9WgXcQ'
        )
      ).toEqual({ platform: 'youtube', videoId: 'dQw4w9WgXcQ' });
      expect(
        videoProxyService.detectPlatform('https://youtu.be/dQw4w9WgXcQ')
      ).toEqual({ platform: 'youtube', videoId: 'dQw4w9WgXcQ' });
      expect(
        videoProxyService.detectPlatform(
          'https://www.tiktok.com/@creator/video/1234567890'
        )
      ).toEqual({ platform: 'tiktok', videoId: '1234567890' });
      expect(
        videoProxyService.detectPlatform(
          'https://www.instagram.com/reel/AbC123_xy/'
        )
      ).toEqual({ platform: 'instagram', videoId: 'AbC123_xy' });
    });

    it('sanitizes Content-Disposition filenames', () => {
      expect(
        sanitizeDownloadFilename('evil\r\nSet-Cookie: a=b"../../x', 'video')
      ).toBe('evilSet-Cookie a=b....x');
      expect(sanitizeDownloadFilename('', 'video')).toBe('video');
      expect(sanitizeDownloadFilename('My Great Video', 'video')).toBe(
        'My Great Video'
      );
    });
  });
});
