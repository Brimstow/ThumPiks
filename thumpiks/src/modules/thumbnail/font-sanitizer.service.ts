import { execFile, fork } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { v4 as uuidv4 } from 'uuid';
import { logger } from '../../utils/logger';
import {
  CUSTOM_FONT_ALIAS_RE,
  CUSTOM_FONT_MAX_BYTES,
  CustomFontError,
  type FontExploitSignal,
  sanitizeAndRewriteSfntFont,
} from './custom-font-sfnt.util';

const MAX_CONCURRENT_SANITIZE = 2;
const SEMAPHORE_WAIT_TIMEOUT_MS = 250;
const HOURLY_USER_UPLOAD_LIMIT = 10;
const HOURLY_WINDOW_MS = 60 * 60 * 1000;
const OTS_TIMEOUT_MS = 3000;
const WORKER_TIMEOUT_MS = 6000;
const WORKER_RSS_POLL_MS = 100;
const WORKER_MAX_RSS_BYTES = 256 * 1024 * 1024;
const REMOTE_TIMEOUT_MS = 12_000;
const MAX_TRACKED_USERS = 10_000;

export interface SanitizedFontResult {
  buffer: Buffer;
  format: 'ttf' | 'otf';
  sha256: string;
  glyphCount: number;
  otsSanitized: boolean;
}

export interface FontSanitizerClient {
  sanitizeAndSmokeTest(params: {
    buffer: Buffer;
    alias: string;
    userId: string;
  }): Promise<SanitizedFontResult>;
}

export class FontSanitizerBusyError extends Error {
  readonly code = 'FONT_SANITIZER_BUSY';
  readonly statusCode = 503;
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds = 1) {
    super('Font processing is busy. Please try again in a moment.');
    this.name = 'FontSanitizerBusyError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class FontRateLimitError extends Error {
  readonly code: 'FONT_UPLOAD_IN_PROGRESS' | 'FONT_RATE_LIMITED';
  readonly statusCode = 429;
  readonly retryAfterSeconds: number;

  constructor(
    code: 'FONT_UPLOAD_IN_PROGRESS' | 'FONT_RATE_LIMITED',
    message: string,
    retryAfterSeconds: number
  ) {
    super(message);
    this.name = 'FontRateLimitError';
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

// ── Concurrency & Burst Guards ───────────────────────────────────────────────

let activeCount = 0;
const waitQueue: Array<{
  resolve: () => void;
  timer: NodeJS.Timeout;
}> = [];
const inFlightUsers = new Set<string>();
const hourlyUploadsByUser = new Map<string, number[]>();

function trimHourlyMapIfNeeded(): void {
  while (hourlyUploadsByUser.size >= MAX_TRACKED_USERS) {
    const oldest = hourlyUploadsByUser.keys().next().value;
    if (oldest === undefined) break;
    hourlyUploadsByUser.delete(oldest);
  }
}

function checkUserRateLimitReadOnly(userId: string): void {
  if (inFlightUsers.has(userId)) {
    throw new FontRateLimitError(
      'FONT_UPLOAD_IN_PROGRESS',
      'Another font upload is already in progress. Please wait for it to finish.',
      2
    );
  }
  const now = Date.now();
  const recent = (hourlyUploadsByUser.get(userId) ?? []).filter(
    ts => now - ts < HOURLY_WINDOW_MS
  );
  if (recent.length >= HOURLY_USER_UPLOAD_LIMIT) {
    const oldest = recent[0] ?? now;
    const retryAfter = Math.max(
      1,
      Math.ceil((oldest + HOURLY_WINDOW_MS - now) / 1000)
    );
    throw new FontRateLimitError(
      'FONT_RATE_LIMITED',
      `You reached the limit of ${HOURLY_USER_UPLOAD_LIMIT} custom font uploads per hour.`,
      retryAfter
    );
  }
}

function recordUserHourlyAttempt(userId: string): number {
  const now = Date.now();
  const recent = (hourlyUploadsByUser.get(userId) ?? []).filter(
    ts => now - ts < HOURLY_WINDOW_MS
  );
  recent.push(now);
  if (!hourlyUploadsByUser.has(userId)) {
    trimHourlyMapIfNeeded();
  }
  hourlyUploadsByUser.set(userId, recent);
  return now;
}

function rollbackUserHourlyAttempt(userId: string, stamp: number): void {
  const list = hourlyUploadsByUser.get(userId);
  if (!list) return;
  const idx = list.lastIndexOf(stamp);
  if (idx >= 0) {
    list.splice(idx, 1);
  }
}

async function acquireSemaphore(): Promise<void> {
  if (activeCount < MAX_CONCURRENT_SANITIZE) {
    activeCount += 1;
    return;
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      const idx = waitQueue.findIndex(item => item.resolve === onGrant);
      if (idx >= 0) waitQueue.splice(idx, 1);
      reject(new FontSanitizerBusyError(1));
    }, SEMAPHORE_WAIT_TIMEOUT_MS);

    const onGrant = () => {
      clearTimeout(timer);
      resolve();
    };
    waitQueue.push({ resolve: onGrant, timer });
  });
}

