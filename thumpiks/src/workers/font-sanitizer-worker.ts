/**
 * Standalone Option B Font Sanitizer Worker (for dedicated Railway service).
 *
 * Flip `FONT_SANITIZER_URL` + `FONT_SANITIZER_SECRET` on the main API service
 * to route all untrusted `.ttf`/`.otf` font uploads here with zero blast radius.
 */

import crypto from 'crypto';
import http from 'http';
import {
  CUSTOM_FONT_ALIAS_RE,
  CUSTOM_FONT_MAX_BYTES,
  CustomFontError,
} from '../modules/thumbnail/custom-font-sfnt.util';
import {
  FontSanitizerBusyError,
  LocalForkFontSanitizer,
} from '../modules/thumbnail/font-sanitizer.service';

const PORT = Number(process.env.PORT) || 8787;
const MAX_BODY_BYTES = 3_200_000; // ~2 MB font base64 + JSON envelope
const SECRET = process.env.FONT_SANITIZER_SECRET ?? '';

if (!SECRET) {
  process.stderr.write(
    '[font-sanitizer-worker] FONT_SANITIZER_SECRET is required; refusing to start.\n'
  );
  process.exit(1);
}

process.env.FONT_SANITIZER_REQUIRE_OTS =
  process.env.FONT_SANITIZER_REQUIRE_OTS ?? 'true';

const sanitizer = new LocalForkFontSanitizer({ skipUserRateLimit: true });

function verifySecret(provided: string | undefined): boolean {
  if (!provided) return false;
  const expectedBuf = Buffer.from(SECRET, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (req.method !== 'POST' || req.url !== '/sanitize') {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  const headerSecret = req.headers['x-font-sanitizer-secret'];
  const provided = Array.isArray(headerSecret) ? headerSecret[0] : headerSecret;
  if (!verifySecret(provided)) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  let aborted = false;

  req.on('data', (chunk: Buffer) => {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      aborted = true;
      sendJson(res, 413, {
        code: 'FONT_TOO_LARGE',
        error: 'Request payload too large.',
      });
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });

  req.on('end', () => {
    if (aborted) return;
    void (async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          alias?: unknown;
          fontBase64?: unknown;
        };
        if (
          typeof body.alias !== 'string' ||
          !CUSTOM_FONT_ALIAS_RE.test(body.alias) ||
          typeof body.fontBase64 !== 'string' ||
          body.fontBase64.length === 0
        ) {
          sendJson(res, 400, {
            code: 'INVALID_FONT_REQUEST',
            error: 'Invalid alias or fontBase64 payload.',
          });
          return;
        }

        const rawBuf = Buffer.from(body.fontBase64, 'base64');
        if (rawBuf.length === 0 || rawBuf.length > CUSTOM_FONT_MAX_BYTES) {
          sendJson(res, 413, {
            code: 'FONT_TOO_LARGE',
            error: 'Font file must be 2 MB or smaller.',
          });
          return;
        }

        const result = await sanitizer.sanitizeAndSmokeTest({
          buffer: rawBuf,
          alias: body.alias,
          userId: 'remote-worker',
        });

        sendJson(res, 200, {
          bufferBase64: result.buffer.toString('base64'),
          format: result.format,
          sha256: result.sha256,
          glyphCount: result.glyphCount,
          otsSanitized: result.otsSanitized,
        });
      } catch (err) {
        if (err instanceof FontSanitizerBusyError) {
          sendJson(
            res,
            503,
            { code: err.code, error: err.message },
            { 'Retry-After': String(err.retryAfterSeconds) }
          );
          return;
        }
        if (err instanceof CustomFontError) {
          sendJson(res, err.statusCode, {
            code: err.code,
            error: err.message,
            ...(err.exploitSignal ? { exploitSignal: err.exploitSignal } : {}),
          });
          return;
        }
        sendJson(res, 500, {
          code: 'FONT_SANITIZE_FAILED',
          error: 'Internal sanitizer error.',
        });
      }
    })();
  });
});

server.listen(PORT, '0.0.0.0', () => {
  process.stdout.write(`[font-sanitizer-worker] Listening on :${PORT}\n`);
});
