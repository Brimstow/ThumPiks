jest.mock('sharp', () => jest.requireActual('sharp'));

import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Response } from 'express';
import { Resvg } from '@resvg/resvg-js';
import type { PrismaClient } from '@prisma/client';
import type { AuthRequest } from '../../../types/auth';
import {
  CustomFontError,
  sanitizeAndRewriteSfntFont,
} from '../custom-font-sfnt.util';
import {
  measureBundledTextWidth,
  renderLayeredPreviewPng,
} from '../thumbnail-layered-compositor.service';
import {
  FontRateLimitError,
  FontSanitizerBusyError,
  LocalForkFontSanitizer,
  RemoteWorkerFontSanitizer,
  getFontSanitizerClient,
  resetFontSanitizerGuardsForTesting,
  setFontSanitizerClientForTesting,
} from '../font-sanitizer.service';
import {
  getFontUploadCooldownSeconds,
  recordFontSecuritySignal,
  resetFontSecOpsStateForTesting,
} from '../font-secops-alert.service';

const mockRoute = jest.fn().mockResolvedValue(undefined);
const mockRouteWithResult = jest
  .fn()
  .mockResolvedValue({ enabled: true, delivered: 1, failed: 0 });
jest.mock('../../../services/notification-router.service', () => ({
  NotificationRouter: {
    getInstance: () => ({
      route: mockRoute,
      routeWithResult: mockRouteWithResult,
    }),
  },
}));

const mockCloudinary = {
  uploadFromBuffer: jest.fn(),
  delete: jest.fn(),
  getPrivateDownloadUrl: jest.fn(
    (publicId: string) =>
      `https://api.cloudinary.com/v1_1/demo/raw/download?public_id=${encodeURIComponent(publicId)}&signature=abc`
  ),
};
jest.mock('../../storage/cloudinary.provider', () => ({
  getCloudinaryProvider: () => mockCloudinary,
}));

const mockGetCurrentSubscription = jest.fn();
jest.mock('../../subscription/subscription.service', () => ({
  getCurrentSubscription: (...args: unknown[]) =>
    mockGetCurrentSubscription(...args),
}));

const mockSafeFetchBuffer = jest.fn();
jest.mock('../../../utils/safe-fetch.util', () => {
  const actual = jest.requireActual('../../../utils/safe-fetch.util');
  return {
    ...actual,
    safeFetchBuffer: (...args: unknown[]) => mockSafeFetchBuffer(...args),
  };
});

const mockBrandKitSvc = {
  countCustomFonts: jest.fn(),
  createCustomFontWithCap: jest.fn(),
  listCustomFonts: jest.fn(),
  getCustomFontForUser: jest.fn(),
  deleteCustomFont: jest.fn(),
  verifyUserOwnsCustomFontAlias: jest.fn(),
  addFont: jest.fn(),
  updateFont: jest.fn(),
  deleteFont: jest.fn(),
  createTypographyStyleWithCap: jest.fn(),
};
jest.mock('../../brand-kit/brand-kit.service', () => {
  const actual = jest.requireActual('../../brand-kit/brand-kit.service');
  return {
    ...actual,
    getBrandKitService: () => mockBrandKitSvc,
  };
});

import {
  BrandKitService,
  CUSTOM_UPLOAD_FONT_ROLE,
} from '../../brand-kit/brand-kit.service';
import {
  addFont,
  createTypographyStyle,
  deleteCustomFont,
  getCustomFontFile,
  listCustomFonts,
  updateFont,
  uploadCustomFont,
} from '../../brand-kit/brand-kit.controller';

const ANTON_FONT_PATH = path.resolve(
  __dirname,
  '../../../../assets/fonts/Anton-Regular.ttf'
);
const TEST_ALIAS = 'tp_u_0123456789abcdef';

function parseSfntTables(
  buf: Buffer
): Map<string, { offset: number; length: number; checksum: number }> {
  const numTables = buf.readUInt16BE(4);
  const map = new Map<
    string,
    { offset: number; length: number; checksum: number }
  >();
  for (let i = 0; i < numTables; i++) {
    const base = 12 + i * 16;
    map.set(buf.toString('ascii', base, base + 4), {
      checksum: buf.readUInt32BE(base + 4),
      offset: buf.readUInt32BE(base + 8),
      length: buf.readUInt32BE(base + 12),
    });
  }
  return map;
}

function calcTableChecksum(buf: Buffer): number {
  let sum = 0;
  const paddedLen = Math.ceil(buf.length / 4) * 4;
  for (let i = 0; i < paddedLen; i += 4) {
    let val = 0;
    for (let j = 0; j < 4; j++) {
      const idx = i + j;
      val = (val << 8) | (idx < buf.length ? buf[idx]! : 0);
    }
    sum = (sum + (val >>> 0)) >>> 0;
  }
  return sum >>> 0;
}

