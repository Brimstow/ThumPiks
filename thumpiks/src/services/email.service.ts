/**
 * Email Service (Cross-Cutting Transport Layer)
 *
 * Pure Strategy/Adapter abstraction over email delivery transports:
 * - ResendTransport (primary whenever RESEND_API_KEY is configured and EMAIL_TRANSPORT !== 'smtp')
 * - SmtpTransport   (opt-in via EMAIL_TRANSPORT=smtp or fallback when only SMTP env vars are set)
 * - NoopTransport   (test environment or unconfigured fallback)
 *
 * ZERO HTML templates, ZERO Prisma imports, ZERO feature-module logic.
 * Feature modules should send via `src/modules/email` (`index.ts`) so sends get
 * Prisma EmailLog tracking, retries, and webhook reconciliation.
 * Cross-cutting services (e.g., NotificationRouter) use `getService('email')`
 * and may attach an EmailAuditObserver at app bootstrap.
 */

import nodemailer, { Transporter } from 'nodemailer';
import { Resend } from 'resend';
import { logger } from '../utils/logger';

export const DEFAULT_FROM_NAME = 'ThumPiks';
export const VERIFIED_EMAIL_DOMAIN = 'notify.thumpiks.com';
export const DEFAULT_SMTP_PORT = 587;
export const SMTPS_PORT = 465;

const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_CLIENT_ERROR_MIN = 400;
const HTTP_SERVER_ERROR_MIN = 500;
const HTTP_SERVER_ERROR_MAX = 600;
const SMTP_POOL_MAX_CONNECTIONS = 3;
const SMTP_POOL_MAX_MESSAGES = 100;
const SMTP_RATE_LIMIT_PER_SEC = 5;

const RETRYABLE_NODE_CODES = new Set([
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ENOTFOUND',
  'ECONNRESET',
]);

export const EMAIL_ADDRESSES = {
  noreply: `noreply@${VERIFIED_EMAIL_DOMAIN}`,
  welcome: `welcome@${VERIFIED_EMAIL_DOMAIN}`,
  support: `support@${VERIFIED_EMAIL_DOMAIN}`,
  billing: `billing@${VERIFIED_EMAIL_DOMAIN}`,
  digest: `noreply@${VERIFIED_EMAIL_DOMAIN}`,
} as const;

export interface EmailTag {
  name: string;
  value: string;
}

export interface EmailOptions {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  from?: string;
  replyTo?: string;
  idempotencyKey?: string;
  tags?: EmailTag[];
}

export interface EmailResult {
  success: boolean;
  messageId?: string;
  error?: string;
  statusCode?: number;
  retryable?: boolean;
}

export interface EmailTransport {
  readonly name: 'resend' | 'smtp' | 'noop';
  readonly isConfigured: boolean;
  readonly initError: string | null;
  send(options: EmailOptions): Promise<EmailResult>;
  healthCheck(): Promise<boolean>;
  disconnect(): Promise<void>;
}

export interface EmailAuditEvent {
  to: string[];
  from: string;
  subject: string;
  result: EmailResult;
  transport: EmailTransport['name'];
}

export type EmailAuditObserver = (
  event: EmailAuditEvent
) => void | Promise<void>;

// ---------------------------------------------------------------------------
// Functional Core — pure helpers
// ---------------------------------------------------------------------------

export function resolveDefaultFrom(
  env: NodeJS.ProcessEnv = process.env
): string {
  const fromName = env.FROM_NAME || DEFAULT_FROM_NAME;
  const fromAddress = env.EMAIL_FROM || EMAIL_ADDRESSES.noreply;
  if (fromAddress.includes('<')) {
    return fromAddress;
  }
  return `${fromName} <${fromAddress}>`;
}

export function stripHtmlToText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function isRetryableEmailError(
  error: unknown,
  explicitStatusCode?: number
): boolean {
  if (explicitStatusCode !== undefined) {
    if (
      explicitStatusCode === HTTP_TOO_MANY_REQUESTS ||
      (explicitStatusCode >= HTTP_SERVER_ERROR_MIN &&
        explicitStatusCode < HTTP_SERVER_ERROR_MAX)
    ) {
      return true;
    }
    if (explicitStatusCode >= HTTP_CLIENT_ERROR_MIN) {
      return false;
    }
  }

  if (!error || typeof error !== 'object') {
    return false;
  }

  const errObj = error as {
    code?: string;
    statusCode?: number;
    status?: number;
  };

  if (errObj.code && RETRYABLE_NODE_CODES.has(errObj.code)) {
    return true;
  }

  const statusCode = errObj.statusCode ?? errObj.status;
  if (typeof statusCode === 'number') {
    return isRetryableEmailError(undefined, statusCode);
  }

  return false;
}

function normalizeRecipients(to: string | string[]): string[] {
  return Array.isArray(to) ? to : [to];
}

// ---------------------------------------------------------------------------
// Strategy 1: ResendTransport (Primary)
// ---------------------------------------------------------------------------