function releaseSemaphore(): void {
  const next = waitQueue.shift();
  if (next) {
    clearTimeout(next.timer);
    next.resolve();
    return;
  }
  activeCount = Math.max(0, activeCount - 1);
}

async function withSanitizerGuards<T>(
  userId: string,
  skipUserRateLimit: boolean,
  fn: () => Promise<T>
): Promise<T> {
  if (!skipUserRateLimit) {
    checkUserRateLimitReadOnly(userId);
    inFlightUsers.add(userId);
  }
  let semAcquired = false;
  let recordedStamp: number | null = null;
  try {
    await acquireSemaphore();
    semAcquired = true;
    // Record hourly attempt ONLY after acquiring a sanitizer slot (busy 503 retries are free)
    if (!skipUserRateLimit) {
      recordedStamp = recordUserHourlyAttempt(userId);
    }
    return await fn();
  } catch (err) {
    // Refund hourly attempt on infrastructure/5xx failures so outages don't burn user quota
    if (
      recordedStamp !== null &&
      (err instanceof FontSanitizerBusyError ||
        (err instanceof CustomFontError && err.statusCode >= 500))
    ) {
      rollbackUserHourlyAttempt(userId, recordedStamp);
    }
    throw err;
  } finally {
    if (semAcquired) {
      releaseSemaphore();
    }
    if (!skipUserRateLimit) {
      inFlightUsers.delete(userId);
    }
  }
}

// ── Optional `ots-sanitize` Binary Probe ─────────────────────────────────────

let otsProbePromise: Promise<string | null> | null = null;
let warnedMissingOts = false;

function resolveOtsBinaryPath(): Promise<string | null> {
  if (otsProbePromise) return otsProbePromise;
  const candidate = process.env.OTS_SANITIZE_PATH?.trim() || 'ots-sanitize';
  otsProbePromise = new Promise(resolve => {
    execFile(
      candidate,
      ['--version'],
      {
        shell: false,
        timeout: 1500,
        cwd: os.tmpdir(),
        env: { NODE_ENV: 'production' },
      },
      err => {
        if (err) {
          logger.warn('[FontSanitizer] ots-sanitize probe failed', {
            candidate,
            code: (err as NodeJS.ErrnoException).code ?? 'unknown',
          });
          resolve(null);
          return;
        }
        resolve(candidate);
      }
    );
  });
  return otsProbePromise;
}

async function runOtsSanitize(
  otsPath: string,
  inputBuffer: Buffer
): Promise<Buffer> {
  const tmpIn = path.join(os.tmpdir(), `tp-font-in-${uuidv4()}.font`);
  const tmpOut = path.join(os.tmpdir(), `tp-font-out-${uuidv4()}.font`);
  try {
    await fs.promises.writeFile(tmpIn, inputBuffer, { mode: 0o600 });
    await new Promise<void>((resolve, reject) => {
      execFile(
        otsPath,
        [tmpIn, tmpOut],
        {
          shell: false,
          timeout: OTS_TIMEOUT_MS,
          cwd: os.tmpdir(),
          env: { NODE_ENV: 'production' },
          maxBuffer: 256 * 1024,
        },
        (err, _stdout, stderr) => {
          if (err) {
            const execErr = err as {
              killed?: boolean;
              signal?: string | null;
              code?: string | number;
            };
            if (execErr.killed || execErr.signal === 'SIGKILL') {
              reject(
                new CustomFontError(
                  'FONT_SANITIZE_TIMEOUT',
                  'Font validation timed out.',
                  422,
                  'worker_timeout_sigkill'
                )
              );
              return;
            }
            // Only numeric exit code 1 with no signal indicates a malformed font file.
            // Spawn errors (ENOENT/EACCES/ENOMEM/126/127) are infra failures (503, no SecOps strike).
            if (
              typeof execErr.code === 'number' &&
              execErr.code === 1 &&
              !execErr.signal
            ) {
              reject(
                new CustomFontError(
                  'INVALID_FONT_STRUCTURE',
                  'Font file failed OpenType structural validation.',
                  422,
                  'malformed_binary'
                )
              );
              return;
            }
            logger.error(
              '[FontSanitizer] ots-sanitize failed with infrastructure error',
              undefined,
              {
                code: execErr.code ?? 'unknown',
                signal: execErr.signal ?? null,
                stderr: String(stderr ?? '').slice(0, 300),
              }
            );
            reject(
              new CustomFontError(
                'FONT_SANITIZER_UNAVAILABLE',
                'Font validation service is temporarily unavailable.',
                503
              )
            );
            return;
          }
          resolve();
        }
      );
    });
    const outBuf = await fs.promises.readFile(tmpOut);
    if (outBuf.length === 0 || outBuf.length > CUSTOM_FONT_MAX_BYTES) {
      throw new CustomFontError(
        'INVALID_FONT_STRUCTURE',
        'Sanitized font output is invalid.',
        422,
        'malformed_binary'
      );
    }
    return outBuf;
  } finally {
    await Promise.allSettled([
      fs.promises.unlink(tmpIn),
      fs.promises.unlink(tmpOut),
    ]);
  }
}