/** Rebuilds a test SFNT buffer with custom injected tables or mutated table bytes. */
function cloneFontWithMutation(
  src: Buffer,
  options: {
    mutateTable?: (tag: string, data: Buffer) => Buffer;
    extraTables?: Array<{ tag: string; data: Buffer }>;
  }
): Buffer {
  const tables = parseSfntTables(src);
  const byTag = new Map<string, Buffer>();
  for (const [tag, rec] of tables.entries()) {
    let data: Buffer = Buffer.from(
      src.subarray(rec.offset, rec.offset + rec.length)
    );
    if (options.mutateTable) {
      data = Buffer.from(options.mutateTable(tag, data));
    }
    byTag.set(tag, data);
  }
  if (options.extraTables) {
    for (const extra of options.extraTables) {
      byTag.set(extra.tag, extra.data);
    }
  }
  const items: Array<{ tag: string; data: Buffer }> = Array.from(
    byTag.entries()
  ).map(([tag, data]) => ({ tag, data }));
  items.sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));

  const header = Buffer.alloc(12);
  header.writeUInt32BE(src.readUInt32BE(0), 0);
  header.writeUInt16BE(items.length, 4);
  const dir = Buffer.alloc(items.length * 16);
  const payloads: Buffer[] = [];
  let offset = 12 + items.length * 16;

  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    const rem = it.data.length % 4;
    const padded =
      rem === 0 ? it.data : Buffer.concat([it.data, Buffer.alloc(4 - rem)]);
    const base = i * 16;
    dir.write(it.tag, base, 4, 'ascii');
    dir.writeUInt32BE(calcTableChecksum(it.data), base + 4);
    dir.writeUInt32BE(offset, base + 8);
    dir.writeUInt32BE(it.data.length, base + 12);
    payloads.push(padded);
    offset += padded.length;
  }

  return Buffer.concat([header, dir, ...payloads]);
}

interface MockRes {
  statusCode: number;
  body: unknown;
  setHeader: jest.Mock;
  getHeaders: () => Record<string, string>;
  status: jest.Mock;
  json: jest.Mock;
  send: jest.Mock;
}

function makeMockRes(): MockRes {
  const headers: Record<string, string> = {};
  const res: MockRes = {
    statusCode: 200,
    body: undefined,
    setHeader: jest.fn((k: string, v: string) => {
      headers[k.toLowerCase()] = v;
    }),
    getHeaders: () => headers,
    status: jest.fn((code: number) => {
      res.statusCode = code;
      return res;
    }),
    json: jest.fn((data: unknown) => {
      res.body = data;
      return res;
    }),
    send: jest.fn((data: unknown) => {
      res.body = data;
      return res;
    }),
  };
  return res;
}