export class ResendTransport implements EmailTransport {
  readonly name = 'resend' as const;
  readonly isConfigured = true;
  readonly initError: string | null = null;
  private client: Resend | null = null;
  private readonly apiKey: string;

  constructor(apiKey: string, client?: Resend) {
    this.apiKey = apiKey;
    if (client) {
      this.client = client;
    }
  }

  private getClient(): Resend {
    if (!this.client) {
      this.client = new Resend(this.apiKey);
    }
    return this.client;
  }

  async send(options: EmailOptions): Promise<EmailResult> {
    const recipients = normalizeRecipients(options.to);
    const from = options.from || resolveDefaultFrom();

    const payload = {
      from,
      to: recipients,
      subject: options.subject,
      html: options.html,
      ...(options.text !== undefined ? { text: options.text } : {}),
      ...(options.replyTo ? { replyTo: options.replyTo } : {}),
      ...(options.tags && options.tags.length > 0
        ? { tags: options.tags }
        : {}),
    };

    const requestOptions = options.idempotencyKey
      ? { idempotencyKey: options.idempotencyKey }
      : undefined;

    try {
      const response = requestOptions
        ? await this.getClient().emails.send(payload, requestOptions)
        : await this.getClient().emails.send(payload);

      if (response.error) {
        const statusCode = (response.error as { statusCode?: number })
          .statusCode;
        return {
          success: false,
          error: `Resend API error: ${response.error.message}`,
          ...(statusCode !== undefined ? { statusCode } : {}),
          retryable: isRetryableEmailError(response.error, statusCode),
        };
      }

      const messageId = response.data?.id;
      logger.info('Email sent via Resend', {
        to: recipients,
        subject: options.subject,
        messageId,
      });
      return {
        success: true,
        ...(messageId !== undefined ? { messageId } : {}),
      };
    } catch (error) {
      const errObj = error as { statusCode?: number; status?: number };
      const statusCode = errObj?.statusCode ?? errObj?.status;
      const errorMsg = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        error: errorMsg,
        ...(statusCode !== undefined ? { statusCode } : {}),
        retryable: isRetryableEmailError(error, statusCode),
      };
    }
  }

  /**
   * Zero-quota readiness check.
   * Avoids calling resend.domains.list(), which fails with 401 restricted_api_key
   * on least-privilege `sending_access` API keys.
   */
  async healthCheck(): Promise<boolean> {
    if (!this.apiKey?.trim()) {
      return false;
    }
    const defaultFrom = resolveDefaultFrom();
    return defaultFrom.includes(`@${VERIFIED_EMAIL_DOMAIN}`);
  }

  async disconnect(): Promise<void> {
    // Resend uses stateless HTTP fetch — nothing to close
  }
}

// ---------------------------------------------------------------------------
// Strategy 2: SmtpTransport (Opt-in / Local Dev)
// ---------------------------------------------------------------------------

export class SmtpTransport implements EmailTransport {
  readonly name = 'smtp' as const;
  readonly isConfigured: boolean;
  readonly initError: string | null;
  private transporter: Transporter | null = null;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const host = env.EMAIL_HOST;
    const port = parseInt(env.EMAIL_PORT || String(DEFAULT_SMTP_PORT), 10);
    const user = env.EMAIL_USER;
    const pass = env.EMAIL_PASSWORD;

    if (!host || !user || !pass) {
      this.isConfigured = false;
      this.initError =
        'Missing SMTP configuration (EMAIL_HOST, EMAIL_USER, EMAIL_PASSWORD)';
      return;
    }

    try {
      this.transporter = nodemailer.createTransport({
        host,
        port,
        secure: port === SMTPS_PORT,
        auth: { user, pass },
        pool: true,
        maxConnections: SMTP_POOL_MAX_CONNECTIONS,
        maxMessages: SMTP_POOL_MAX_MESSAGES,
        rateLimit: SMTP_RATE_LIMIT_PER_SEC,
      });
      this.isConfigured = true;
      this.initError = null;
      logger.info('Email service initialized (SMTP)', { host, port });
    } catch (error) {
      this.isConfigured = false;
      this.initError = error instanceof Error ? error.message : String(error);
      logger.error('Failed to initialize SMTP transport', error as Error, {
        host,
        port,
      });
    }
  }

  async send(options: EmailOptions): Promise<EmailResult> {
    if (!this.transporter || !this.isConfigured) {
      return {
        success: false,
        error: this.initError || 'SMTP transport not available',
        retryable: false,
      };
    }

    const recipients = normalizeRecipients(options.to);
    const from = options.from || resolveDefaultFrom();

    try {
      const result = await this.transporter.sendMail({
        from,
        to: recipients,
        subject: options.subject,
        html: options.html,
        text: options.text || stripHtmlToText(options.html),
        replyTo: options.replyTo,
      });

      logger.info('Email sent via SMTP', {
        to: recipients,
        subject: options.subject,
        messageId: result.messageId,
      });

      return { success: true, messageId: result.messageId };
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : String(error);
      logger.error('Failed to send email via SMTP', error as Error, {
        to: recipients,
        subject: options.subject,
      });
      return {
        success: false,
        error: errorMsg,
        retryable: isRetryableEmailError(error),
      };
    }
  }

  async healthCheck(): Promise<boolean> {
    if (!this.transporter || !this.isConfigured) {
      return false;
    }
    try {
      await this.transporter.verify();
      return true;
    } catch {
      return false;
    }
  }

  async disconnect(): Promise<void> {
    if (this.transporter) {
      this.transporter.close();
      this.transporter = null;
      logger.info('SMTP email transport disconnected');
    }
  }
}