// ── Forked Smoke-Render Sandbox ──────────────────────────────────────────────

function resolveSmokeWorkerPath(): string {
  const sameDir = path.join(__dirname, 'font-smoke-render.worker.cjs');
  if (fs.existsSync(sameDir)) return sameDir;
  const srcFallback = path.resolve(
    process.cwd(),
    'src/modules/thumbnail/font-smoke-render.worker.cjs'
  );
  return srcFallback;
}

function readLinuxRssBytes(pid: number): number | null {
  if (process.platform !== 'linux') return null;
  try {
    const statm = fs.readFileSync(`/proc/${pid}/statm`, 'utf8').trim();
    const parts = statm.split(/\s+/);
    const residentPages = Number(parts[1]);
    if (!Number.isFinite(residentPages) || residentPages < 0) return null;
    return residentPages * 4096;
  } catch {
    return null;
  }
}

async function runForkedSmokeRender(
  fontBuffer: Buffer,
  alias: string,
  format: 'ttf' | 'otf'
): Promise<void> {
  const tmpFont = path.join(os.tmpdir(), `${alias}-${uuidv4()}.${format}`);
  const workerPath = resolveSmokeWorkerPath();

  try {
    await fs.promises.writeFile(tmpFont, fontBuffer, { mode: 0o600 });

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        if (rssInterval) clearInterval(rssInterval);
        if (err) reject(err);
        else resolve();
      };

      const child = fork(workerPath, [], {
        cwd: os.tmpdir(),
        env: {
          NODE_ENV: 'production',
          RAYON_NUM_THREADS: '1',
          UV_THREADPOOL_SIZE: '1',
        },
        execArgv: ['--max-old-space-size=128'],
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      });

      const killAndFail = (err: CustomFontError) => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process may have already exited
        }
        finish(err);
      };

      const timeoutTimer = setTimeout(() => {
        killAndFail(
          new CustomFontError(
            'FONT_RENDER_TIMEOUT',
            'Font preview validation timed out.',
            422,
            'worker_timeout_sigkill'
          )
        );
      }, WORKER_TIMEOUT_MS);

      const rssInterval =
        process.platform === 'linux' && child.pid
          ? setInterval(() => {
              const rss = child.pid ? readLinuxRssBytes(child.pid) : null;
              if (rss !== null && rss > WORKER_MAX_RSS_BYTES) {
                killAndFail(
                  new CustomFontError(
                    'FONT_RENDER_OOM',
                    'Font exceeded memory limits during validation.',
                    422,
                    'worker_oom_sigkill'
                  )
                );
              }
            }, WORKER_RSS_POLL_MS)
          : null;

      let stderrBuf = '';
      child.stderr?.on('data', chunk => {
        if (stderrBuf.length < 2048) {
          stderrBuf += String(chunk);
        }
      });

      child.on(
        'message',
        (msg: { ok?: boolean; error?: string; inkPixels?: number }) => {
          if (msg?.ok) {
            finish();
            return;
          }
          finish(
            new CustomFontError(
              'FONT_RENDER_FAILED',
              'Font could not be rendered cleanly. Please upload a valid static .ttf or .otf font.',
              422,
              msg?.error === 'NO_GLYPH_INK' ? undefined : 'malformed_binary'
            )
          );
        }
      );

      child.on('error', err => {
        finish(
          new CustomFontError(
            'FONT_SANITIZER_UNAVAILABLE',
            `Font validation worker failed to start: ${err.message}`,
            503
          )
        );
      });

      child.on('exit', (code, signal) => {
        if (!settled) {
          if (signal === 'SIGKILL') {
            finish(
              new CustomFontError(
                'FONT_RENDER_OOM',
                'Font exceeded memory or CPU limits during validation.',
                422,
                'worker_oom_sigkill'
              )
            );
            return;
          }
          logger.warn('Font smoke-render worker exited before replying', {
            code,
            signal,
            stderr: stderrBuf.slice(0, 400),
          });
          finish(
            new CustomFontError(
              'FONT_RENDER_FAILED',
              'Font failed rendering validation.',
              422,
              'malformed_binary'
            )
          );
        }
      });

      child.send({ fontPath: tmpFont, alias });
    });
  } finally {
    await fs.promises.unlink(tmpFont).catch(() => undefined);
  }
}