describe('Wave 3C-3: Sandboxed Custom Font Uploads', () => {
  const antonBuf = fs.readFileSync(ANTON_FONT_PATH);

  beforeEach(() => {
    jest.clearAllMocks();
    resetFontSecOpsStateForTesting();
    resetFontSanitizerGuardsForTesting();
    setFontSanitizerClientForTesting(null);
    delete process.env.FEATURE_TYPOGRAPHY_CUSTOM_FONTS;
    delete process.env.FONT_SANITIZER_URL;
    delete process.env.FONT_SANITIZER_SECRET;
    delete process.env.FONT_SANITIZER_REQUIRE_OTS;
  });

  afterAll(() => {
    setFontSanitizerClientForTesting(null);
    resetFontSanitizerGuardsForTesting();
    resetFontSecOpsStateForTesting();
  });

  describe('SFNT Validator, Allowlist Rebuilder & name-Table Rewriter', () => {
    it('rewrites bundled Anton-Regular.ttf name table to tp_u_<16hex>, updates checksums, and renders ink via resvg', () => {
      const result = sanitizeAndRewriteSfntFont(antonBuf, TEST_ALIAS);
      expect(result.format).toBe('ttf');
      expect(result.glyphCount).toBeGreaterThan(0);
      expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);

      // Verify whole-file checksum invariant (0xB1B0AFBA)
      expect(calcTableChecksum(result.buffer)).toBe(0xb1b0afba);

      // Verify rewritten `name` table contains alias and strips original "Anton"
      const tables = parseSfntTables(result.buffer);
      const nameRec = tables.get('name')!;
      const nameSlice = result.buffer.subarray(
        nameRec.offset,
        nameRec.offset + nameRec.length
      );
      expect(nameSlice.toString('latin1')).toContain(TEST_ALIAS);
      expect(nameSlice.toString('latin1')).not.toContain('Anton');

      // Real @resvg/resvg-js render using ONLY rewritten font file & alias family
      const tmpPath = path.join(os.tmpdir(), `${TEST_ALIAS}-verify.ttf`);
      fs.writeFileSync(tmpPath, result.buffer);
      try {
        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="96"><text x="128" y="68" text-anchor="middle" font-family="${TEST_ALIAS}" font-size="48" fill="#ffffff">AaBb</text></svg>`;
        const resvg = new Resvg(svg, {
          fitTo: { mode: 'width', value: 256 },
          font: {
            fontFiles: [tmpPath],
            loadSystemFonts: false,
            defaultFontFamily: TEST_ALIAS,
          },
        });
        const rendered = resvg.render();
        let ink = 0;
        for (let i = 3; i < rendered.pixels.length; i += 4) {
          if (rendered.pixels[i]! > 20) ink++;
        }
        expect(ink).toBeGreaterThan(100);
      } finally {
        fs.unlinkSync(tmpPath);
      }
    });

    it('strips disallowed tables (DSIG, COLR, unknown)', () => {
      const polluted = cloneFontWithMutation(antonBuf, {
        extraTables: [
          { tag: 'DSIG', data: Buffer.from('01234567', 'ascii') },
          { tag: 'COLR', data: Buffer.from('ABCDEFGH', 'ascii') },
          { tag: 'ZZZ!', data: Buffer.from('XXXXXXXX', 'ascii') },
        ],
      });
      const res = sanitizeAndRewriteSfntFont(polluted, TEST_ALIAS);
      const outTables = parseSfntTables(res.buffer);
      expect(outTables.has('DSIG')).toBe(false);
      expect(outTables.has('COLR')).toBe(false);
      expect(outTables.has('ZZZ!')).toBe(false);
    });

    it.each([0x0002, 0x0102, 0x0202, 0x0200])(
      'rejects restricted OS/2.fsType bitmask 0x%s',
      fsType => {
        const restricted = cloneFontWithMutation(antonBuf, {
          mutateTable: (tag, data) => {
            if (tag === 'OS/2') {
              data.writeUInt16BE(fsType, 8);
            }
            return data;
          },
        });
        expect(() =>
          sanitizeAndRewriteSfntFont(restricted, TEST_ALIAS)
        ).toThrow(
          expect.objectContaining({
            code: 'FONT_LICENSE_RESTRICTED',
            statusCode: 422,
          })
        );
      }
    );

    it.each([0x0000, 0x0004, 0x0008])(
      'allows permissive OS/2.fsType 0x%s',
      fsType => {
        const ok = cloneFontWithMutation(antonBuf, {
          mutateTable: (tag, data) => {
            if (tag === 'OS/2') {
              data.writeUInt16BE(fsType, 8);
            }
            return data;
          },
        });
        expect(sanitizeAndRewriteSfntFont(ok, TEST_ALIAS).format).toBe('ttf');
      }
    );

    it('allows static fonts containing an OpenType STAT table', () => {
      const staticWithStat = cloneFontWithMutation(antonBuf, {
        extraTables: [{ tag: 'STAT', data: Buffer.alloc(20) }],
      });
      expect(
        sanitizeAndRewriteSfntFont(staticWithStat, TEST_ALIAS).format
      ).toBe('ttf');
    });

    it('rejects variable font (fvar) benignly with NO exploitSignal', () => {
      const varFont = cloneFontWithMutation(antonBuf, {
        extraTables: [{ tag: 'fvar', data: Buffer.alloc(16) }],
      });
      try {
        sanitizeAndRewriteSfntFont(varFont, TEST_ALIAS);
        fail('Expected variable font rejection');
      } catch (err) {
        expect(err).toBeInstanceOf(CustomFontError);
        const cErr = err as CustomFontError;
        expect(cErr.code).toBe('VARIABLE_FONT_NOT_SUPPORTED');
        expect(cErr.statusCode).toBe(422);
        expect(cErr.exploitSignal).toBeUndefined();
      }
    });

    it('flags SVG table containing <!DOCTYPE or <!ENTITY with svg_xxe_payload exploitSignal', () => {
      const evil = cloneFontWithMutation(antonBuf, {
        extraTables: [
          {
            tag: 'SVG ',
            data: Buffer.from(
              '<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg/>',
              'utf8'
            ),
          },
        ],
      });
      try {
        sanitizeAndRewriteSfntFont(evil, TEST_ALIAS);
        fail('Expected SVG XXE rejection');
      } catch (err) {
        expect(err).toBeInstanceOf(CustomFontError);
        const cErr = err as CustomFontError;
        expect(cErr.code).toBe('FONT_SECURITY_REJECTED');
        expect(cErr.exploitSignal).toBe('svg_xxe_payload');
      }
    });

    it('rejects fonts with maxp.numGlyphs > 16384 or cmap subtables > 16', () => {
      const tooManyGlyphs = cloneFontWithMutation(antonBuf, {
        mutateTable: (tag, data) => {
          if (tag === 'maxp') data.writeUInt16BE(20_000, 4);
          return data;
        },
      });
      expect(() =>
        sanitizeAndRewriteSfntFont(tooManyGlyphs, TEST_ALIAS)
      ).toThrow(expect.objectContaining({ code: 'FONT_TOO_COMPLEX' }));

      const tooManyCmaps = cloneFontWithMutation(antonBuf, {
        mutateTable: (tag, data) => {
          if (tag === 'cmap') data.writeUInt16BE(17, 2);
          return data;
        },
      });
      expect(() =>
        sanitizeAndRewriteSfntFont(tooManyCmaps, TEST_ALIAS)
      ).toThrow(expect.objectContaining({ code: 'FONT_TOO_COMPLEX' }));
    });
  });

  describe('AI-SecOps Alerting & Cooldowns', () => {
    it('applies 15-min upload cooldown and emits redacted alert immediately on svg_xxe_payload', async () => {
      await recordFontSecuritySignal({
        userId: 'user-ultra-1',
        signal: 'svg_xxe_payload',
      });
      expect(getFontUploadCooldownSeconds('user-ultra-1')).toBeGreaterThan(800);
      expect(mockRouteWithResult).toHaveBeenCalledTimes(1);
      const callArg = mockRouteWithResult.mock.calls[0]![0];
      expect(callArg.eventKey).toBe('secops.font_threat');
      expect(callArg.metadata.category).toBe('aiops-secops-font');
      expect(JSON.stringify(callArg)).not.toContain('user-ultra-1');
    });

    it('escalates only after 5 malformed_binary signals within 15 minutes', async () => {
      for (let i = 0; i < 4; i++) {
        await recordFontSecuritySignal({
          userId: 'user-bad-bin',
          signal: 'malformed_binary',
        });
      }
      expect(mockRouteWithResult).not.toHaveBeenCalled();
      expect(getFontUploadCooldownSeconds('user-bad-bin')).toBe(0);

      await recordFontSecuritySignal({
        userId: 'user-bad-bin',
        signal: 'malformed_binary',
      });
      expect(mockRouteWithResult).toHaveBeenCalledTimes(1);
      expect(mockRouteWithResult.mock.calls[0]![0].metadata.signal).toBe(
        'repeated_malformed_binary'
      );
      expect(getFontUploadCooldownSeconds('user-bad-bin')).toBeGreaterThan(0);
    });

    it('requires 2 worker_timeout_sigkill signals in 15 min and does not suppress alerts when all channels fail', async () => {
      await recordFontSecuritySignal({
        userId: 'user-slow-fork',
        signal: 'worker_timeout_sigkill',
      });
      expect(mockRouteWithResult).not.toHaveBeenCalled();
      expect(getFontUploadCooldownSeconds('user-slow-fork')).toBe(0);

      // Simulate all channels failing silently (routeWithResult returns delivered: 0) — dedupe must NOT be locked in
      mockRouteWithResult.mockResolvedValueOnce({
        enabled: true,
        delivered: 0,
        failed: 1,
      });
      await recordFontSecuritySignal({
        userId: 'user-slow-fork',
        signal: 'worker_timeout_sigkill',
      });
      expect(mockRouteWithResult).toHaveBeenCalledTimes(1);
      expect(getFontUploadCooldownSeconds('user-slow-fork')).toBeGreaterThan(0);

      // Subsequent alert retries because previous delivery had delivered === 0
      mockRouteWithResult.mockResolvedValueOnce({
        enabled: true,
        delivered: 1,
        failed: 0,
      });
      await recordFontSecuritySignal({
        userId: 'user-slow-fork',
        signal: 'worker_timeout_sigkill',
      });
      expect(mockRouteWithResult).toHaveBeenCalledTimes(2);
      // Now that at least one channel succeeded, dedupe suppresses duplicate alert
      await recordFontSecuritySignal({
        userId: 'user-slow-fork',
        signal: 'worker_timeout_sigkill',
      });
      expect(mockRouteWithResult).toHaveBeenCalledTimes(2);
    });
  });

  describe('FontSanitizerClient (Option A & Option B)', () => {
    it('LocalForkFontSanitizer smoke-renders rewritten Anton-Regular.ttf in forked child process', async () => {
      const client = new LocalForkFontSanitizer();
      const res = await client.sanitizeAndSmokeTest({
        buffer: antonBuf,
        alias: TEST_ALIAS,
        userId: 'user-fork-ok',
      });
      expect(res.format).toBe('ttf');
      expect(res.buffer.length).toBeGreaterThan(1000);
    }, 15_000);

    it('enforces per-user hourly limit (10/hr) and in-flight lock', async () => {
      const origFetch = global.fetch;
      let releaseFirst!: () => void;
      global.fetch = jest.fn(
        () =>
          new Promise<Response>(resolve => {
            releaseFirst = () =>
              resolve({
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                  bufferBase64: antonBuf.toString('base64'),
                  format: 'ttf',
                  sha256: 'a'.repeat(64),
                  glyphCount: 10,
                  otsSanitized: true,
                }),
              } as unknown as Response);
          })
      ) as unknown as typeof fetch;

      try {
        const remote = new RemoteWorkerFontSanitizer(
          'https://sanitizer.internal',
          'shared-secret'
        );
        const p1 = remote.sanitizeAndSmokeTest({
          buffer: antonBuf,
          alias: TEST_ALIAS,
          userId: 'user-inflight',
        });
        await expect(
          remote.sanitizeAndSmokeTest({
            buffer: antonBuf,
            alias: TEST_ALIAS,
            userId: 'user-inflight',
          })
        ).rejects.toThrow(FontRateLimitError);
        releaseFirst();
        await p1;

        // Exhaust remaining 9 hourly slots quickly
        (global.fetch as jest.Mock).mockResolvedValue({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            bufferBase64: antonBuf.toString('base64'),
            format: 'ttf',
            sha256: 'a'.repeat(64),
            glyphCount: 10,
            otsSanitized: true,
          }),
        });
        for (let i = 0; i < 9; i++) {
          await remote.sanitizeAndSmokeTest({
            buffer: antonBuf,
            alias: TEST_ALIAS,
            userId: 'user-inflight',
          });
        }
        await expect(
          remote.sanitizeAndSmokeTest({
            buffer: antonBuf,
            alias: TEST_ALIAS,
            userId: 'user-inflight',
          })
        ).rejects.toMatchObject({ code: 'FONT_RATE_LIMITED', statusCode: 429 });
      } finally {
        global.fetch = origFetch;
      }
    });

    it('enforces container semaphore (maxConcurrent = 2 -> 503 FONT_SANITIZER_BUSY)', async () => {
      const origFetch = global.fetch;
      const resolvers: Array<() => void> = [];
      global.fetch = jest.fn(
        () =>
          new Promise<Response>(resolve => {
            resolvers.push(() =>
              resolve({
                ok: true,
                status: 200,
                headers: new Headers(),
                json: async () => ({
                  bufferBase64: antonBuf.toString('base64'),
                  format: 'ttf',
                  sha256: 'a'.repeat(64),
                  glyphCount: 10,
                  otsSanitized: true,
                }),
              } as unknown as Response)
            );
          })
      ) as unknown as typeof fetch;

      try {
        const remote = new RemoteWorkerFontSanitizer(
          'https://sanitizer.internal',
          'shared-secret'
        );
        const p1 = remote.sanitizeAndSmokeTest({
          buffer: antonBuf,
          alias: TEST_ALIAS,
          userId: 'sem-1',
        });
        const p2 = remote.sanitizeAndSmokeTest({
          buffer: antonBuf,
          alias: TEST_ALIAS,
          userId: 'sem-2',
        });
        await expect(
          remote.sanitizeAndSmokeTest({
            buffer: antonBuf,
            alias: TEST_ALIAS,
            userId: 'sem-3',
          })
        ).rejects.toBeInstanceOf(FontSanitizerBusyError);

        resolvers.forEach(r => r());
        await Promise.all([p1, p2]);
      } finally {
        global.fetch = origFetch;
      }
    });

    it('selects RemoteWorkerFontSanitizer when FONT_SANITIZER_URL is set and fails closed without secret', () => {
      process.env.FONT_SANITIZER_URL = 'https://worker.example.com';
      delete process.env.FONT_SANITIZER_SECRET;
      expect(() => getFontSanitizerClient()).toThrow(
        expect.objectContaining({
          code: 'FONT_SANITIZER_MISCONFIGURED',
          statusCode: 503,
        })
      );

      process.env.FONT_SANITIZER_SECRET = 'top-secret';
      expect(getFontSanitizerClient()).toBeInstanceOf(
        RemoteWorkerFontSanitizer
      );
    });

    it('fails closed in production when FONT_SANITIZER_URL is unset unless FONT_SANITIZER_ALLOW_LOCAL_FORK=true', () => {
      const prevEnv = process.env.NODE_ENV;
      const prevAllow = process.env.FONT_SANITIZER_ALLOW_LOCAL_FORK;
      process.env.NODE_ENV = 'production';
      delete process.env.FONT_SANITIZER_URL;
      delete process.env.FONT_SANITIZER_ALLOW_LOCAL_FORK;
      try {
        expect(() => getFontSanitizerClient()).toThrow(
          expect.objectContaining({
            code: 'FONT_SANITIZER_NOT_CONFIGURED',
            statusCode: 503,
          })
        );
        process.env.FONT_SANITIZER_ALLOW_LOCAL_FORK = 'true';
        expect(getFontSanitizerClient()).toBeInstanceOf(LocalForkFontSanitizer);
      } finally {
        process.env.NODE_ENV = prevEnv;
        if (prevAllow === undefined)
          delete process.env.FONT_SANITIZER_ALLOW_LOCAL_FORK;
        else process.env.FONT_SANITIZER_ALLOW_LOCAL_FORK = prevAllow;
      }
    });

    it('rejects non-private http:// worker URL in production while allowing .railway.internal and https://', () => {
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        expect(
          () =>
            new RemoteWorkerFontSanitizer(
              'http://public-worker.example.com',
              'secret'
            )
        ).toThrow(
          expect.objectContaining({
            code: 'FONT_SANITIZER_MISCONFIGURED',
            statusCode: 503,
          })
        );
        expect(
          () =>
            new RemoteWorkerFontSanitizer(
              'http://font-sanitizer.railway.internal:8787',
              'secret'
            )
        ).not.toThrow();
        expect(
          () =>
            new RemoteWorkerFontSanitizer(
              'https://font-sanitizer.example.com',
              'secret'
            )
        ).not.toThrow();
      } finally {
        process.env.NODE_ENV = prevEnv;
      }
    });

    it('maps worker 401/500 responses to 502 FONT_SANITIZER_UNAVAILABLE and does not burn user quota on busy 503', async () => {
      const origFetch = global.fetch;
      try {
        global.fetch = jest.fn().mockResolvedValue({
          ok: false,
          status: 401,
          headers: new Headers(),
          json: async () => ({ error: 'Unauthorized' }),
        }) as unknown as typeof fetch;

        const remote = new RemoteWorkerFontSanitizer(
          'https://sanitizer.internal',
          'bad-secret'
        );
        await expect(
          remote.sanitizeAndSmokeTest({
            buffer: antonBuf,
            alias: TEST_ALIAS,
            userId: 'user-worker-401',
          })
        ).rejects.toMatchObject({
          code: 'FONT_SANITIZER_UNAVAILABLE',
          statusCode: 502,
        });

        // Verify busy 503 retries do NOT consume hourly quota
        const resolvers: Array<() => void> = [];
        global.fetch = jest.fn(
          () =>
            new Promise<Response>(resolve => {
              resolvers.push(() =>
                resolve({
                  ok: true,
                  status: 200,
                  headers: new Headers(),
                  json: async () => ({
                    bufferBase64: antonBuf.toString('base64'),
                    format: 'ttf',
                    sha256: 'a'.repeat(64),
                    glyphCount: 10,
                    otsSanitized: true,
                  }),
                } as unknown as Response)
              );
            })
        ) as unknown as typeof fetch;

        const p1 = remote.sanitizeAndSmokeTest({
          buffer: antonBuf,
          alias: TEST_ALIAS,
          userId: 'busy-1',
        });
        const p2 = remote.sanitizeAndSmokeTest({
          buffer: antonBuf,
          alias: TEST_ALIAS,
          userId: 'busy-2',
        });
        // Trigger 10 busy rejections for user-retry; none should burn quota
        for (let i = 0; i < 2; i++) {
          await expect(
            remote.sanitizeAndSmokeTest({
              buffer: antonBuf,
              alias: TEST_ALIAS,
              userId: 'user-retry',
            })
          ).rejects.toBeInstanceOf(FontSanitizerBusyError);
        }
        resolvers.forEach(r => r());
        await Promise.all([p1, p2]);

        // user-retry should still be able to complete all 10 hourly uploads
        (global.fetch as jest.Mock).mockResolvedValue({
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            bufferBase64: antonBuf.toString('base64'),
            format: 'ttf',
            sha256: 'a'.repeat(64),
            glyphCount: 10,
            otsSanitized: true,
          }),
        });
        for (let i = 0; i < 10; i++) {
          await remote.sanitizeAndSmokeTest({
            buffer: antonBuf,
            alias: TEST_ALIAS,
            userId: 'user-retry',
          });
        }
      } finally {
        global.fetch = origFetch;
      }
    });

    it('measureBundledTextWidth uses customFontPathsByAlias metrics instead of bundled fallback', () => {
      const sanitized = sanitizeAndRewriteSfntFont(antonBuf, TEST_ALIAS);
      const tmpPath = path.join(os.tmpdir(), `${TEST_ALIAS}-metrics.ttf`);
      fs.writeFileSync(tmpPath, sanitized.buffer);
      try {
        const bundledAntonWidth = measureBundledTextWidth(
          'HELLO WORLD',
          'Anton',
          400,
          100,
          0
        );
        const customWidth = measureBundledTextWidth(
          'HELLO WORLD',
          TEST_ALIAS,
          400,
          100,
          0,
          { [TEST_ALIAS]: tmpPath }
        );
        expect(customWidth).toBeCloseTo(bundledAntonWidth, 2);
      } finally {
        fs.unlinkSync(tmpPath);
      }
    });
  });

  describe('BrandKit Controller & Service Isolation', () => {
    it('returns dark-flagged disabled responses when FEATURE_TYPOGRAPHY_CUSTOM_FONTS is off', async () => {
      mockGetCurrentSubscription.mockResolvedValue({
        planType: 'ultra_pro',
        status: 'active',
        periodEnd: new Date(Date.now() + 86_400_000),
      });
      const resList = makeMockRes();
      await listCustomFonts(
        { user: { id: 'u1' } } as unknown as AuthRequest,
        resList as unknown as Response
      );
      expect(resList.statusCode).toBe(200);
      expect(resList.body).toMatchObject({ enabled: false, fonts: [] });

      const resUpload = makeMockRes();
      await uploadCustomFont(
        { user: { id: 'u1' }, body: {} } as unknown as AuthRequest,
        resUpload as unknown as Response
      );
      expect(resUpload.statusCode).toBe(403);
      expect(resUpload.body).toMatchObject({ code: 'FEATURE_DISABLED' });
    });

    it('blocks Free/Pro BEFORE decoding fontData (403 UPGRADE_REQUIRED ultra_pro)', async () => {
      process.env.FEATURE_TYPOGRAPHY_CUSTOM_FONTS = 'true';
      mockGetCurrentSubscription.mockResolvedValue({
        planType: 'pro',
        status: 'active',
        periodEnd: new Date(Date.now() + 86_400_000),
      });
      const res = makeMockRes();
      await uploadCustomFont(
        {
          user: { id: 'u-pro' },
          body: { name: 'Bad', fontData: 'NOT_EVEN_VALID_BASE64' },
        } as unknown as AuthRequest,
        res as unknown as Response
      );
      expect(res.statusCode).toBe(403);
      expect(res.body).toMatchObject({
        code: 'UPGRADE_REQUIRED',
        requiredTier: 'ultra_pro',
      });
    });

    it('serves IDOR-scoped custom font proxy with private, no-store + Vary headers and blocks downgraded users', async () => {
      process.env.FEATURE_TYPOGRAPHY_CUSTOM_FONTS = 'true';
      mockGetCurrentSubscription.mockResolvedValueOnce({
        planType: 'pro',
        status: 'active',
        periodEnd: new Date(Date.now() + 86_400_000),
      });
      const resDowngraded = makeMockRes();
      await getCustomFontFile(
        {
          user: { id: 'u-pro' },
          params: { id: 'f1' },
        } as unknown as AuthRequest,
        resDowngraded as unknown as Response
      );
      expect(resDowngraded.statusCode).toBe(403);
      expect(resDowngraded.body).toMatchObject({
        code: 'UPGRADE_REQUIRED',
        requiredTier: 'ultra_pro',
      });

      mockGetCurrentSubscription.mockResolvedValueOnce({
        planType: 'ultra_pro',
        status: 'active',
        periodEnd: new Date(Date.now() + 86_400_000),
      });
      mockBrandKitSvc.getCustomFontForUser.mockResolvedValue({
        id: 'f1',
        userId: 'u-ultra',
        fontFormat: 'ttf',
        fileUrl: 'https://res.cloudinary.com/demo/raw/upload/font.ttf',
      });
      mockSafeFetchBuffer.mockResolvedValue(antonBuf);

      const res = makeMockRes();
      await getCustomFontFile(
        {
          user: { id: 'u-ultra' },
          params: { id: 'f1' },
        } as unknown as AuthRequest,
        res as unknown as Response
      );
      expect(res.statusCode).toBe(200);
      expect(res.getHeaders()['content-type']).toBe('font/ttf');
      expect(res.getHeaders()['x-content-type-options']).toBe('nosniff');
      expect(res.getHeaders()['cache-control']).toBe('private, no-store');
      expect(res.getHeaders()['vary']).toBe('Cookie, Authorization');
    });

    it('blocks legacy addFont/updateFont Prisma structured { set: "custom-upload" } bypasses', async () => {
      const resAdd = makeMockRes();
      await addFont(
        {
          user: { id: 'u1' },
          body: {
            name: 'Hack',
            fontFamily: 'Anton',
            role: { set: CUSTOM_UPLOAD_FONT_ROLE },
          },
        } as unknown as AuthRequest,
        resAdd as unknown as Response
      );
      expect(resAdd.statusCode).toBe(400);

      const resUpd = makeMockRes();
      await updateFont(
        {
          user: { id: 'u1' },
          params: { id: 'f1' },
          body: { role: CUSTOM_UPLOAD_FONT_ROLE },
        } as unknown as AuthRequest,
        resUpd as unknown as Response
      );
      expect(resUpd.statusCode).toBe(400);
    });

    it('maps storage delete failure to 502 STORAGE_DELETE_FAILED without dropping DB row', async () => {
      process.env.FEATURE_TYPOGRAPHY_CUSTOM_FONTS = 'true';
      const storageErr = new Error('FONT_STORAGE_DELETE_FAILED') as Error & {
        code: string;
      };
      storageErr.code = 'FONT_STORAGE_DELETE_FAILED';
      mockBrandKitSvc.deleteCustomFont.mockRejectedValue(storageErr);

      const res = makeMockRes();
      await deleteCustomFont(
        { user: { id: 'u1' }, params: { id: 'f1' } } as unknown as AuthRequest,
        res as unknown as Response
      );
      expect(res.statusCode).toBe(502);
      expect(res.body).toMatchObject({ code: 'STORAGE_DELETE_FAILED' });

      // Real service test: verify DB delete is NOT called when Cloudinary delete returns false
      const mockPrisma = {
        brandFont: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'f1',
            userId: 'u1',
            role: CUSTOM_UPLOAD_FONT_ROLE,
            publicId: 'brand-kit/u1/custom-fonts/tp_u_123.ttf',
          }),
          delete: jest.fn(),
        },
      } as unknown as PrismaClient;
      mockCloudinary.delete.mockResolvedValue({ success: false });
      const svc = new BrandKitService(mockPrisma);
      await expect(svc.deleteCustomFont('f1', 'u1')).rejects.toThrow(
        'FONT_STORAGE_DELETE_FAILED'
      );
      expect(mockCloudinary.delete).toHaveBeenCalledWith(
        'brand-kit/u1/custom-fonts/tp_u_123.ttf',
        { resourceType: 'raw', deliveryType: 'authenticated' }
      );
      expect(mockPrisma.brandFont.delete).not.toHaveBeenCalled();
    });

    it('enforces pg_advisory_xact_lock 25-font cap and rolls back authenticated raw Cloudinary upload on DB error', async () => {
      const txExecuteRaw = jest.fn().mockResolvedValue(1);
      const txCount = jest.fn().mockResolvedValue(25);
      const txCreate = jest.fn();
      const mockPrisma = {
        brandFont: {
          count: jest.fn().mockResolvedValue(24),
        },
        $transaction: jest.fn(async (cb: (tx: unknown) => Promise<unknown>) =>
          cb({
            $executeRaw: txExecuteRaw,
            brandFont: { count: txCount, create: txCreate },
          })
        ),
      } as unknown as PrismaClient;
      mockCloudinary.uploadFromBuffer.mockResolvedValue({
        secureUrl: 'https://res.cloudinary.com/demo/raw/upload/font.ttf',
        publicId: 'brand-kit/u1/custom-fonts/tp_u_cap.ttf',
      });
      mockCloudinary.delete.mockResolvedValue({ success: true });

      const svc = new BrandKitService(mockPrisma);
      await expect(
        svc.createCustomFontWithCap({
          userId: 'u1',
          name: 'Overflow',
          alias: TEST_ALIAS,
          sanitizedBuffer: antonBuf,
          format: 'ttf',
          sha256: 'b'.repeat(64),
          limit: 25,
        })
      ).rejects.toThrow('FONT_LIMIT_REACHED');

      expect(txExecuteRaw).toHaveBeenCalledTimes(1);
      expect(txCreate).not.toHaveBeenCalled();
      expect(mockCloudinary.uploadFromBuffer).toHaveBeenCalledWith(
        antonBuf,
        expect.objectContaining({
          resourceType: 'raw',
          deliveryType: 'authenticated',
        })
      );
      expect(mockCloudinary.delete).toHaveBeenCalledWith(
        'brand-kit/u1/custom-fonts/tp_u_cap.ttf',
        { resourceType: 'raw', deliveryType: 'authenticated' }
      );
    });

    it('resolves private signed download URL for authenticated custom font records', () => {
      const svc = new BrandKitService({} as PrismaClient);
      const url = svc.resolveCustomFontDownloadUrl({
        publicId: 'brand-kit/u1/custom-fonts/tp_u_123.ttf',
        fileUrl: 'https://res.cloudinary.com/demo/raw/upload/font.ttf',
      });
      expect(mockCloudinary.getPrivateDownloadUrl).toHaveBeenCalledWith(
        'brand-kit/u1/custom-fonts/tp_u_123.ttf',
        {
          resourceType: 'raw',
          deliveryType: 'authenticated',
          expiresInSeconds: 120,
        }
      );
      expect(url).toContain('api.cloudinary.com');
    });

    it('RemoteWorkerFontSanitizer sends redirect: error and fails closed in prod when ots-sanitize is missing', async () => {
      const origFetch = global.fetch;
      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          bufferBase64: antonBuf.toString('base64'),
          format: 'ttf',
          sha256: 'a'.repeat(64),
          glyphCount: 10,
          otsSanitized: true,
        }),
      });
      global.fetch = fetchMock as unknown as typeof fetch;
      try {
        const remote = new RemoteWorkerFontSanitizer(
          'https://sanitizer.internal',
          'shared-secret'
        );
        await remote.sanitizeAndSmokeTest({
          buffer: antonBuf,
          alias: TEST_ALIAS,
          userId: 'user-redirect-check',
        });
        expect(fetchMock).toHaveBeenCalledWith(
          'https://sanitizer.internal/sanitize',
          expect.objectContaining({ redirect: 'error' })
        );
      } finally {
        global.fetch = origFetch;
      }

      const prevEnv = process.env.NODE_ENV;
      const prevOtsPath = process.env.OTS_SANITIZE_PATH;
      process.env.NODE_ENV = 'production';
      process.env.OTS_SANITIZE_PATH = 'definitely-nonexistent-ots-bin-xyz';
      resetFontSanitizerGuardsForTesting();
      try {
        const local = new LocalForkFontSanitizer();
        await expect(
          local.sanitizeAndSmokeTest({
            buffer: antonBuf,
            alias: TEST_ALIAS,
            userId: 'user-prod-no-ots',
          })
        ).rejects.toMatchObject({
          code: 'FONT_SANITIZER_UNAVAILABLE',
          statusCode: 503,
        });
      } finally {
        process.env.NODE_ENV = prevEnv;
        if (prevOtsPath === undefined) delete process.env.OTS_SANITIZE_PATH;
        else process.env.OTS_SANITIZE_PATH = prevOtsPath;
        resetFontSanitizerGuardsForTesting();
      }
    });

    it('renderLayeredPreviewPng rasterizes custom font headline in forked worker', async () => {
      const sanitized = sanitizeAndRewriteSfntFont(antonBuf, TEST_ALIAS);
      const tmpPath = path.join(os.tmpdir(), `${TEST_ALIAS}-fork-preview.ttf`);
      fs.writeFileSync(tmpPath, sanitized.buffer);
      try {
        const basePlate = Buffer.from(
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
          'base64'
        );
        const out = await renderLayeredPreviewPng({
          basePlateBuffer: basePlate,
          doc: {
            version: 1,
            canvas: { width: 1280, height: 720, backgroundColor: '#000000' },
            layers: [
              {
                id: 'headline-text',
                type: 'text',
                name: 'Headline',
                visible: true,
                locked: false,
                opacity: 1,
                blendMode: 'normal',
                content: 'CUSTOM FONT',
                fontFamily: TEST_ALIAS,
                fontSize: 96,
                fontWeight: 400,
                fill: '#FFFFFF',
                stroke: '#000000',
                strokeWidth: 4,
                textAlign: 'left',
                transform: {
                  x: 80,
                  y: 80,
                  width: 800,
                  height: 220,
                  rotation: 0,
                  scaleX: 1,
                  scaleY: 1,
                },
              },
            ],
            layerOrder: ['headline-text'],
          } as unknown as Parameters<typeof renderLayeredPreviewPng>[0]['doc'],
          fontFiles: [tmpPath],
          customFontPathsByAlias: { [TEST_ALIAS]: tmpPath },
        });
        expect(out.length).toBeGreaterThan(500);
        expect(out.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      } finally {
        fs.unlinkSync(tmpPath);
      }
    }, 15_000);

    it('verifies custom font alias ownership when saving a Typography DNA style', async () => {
      process.env.FEATURE_TYPOGRAPHY_SAVED_STYLES = 'true';
      process.env.FEATURE_TYPOGRAPHY_CUSTOM_FONTS = 'true';
      mockGetCurrentSubscription.mockResolvedValue({
        planType: 'ultra_pro',
        status: 'active',
        periodEnd: new Date(Date.now() + 86_400_000),
      });
      mockBrandKitSvc.verifyUserOwnsCustomFontAlias.mockResolvedValue(false);

      const res = makeMockRes();
      await createTypographyStyle(
        {
          user: { id: 'u-ultra' },
          body: {
            name: 'Stolen Font Style',
            typographyDna: {
              fontFamily: TEST_ALIAS,
              fill: '#FFFFFF',
              stroke: '#000000',
              strokeWidth: 4,
            },
          },
        } as unknown as AuthRequest,
        res as unknown as Response
      );
      expect(res.statusCode).toBe(400);
      expect(res.body).toMatchObject({ code: 'INVALID_STYLE' });
    });
  });
});