// ---------------------------------------------------------------------------
// Strategy 3: NoopTransport (Tests / Unconfigured fallback)
// ---------------------------------------------------------------------------

export class NoopTransport implements EmailTransport {
  readonly name = 'noop' as const;
  readonly isConfigured = false;
  readonly initError: string | null;
  private readonly isTestMode: boolean;

  constructor(isTestMode: boolean, reason?: string) {
    this.isTestMode = isTestMode;
    this.initError = reason || null;
  }

  async send(options: EmailOptions): Promise<EmailResult> {
    const recipients = normalizeRecipients(options.to);

    if (this.isTestMode) {
      logger.info('Email skipped (mock mode)', {
        to: recipients,
        subject: options.subject,
      });
      return { success: true, messageId: `mock-${Date.now()}` };
    }

    const errorMsg =
      this.initError ||
      'No email transport configured (set RESEND_API_KEY or EMAIL_TRANSPORT=smtp with SMTP credentials)';
    logger.warn('Email transport not configured - email not sent', {
      to: recipients,
      subject: options.subject,
      error: errorMsg,
    });
    return { success: false, error: errorMsg, retryable: false };
  }

  async healthCheck(): Promise<boolean> {
    return false;
  }

  async disconnect(): Promise<void> {
    // Nothing to close
  }
}

// ---------------------------------------------------------------------------
// Transport Factory (DRY single selection rule)
// ---------------------------------------------------------------------------

export function createEmailTransport(
  env: NodeJS.ProcessEnv = process.env
): EmailTransport {
  if (env.NODE_ENV === 'test' || env.JEST_WORKER_ID) {
    logger.info('Test environment detected - email service in mock mode');
    return new NoopTransport(true);
  }

  const mode = (env.EMAIL_TRANSPORT || '').toLowerCase();
  if (mode === 'smtp') {
    return new SmtpTransport(env);
  }

  if (env.RESEND_API_KEY) {
    logger.info('Email service initialized (Resend)');
    return new ResendTransport(env.RESEND_API_KEY);
  }

  if (env.EMAIL_HOST && env.EMAIL_USER && env.EMAIL_PASSWORD) {
    return new SmtpTransport(env);
  }

  const reason =
    'Missing email configuration (set RESEND_API_KEY, or EMAIL_TRANSPORT=smtp with EMAIL_HOST/EMAIL_USER/EMAIL_PASSWORD)';
  logger.warn(reason);
  return new NoopTransport(false, reason);
}

// ---------------------------------------------------------------------------
// EmailService Facade (managed by ServiceFactory)
// ---------------------------------------------------------------------------

export class EmailService {
  private static instance: EmailService;
  private transport: EmailTransport;
  private auditObserver: EmailAuditObserver | null = null;

  constructor(transport?: EmailTransport) {
    this.transport = transport || createEmailTransport();
  }

  static getInstance(): EmailService {
    if (!EmailService.instance) {
      EmailService.instance = new EmailService();
    }
    return EmailService.instance;
  }

  setAuditObserver(observer: EmailAuditObserver | null): void {
    this.auditObserver = observer;
  }

  async send(options: EmailOptions): Promise<EmailResult> {
    const result = await this.transport.send(options);
    if (this.auditObserver) {
      try {
        await this.auditObserver({
          to: normalizeRecipients(options.to),
          from: options.from || resolveDefaultFrom(),
          subject: options.subject,
          result,
          transport: this.transport.name,
        });
      } catch (observerError) {
        logger.error('Email audit observer failed', observerError as Error);
      }
    }
    return result;
  }

  async healthCheck(): Promise<boolean> {
    return this.transport.healthCheck();
  }

  getStatus(): {
    initialized: boolean;
    transport: EmailTransport['name'];
    error: string | null;
    host: string | undefined;
  } {
    return {
      initialized: this.transport.isConfigured,
      transport: this.transport.name,
      error: this.transport.initError,
      host:
        this.transport.name === 'resend'
          ? 'api.resend.com'
          : this.transport.name === 'smtp'
            ? process.env.EMAIL_HOST
            : undefined,
    };
  }

  async disconnect(): Promise<void> {
    await this.transport.disconnect();
  }
}