// ── Option A: Local Forked Sanitizer ─────────────────────────────────────────

export class LocalForkFontSanitizer implements FontSanitizerClient {
  private readonly skipUserRateLimit: boolean;

  constructor(options?: { skipUserRateLimit?: boolean }) {
    this.skipUserRateLimit = Boolean(options?.skipUserRateLimit);
  }

  async sanitizeAndSmokeTest(params: {
    buffer: Buffer;
    alias: string;
    userId: string;
  }): Promise<SanitizedFontResult> {
    return withSanitizerGuards(
      params.userId,
      this.skipUserRateLimit,
      async () => {
        // Stage 0: fast pre-check before touching ots-sanitize or disk
        const precheck = sanitizeAndRewriteSfntFont(
          params.buffer,
          params.alias
        );

        let workingBuffer = params.buffer;
        let otsSanitized = false;
        const requireOts =
          process.env.NODE_ENV === 'production'
            ? process.env.FONT_SANITIZER_REQUIRE_OTS !== 'false'
            : process.env.FONT_SANITIZER_REQUIRE_OTS === 'true';
        const otsPath = await resolveOtsBinaryPath();

        if (otsPath) {
          workingBuffer = await runOtsSanitize(otsPath, params.buffer);
          otsSanitized = true;
        } else if (requireOts) {
          throw new CustomFontError(
            'FONT_SANITIZER_UNAVAILABLE',
            'Font sanitizer service is temporarily unavailable.',
            503
          );
        } else if (!warnedMissingOts) {
          warnedMissingOts = true;
          logger.warn(
            '[FontSanitizer] ots-sanitize binary not found; running JS SFNT allowlist + forked smoke render only (non-production posture)'
          );
        }

        // Stage 2: deterministic JS SFNT allowlist rebuild + `name` table rewrite
        const sanitized = otsSanitized
          ? sanitizeAndRewriteSfntFont(workingBuffer, params.alias)
          : precheck;

        // Stage 3: isolated forked smoke-render
        await runForkedSmokeRender(
          sanitized.buffer,
          params.alias,
          sanitized.format
        );

        return {
          ...sanitized,
          otsSanitized,
        };
      }
    );
  }
}

// ── Option B: Dedicated Remote Railway Worker ────────────────────────────────

export class RemoteWorkerFontSanitizer implements FontSanitizerClient {
  private readonly baseUrl: string;
  private readonly secret: string;

  constructor(baseUrl: string, secret: string) {
    let parsed: URL;
    try {
      parsed = new URL(baseUrl);
    } catch {
      throw new CustomFontError(
        'FONT_SANITIZER_MISCONFIGURED',
        'Font sanitizer service URL is invalid.',
        503
      );
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new CustomFontError(
        'FONT_SANITIZER_MISCONFIGURED',
        'Font sanitizer service URL must use HTTP or HTTPS.',
        503
      );
    }
    const hostname = parsed.hostname.toLowerCase();
    const isPrivateHost =
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '::1' ||
      hostname === '[::1]' ||
      hostname.endsWith('.railway.internal');
    if (
      process.env.NODE_ENV === 'production' &&
      parsed.protocol === 'http:' &&
      !isPrivateHost
    ) {
      throw new CustomFontError(
        'FONT_SANITIZER_MISCONFIGURED',
        'Font sanitizer service URL must use HTTPS outside private internal networks.',
        503
      );
    }
    if (!secret.trim()) {
      throw new CustomFontError(
        'FONT_SANITIZER_MISCONFIGURED',
        'Font sanitizer service secret is missing.',
        503
      );
    }
    this.baseUrl = parsed.toString().replace(/\/+$/, '');
    this.secret = secret;
  }

  async sanitizeAndSmokeTest(params: {
    buffer: Buffer;
    alias: string;
    userId: string;
  }): Promise<SanitizedFontResult> {
    if (!CUSTOM_FONT_ALIAS_RE.test(params.alias)) {
      throw new CustomFontError(
        'INTERNAL_INVALID_ALIAS',
        'Internal error: invalid custom font alias.',
        500
      );
    }

    return withSanitizerGuards(params.userId, false, async () => {
      let response: Response;
      try {
        response = await fetch(`${this.baseUrl}/sanitize`, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            'X-Font-Sanitizer-Secret': this.secret,
          },
          body: JSON.stringify({
            alias: params.alias,
            fontBase64: params.buffer.toString('base64'),
          }),
          signal: AbortSignal.timeout(REMOTE_TIMEOUT_MS),
        });
      } catch (err) {
        logger.error(
          'Remote font sanitizer request failed',
          err instanceof Error ? err : new Error(String(err))
        );
        throw new FontSanitizerBusyError(2);
      }

      if (response.status === 503) {
        const retryAfter = Number(response.headers.get('retry-after')) || 1;
        throw new FontSanitizerBusyError(retryAfter);
      }

      const payload = (await response.json().catch(() => ({}))) as {
        code?: string;
        error?: string;
        exploitSignal?: FontExploitSignal;
        bufferBase64?: string;
        format?: 'ttf' | 'otf';
        sha256?: string;
        glyphCount?: number;
        otsSanitized?: boolean;
      };

      if (!response.ok) {
        // Never leak worker auth/misconfig/5xx statuses (e.g. 401 triggers browser session refresh + retry)
        if (
          response.status === 401 ||
          response.status === 403 ||
          response.status === 404 ||
          response.status >= 500
        ) {
          logger.error(
            'Remote font sanitizer returned infrastructure error',
            undefined,
            { status: response.status }
          );
          throw new CustomFontError(
            'FONT_SANITIZER_UNAVAILABLE',
            'Font validation service is temporarily unavailable. Please try again.',
            502
          );
        }
        throw new CustomFontError(
          payload.code || 'FONT_SANITIZE_FAILED',
          payload.error || 'Font validation failed.',
          response.status >= 400 && response.status < 500
            ? response.status
            : 422,
          payload.exploitSignal
        );
      }

      if (
        !payload.bufferBase64 ||
        (payload.format !== 'ttf' && payload.format !== 'otf') ||
        !payload.sha256 ||
        typeof payload.glyphCount !== 'number'
      ) {
        throw new CustomFontError(
          'FONT_SANITIZER_INVALID_RESPONSE',
          'Font sanitizer returned an invalid response.',
          502
        );
      }

      const buffer = Buffer.from(payload.bufferBase64, 'base64');
      if (buffer.length === 0 || buffer.length > CUSTOM_FONT_MAX_BYTES) {
        throw new CustomFontError(
          'FONT_SANITIZER_INVALID_RESPONSE',
          'Font sanitizer returned an invalid font size.',
          502
        );
      }

      return {
        buffer,
        format: payload.format,
        sha256: payload.sha256,
        glyphCount: payload.glyphCount,
        otsSanitized: Boolean(payload.otsSanitized),
      };
    });
  }
}

let injectedClient: FontSanitizerClient | null = null;

export function getFontSanitizerClient(): FontSanitizerClient {
  if (injectedClient) return injectedClient;
  const remoteUrl = process.env.FONT_SANITIZER_URL?.trim();
  if (remoteUrl) {
    return new RemoteWorkerFontSanitizer(
      remoteUrl,
      process.env.FONT_SANITIZER_SECRET ?? ''
    );
  }
  if (
    process.env.NODE_ENV === 'production' &&
    process.env.FONT_SANITIZER_ALLOW_LOCAL_FORK !== 'true'
  ) {
    throw new CustomFontError(
      'FONT_SANITIZER_NOT_CONFIGURED',
      'Custom font uploads require an isolated font sanitizer worker in production.',
      503
    );
  }
  return new LocalForkFontSanitizer();
}

export function setFontSanitizerClientForTesting(
  client: FontSanitizerClient | null
): void {
  injectedClient = client;
}

export function resetFontSanitizerGuardsForTesting(): void {
  activeCount = 0;
  while (waitQueue.length > 0) {
    const item = waitQueue.shift();
    if (item) clearTimeout(item.timer);
  }
  inFlightUsers.clear();
  hourlyUploadsByUser.clear();
  otsProbePromise = null;
  warnedMissingOts = false;
}
